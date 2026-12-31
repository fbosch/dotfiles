import { equal, ok } from "node:assert/strict";
import { archiveTermKeys, fingerprint, termKey } from "../extensions/context-masking/passage-keys";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { recallableTextArchiveRecords } from "../extensions/context-masking/evidence-archive";
import { PASSAGE_FILE, PassageStore } from "../extensions/context-masking/passage-store";
import { recallSaved } from "../extensions/context-masking/recall";
import { RecallIndex } from "../extensions/context-masking/recall-index";
import { lexicalTokens } from "../extensions/context-masking/recall-lexical";
import { recallSegments, RECALL_FILE_BYTES } from "../extensions/context-masking/recall-segments";
import { loadSqlite } from "../extensions/session-history/sqlite";
import { distribution } from "./advisory-pairs";
import { recallSession } from "./context-recall-offline";

const clock = () => performance.now();
const round = (n: number) => Math.round(n * 100) / 100;
const pause = () => new Promise<void>(resolve => setImmediate(resolve));

function stats(samples: number[]) {
  const values = distribution(samples);
  return { count: values.count, median: values.median == null ? null : round(values.median),
    p95: values.p95 == null ? null : round(values.p95), max: samples.length ? round(Math.max(...samples)) : null };
}

function archive(i: number, bytes: number) {
  const prefix = i === 0 ? "fixtureCanary archived evidence\n" : "";
  const line = `worker${i} approved queue entry for service${i % 17} at revision ${i} with status successful.\n`;
  const text = (prefix + line.repeat(Math.ceil(bytes / line.length))).slice(0, bytes);
  return { text, tool: "read", args: { path: `logs/${i}.txt` } };
}

async function fixture<T>(count: number, bytes: number, run: (
  session: Awaited<ReturnType<typeof recallSession>>, store: PassageStore,
) => Promise<T>) {
  const session = await recallSession(Array.from({ length: count }, (_, i) => archive(i, bytes)));
  try {
    const store = await PassageStore.open(session.root, session.manager.getSessionId());
    try {
      return await run(session, store);
    } finally {
      store.close();
    }
  } finally {
    await session.cleanup();
  }
}

// Include the final synchronous stretch even if the operation finishes before
// the next heartbeat. These are scheduling delays, not SQLite CPU timings.
async function timed(work: () => Promise<number>, expected: number) {
  const period = 2;
  const start = clock();
  let last = start;
  let delay = 0;
  const beat = () => {
    const now = clock();
    delay = Math.max(delay, now - last - period);
    last = now;
  };
  const timer = setInterval(beat, period);
  try {
    equal(await work(), expected);
    beat();
    return { ms: round(clock() - start), maxDelayMs: round(delay) };
  } finally {
    clearInterval(timer);
  }
}

export function singles(bytes: number, sizes: number[], samples: number) {
  return fixture(Math.max(...sizes) + samples, bytes, async (session, store) => {
    const items = recallableTextArchiveRecords(session.manager.getBranch());
    const results = [];
    let indexed = 0;
    for (const size of sizes) {
      ok(size >= indexed);
      equal(await store.update(session.root, items.slice(indexed, size)), size - indexed);
      const writes = [];
      const repeats = [];
      for (const item of items.slice(size, size + samples)) {
        const update = () => store.update(session.root, [item]);
        writes.push((await timed(update, 1)).ms);
        repeats.push((await timed(update, 0)).ms);
      }
      indexed = size + samples;
      results.push({ size, bytes, insertMs: stats(writes), duplicateMs: stats(repeats) });
    }
    return results;
  });
}

export function bulk(count: number, bytes: number) {
  return fixture(count, bytes, async (session, store) => {
    const items = recallableTextArchiveRecords(session.manager.getBranch());
    const update = () => store.update(session.root, items);
    const insert = await timed(update, count);
    const duplicate = await timed(update, 0);
    const file = join(session.root, session.manager.getSessionId(), PASSAGE_FILE);
    return { count, bytes, insert, duplicate, diskBytes: (await stat(file)).size };
  });
}

// Keep the same 100 committed sources visible throughout. Additional archives
// are written on the same connection but do not change the read workload.
export function concurrent(count: number, bytes: number) {
  return fixture(100 + count, bytes, async (session, store) => {
    const branch = session.manager.getBranch();
    const items = recallableTextArchiveRecords(branch);
    const existing = items.slice(0, 100);
    const visible = branch.map(entry => entry.type === "custom" && entry.customType === "context-masking"
      ? { ...entry, data: { items: existing } } : entry);
    equal(await store.update(session.root, existing), existing.length);
    const index = new RecallIndex(store);
    const read = async () => {
      const start = clock();
      const report = await recallSaved(visible, session.root, "fixtureCanary", 3, undefined, index);
      equal(report.passages[0]?.path, existing[0]?.path);
      return clock() - start;
    };
    await read();
    const idle = [];
    for (let i = 0; i < 12; i++) idle.push(await read());
    const busy: number[] = [];
    let writing = true;
    const write = timed(() => store.update(session.root, items.slice(100)), count)
      .finally(() => { writing = false; });
    const sample = async () => {
      while (writing) {
        busy.push(await read());
        await pause();
      }
    };
    const [insert] = await Promise.all([write, sample()]);
    return { count, bytes, insert, idleRecallMs: stats(idle), busyRecallMs: stats(busy) };
  });
}

