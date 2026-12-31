import { deepStrictEqual, ok } from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { approveEveryCandidate } from "../extensions/context-masking/__tests__/fixtures";
import { recallableTextArchiveRecords } from "../extensions/context-masking/evidence-archive";
import { createRecallPrefetch, recallSaved, recallUnified } from "../extensions/context-masking/recall";
import { RecallIndex } from "../extensions/context-masking/recall-index";
import { PASSAGE_FILE, PassageStore } from "../extensions/context-masking/passage-store";
import { userStartEvent } from "../extensions/shared/__tests__/agent-start-events";
import { recallArchives, recallProbes, recallSession, type RecallProbe } from "./context-recall-offline";

type Session = Awaited<ReturnType<typeof recallSession>>;

// Omit the metadata root to exercise the previous SQLite path with full prefix reads.
class FullReadIndex extends RecallIndex {
  override unmatched(terms: ReadonlySet<string>) {
    return super.unmatched(terms);
  }
}
const elapsed = (start: number) => performance.now() - start;
const round = (ms: number) => Math.round(ms * 10) / 10;
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return round(((sorted[mid] ?? 0) + (sorted[Math.floor((sorted.length - 1) / 2)] ?? 0)) / 2);
};

async function build(session: Session) {
  const store = await PassageStore.open(session.root, session.manager.getSessionId());
  try {
    await store.update(session.root, recallableTextArchiveRecords(session.manager.getBranch()));
  } finally {
    store.close();
  }
}

async function probe(session: Session, question: string, index: RecallIndex, auto = false) {
  const start = performance.now();
  const candidates: string[] = [];
  let packet = "";
  if (auto) {
    const handler = createRecallPrefetch(() => session.root, () => true, {
      index: () => index, classifier: (input, options) => {
        packet = JSON.stringify(input);
        return approveEveryCandidate(input, options);
      },
    });
    // SAFETY: the injected classifier and archive root leave only these two session reads.
    const ctx = { sessionManager: session.manager } as unknown as ExtensionContext;
    const advice = await handler(userStartEvent(question), ctx);
    const content = advice?.message.content;
    const ms = elapsed(start);
    return { ms, packet, candidates,
      content: typeof content === "string" ? content : "" };
  }
  const report = await recallUnified(session.manager.getBranch(), session.root, session.manager.getSessionId(), [question], 3, {
    index,
    classifier: async input => {
      packet = JSON.stringify(input);
      const pool = input.state.text_candidates;
      if (Array.isArray(pool)) for (const candidate of pool) {
        if (candidate && typeof candidate === "object" && "excerpt" in candidate)
          candidates.push(String(candidate.excerpt));
      }
      return { ok: false, stage: "request", reason: "request-failure" };
    },
  });
  const ms = elapsed(start);
  const first = report.content[0];
  return { ms, packet, candidates, content: first?.type === "text" ? first.text : "" };
}

function quality() {
  return { answerable: 0, top1: 0, top3: 0, pool: 0, stale: 0, auto: 0, autoHits: 0, distractors: 0, injected: 0 };
}