// Replay only the writer's SQL on precomputed rows. Keep this arm separate
// from end-to-end update timing: no archive I/O, segmentation or hashing here.
function prepare(text: string) {
  const key = archiveTermKeys();
  let length = 0;
  const passages = recallSegments(text).map(segment => {
    const tokens = lexicalTokens(segment.text);
    length += tokens.length;
    return { line: segment.line, terms: [...new Set(tokens)].map(key).join(" ") };
  });
  return { digest: fingerprint(`text:${text}`), length, passages };
}

async function replay(rows: ReturnType<typeof prepare>[], width: number) {
  const session = await recallSession([]);
  try {
    const id = session.manager.getSessionId();
    const empty = await PassageStore.open(session.root, id);
    empty.close();
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(join(session.root, id, PASSAGE_FILE));
    try {
      db.exec("PRAGMA journal_mode = MEMORY; PRAGMA temp_store = MEMORY; PRAGMA trusted_schema = OFF");
      const add = db.prepare("INSERT INTO sources(digest, segments, length) VALUES (?, ?, ?)");
      const position = db.prepare("INSERT INTO positions(source, line) VALUES (?, ?)");
      const insert = db.prepare("INSERT INTO passages(rowid, terms) VALUES (?, ?)");
      const times: number[] = [];
      for (let offset = 0; offset < rows.length; offset += width) {
        const batch = rows.slice(offset, offset + width);
        const start = clock();
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const row of batch) {
            const source = add.run(row.digest, row.passages.length, row.length).lastInsertRowid;
            for (const passage of row.passages) {
              const key = position.run(source, passage.line).lastInsertRowid;
              insert.run(key, passage.terms);
            }
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        times.push(clock() - start);
        if ((offset + width) % 32 === 0) await pause();
      }
      equal(Number(db.prepare("SELECT count(*) AS n FROM sources").get()?.n), rows.length);
      equal(Number(db.prepare("SELECT count(*) AS n FROM positions").get()?.n),
        rows.reduce((total, row) => total + row.passages.length, 0));
      const match = db.prepare("SELECT count(*) AS n FROM passages WHERE passages MATCH ?");
      ok(Number(match.get(termKey("fixturecanary"))?.n) > 0);
      return { width, sqlMs: round(times.reduce((a, b) => a + b, 0)), transactionMs: stats(times) };
    } finally {
      db.close();
    }
  } finally {
    await session.cleanup();
  }
}

export async function transactions(count: number, bytes: number, widths: number[]) {
  const texts = Array.from({ length: count }, (_, i) => archive(i, bytes).text);
  const start = clock();
  const rows = texts.map(prepare);
  const prepareMs = round(clock() - start);
  const runs = [];
  for (const width of widths) {
    ok(Number.isSafeInteger(width) && width > 0);
    runs.push(await replay(rows, width));
  }
  return { count, bytes, prepareMs, runs };
}

async function startup() {
  return fixture(2, 1024, async (session, store) => {
    const [first, next] = recallableTextArchiveRecords(session.manager.getBranch());
    if (!first || !next) throw new Error("Missing startup fixtures");
    const rss = process.memoryUsage().rss;
    const cold = await timed(() => store.update(session.root, [first]), 1);
    const rssDelta = process.memoryUsage().rss - rss;
    const warm = await timed(() => store.update(session.root, [next]), 1);
    return { cold, warm, rssDelta };
  });
}

if (import.meta.main) {
  const offset = Number(process.argv[2] ?? 0);
  if (![0, 1, 2].includes(offset)) throw new Error("Expected transaction rotation 0, 1 or 2");
  const widths = [1, 8, 32];
  const order = [...widths.slice(offset), ...widths.slice(0, offset)];
  console.log(JSON.stringify({ startup: await startup() }));
  await bulk(5, 1024);
  for (const bytes of [1024, 16 * 1024, RECALL_FILE_BYTES])
    console.log(JSON.stringify({ singles: await singles(bytes, bytes === 1024 ? [0, 20, 100, 500, 1000] : [0], 20) }));
  for (const count of [10, 100, 1000]) console.log(JSON.stringify({ bulk: await bulk(count, 1024) }));
  for (const [count, bytes] of [[1000, 1024], [100, 16384], [10, RECALL_FILE_BYTES]] as const) {
    if (bytes !== 1024) console.log(JSON.stringify({ bulk: await bulk(count, bytes) }));
    console.log(JSON.stringify({ concurrent: await concurrent(count, bytes) }));
    console.log(JSON.stringify({ transactions: await transactions(count, bytes, order) }));
  }
}