async function compare(size: number) {
  const fixtures = recallArchives();
  const archives = [...fixtures, ...Array.from({ length: size - fixtures.length }, (_, i) => ({
    tool: "read", args: { path: `services/${i}.log` },
    text: Array.from({ length: 10 }, (_, j) =>
      `Service worker${i} processed queue event ${j} with receipt æøå-${i}-${j}.`).join("\n"),
  }))];
  const session = await recallSession(archives);
  try {
    const probes = recallProbes();
    const question = probes[0]?.question;
    if (!question) throw new Error("Missing first question");
    const memory = new RecallIndex();
    const cold = await probe(session, question, memory);
    const sessionId = session.manager.getSessionId();
    const start = performance.now();
    await build(session);
    const buildMs = elapsed(start);
    const diskBytes = (await stat(join(session.root, sessionId, PASSAGE_FILE))).size;
    const reopen = performance.now();
    const db = await PassageStore.open(session.root, sessionId);
    try {
      const sqlite = new RecallIndex(db);
      const reopened = await probe(session, question, sqlite);
      deepStrictEqual(reopened.packet, cold.packet);
      const reopenMs = elapsed(reopen);
      const arms = [
        { index: memory, scores: quality() },
        { index: sqlite, scores: quality() },
        { index: new FullReadIndex(db), scores: quality() },
      ];
      const evaluate = async (arm: typeof arms[number], p: RecallProbe, auto: boolean) => {
        const result = await probe(session, p.question, arm.index, auto);
        const scores = arm.scores;
        if (auto) {
          if (p.expected) {
            scores.auto++;
            scores.autoHits += Number(result.content.includes(p.expected));
          } else {
            scores.distractors++;
            scores.injected += Number(Boolean(result.content));
          }
        } else if (p.expected) {
          const branch = session.manager.getBranch();
          const report = await recallSaved(branch,
            session.root, p.question, 3, undefined, arm.index);
          const passages = report.passages.map(passage => passage.text);
          scores.answerable++;
          scores.top1 += Number(passages[0]?.includes(p.expected) ?? false);
          scores.top3 += Number(passages.some(text => text.includes(p.expected ?? "")));
          scores.stale += Number(Boolean(p.stale && passages[0]?.includes(p.stale) && !passages[0]?.includes(p.expected)));
          scores.pool += Number(result.candidates.some(text => text.includes(p.expected ?? "")));
        }
        return result;
      };
      const measure = async (auto: boolean) => {
        const memoryMs: number[] = [];
        const sqlMs: number[] = [];
        const fullReadMs: number[] = [];

        const questions = probes.filter(p => auto ? p.prefetch : p.expected !== null);
        for (const [i, p] of questions.entries()) {
          const order = [...arms.slice(i % arms.length), ...arms.slice(0, i % arms.length)];
          const results = new Map<typeof arms[number], Awaited<ReturnType<typeof evaluate>>>();
          for (const arm of order) results.set(arm, await evaluate(arm, p, auto));
          const [a, b, full] = arms.map(arm => results.get(arm));
          if (!a || !b || !full) throw new Error("Unpaired query");
          fullReadMs.push(full.ms);
          memoryMs.push(a.ms);
          sqlMs.push(b.ms);
          deepStrictEqual(b.packet, a.packet, `Classifier input changed: ${size}/${p.id}`);
          const evidence = (content: string) => content.replace(/^(?:Saved-result search:|Text archive reads:).*\n/gmu, "");
          deepStrictEqual(evidence(b.content), evidence(a.content), `Evidence changed: ${size}/${p.id}`);
          deepStrictEqual(full.packet, b.packet);
          deepStrictEqual(evidence(full.content), evidence(b.content));
        }
        return { count: questions.length, memoryMs: median(memoryMs),
          fullReadMs: median(fullReadMs), sqliteMs: median(sqlMs) };
      };
      const explicit = await measure(false);
      const prefetch = await measure(true);
      deepStrictEqual(arms[0]?.scores, arms[1]?.scores);
      deepStrictEqual(arms[2]?.scores, arms[1]?.scores);
      return { size, sourceBytes: archives.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0),
        diskBytes, memoryColdMs: round(cold.ms), buildMs: round(buildMs), reopenMs: round(reopenMs),
        explicit, prefetch, quality: arms[0]?.scores };
    } finally {
      db.close();
    }
  } finally {
    await session.cleanup();
  }
}

// A file-level shortlist can bury a decisive line in a long log beneath short
// but incomplete topic matches. Check this separately from the timing corpus.
export async function crowdedQuery() {
  const request = "What is the current approved atlas deployment receipt?";
  const expected = "receipt-final-æøå";
  const session = await recallSession([
    ...Array.from({ length: 16 }, (_, i) => ({
      tool: "read", args: { path: `archive${i}` },
      text: `Current approved policy\nnotes\nnotes\nnotes\nAtlas deployment receipt pending review ${i}.`,
    })),
    { tool: "read", args: { path: "release.log" },
      text: "routine output without findings\n".repeat(500) +
        `Current approved atlas deployment receipt: ${expected}` },
  ]);
  try {
    await build(session);
    const db = await PassageStore.open(session.root, session.manager.getSessionId());
    try {
      const memory = await probe(session, request, new RecallIndex());
      const sqlite = await probe(session, request, new RecallIndex(db));
      deepStrictEqual(sqlite.packet, memory.packet);
      return { memory: memory.content.includes(expected), sqlite: sqlite.content.includes(expected),
        sqliteCandidate: sqlite.candidates.some(text => text.includes(expected)) };
    } finally {
      db.close();
    }
  } finally {
    await session.cleanup();
  }
}

if (import.meta.main) {
  const crowded = await crowdedQuery();
  ok(crowded.memory && crowded.sqlite && crowded.sqliteCandidate);
  console.log(JSON.stringify({ crowded }));
  for (const size of [20, 100, 500, 1000]) console.log(JSON.stringify(await compare(size)));
}
