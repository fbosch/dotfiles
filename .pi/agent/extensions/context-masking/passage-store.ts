import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { loadSqlite } from "../session-history/sqlite";
import { ArchiveValidation } from "./archive-validation";
import type { MaskedItem } from "./evidence-archive";
import { readInOrder } from "./recall-index";
import { lexicalTokens } from "./recall-lexical";
import { recallSegments } from "./recall-segments";

export const PASSAGE_FILE = "recall-v1.sqlite";
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");
// FTS must not reinterpret punctuation, diacritics or query operators. Only
// token fingerprints reach disk, not snippets, source paths or tool arguments.
const termKey = (term: string) => fingerprint(term).slice(0, 32);
const sourceKey = (item: MaskedItem, text: string) =>
  fingerprint((item.toolName === "compaction:calls" ? "calls:" : "text:") + text);

interface Summary { count: number; length: number }

function privateFile(root: string, sessionId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) throw new Error("Invalid recall session");
  if (!lstatSync(root).isDirectory()) throw new Error("Unsafe recall root");
  const dir = join(realpathSync(root), sessionId);
  const parent = lstatSync(dir);
  if (!parent.isDirectory() || (parent.mode & 0o022) || parent.uid !== process.getuid?.())
    throw new Error("Unsafe recall directory");
  const path = join(dir, PASSAGE_FILE);
  try {
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.uid !== parent.uid)
    throw new Error("Unsafe recall database");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw new Error("Unexpected recall sidecar");
  }
  return path;
}

export class PassageStore {
  private constructor(private readonly db: DatabaseSync, private readonly validation: ArchiveValidation) {}

  static async open(root: string, sessionId: string) {
    const { DatabaseSync } = await loadSqlite();
    const path = privateFile(root, sessionId);
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        PRAGMA trusted_schema = OFF;
        PRAGMA busy_timeout = 0;
        PRAGMA journal_mode = MEMORY;
        PRAGMA temp_store = MEMORY;
        CREATE TABLE IF NOT EXISTS sources (
          id INTEGER PRIMARY KEY, digest TEXT UNIQUE NOT NULL, segments INTEGER NOT NULL, length INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS positions (
          source INTEGER NOT NULL, line INTEGER NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(
          terms, content='', tokenize='ascii', detail=none
        );
      `);
      return new PassageStore(db, new ArchiveValidation(dirname(path)));
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() {
    this.validation.close();
    this.db.close();
  }

  async update(root: string, items: readonly MaskedItem[], signal?: AbortSignal) {
    const known = this.db.prepare("SELECT 1 FROM sources WHERE digest = ?");
    const insert = this.db.prepare("INSERT INTO passages(rowid, terms) VALUES (?, ?)");
    const position = this.db.prepare("INSERT INTO positions(source, line) VALUES (?, ?)");
    const add = this.db.prepare("INSERT INTO sources(digest, segments, length) VALUES (?, ?, ?)");
    const setLength = this.db.prepare("UPDATE sources SET length = ? WHERE id = ?");
    let added = 0;
    const load = (item: MaskedItem) =>
      this.validation.read(root, item, sourceKey).catch(() => undefined);
    for await (const { item, read } of readInOrder(items, load, 8, signal)) {
      const id = sourceKey(item, read.text);
      if (known.get(id)) continue;
      const segments = recallSegments(read.text, item.toolName === "compaction:calls");
      // Pathological newline-only output should stay on the bounded memory path.
      if (segments.length > 4096) continue;
      let length = 0;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const source = add.run(id, segments.length, 0).lastInsertRowid;
        for (const segment of segments) {
          const tokens = lexicalTokens(segment.text);
          length += tokens.length;
          const row = position.run(source, segment.line).lastInsertRowid;
          insert.run(row, [...new Set(tokens)].map(termKey).join(" "));
        }
        setLength.run(length, source);
        this.db.exec("COMMIT");
        added++;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    return added;
  }

  // This is a negative filter, not a ranker. A query term anywhere in any
  // passage keeps the whole source eligible for the original window scorer.
  unmatched(terms: ReadonlySet<string>, root?: string) {
    if (!terms.size || terms.size > 128) return;
    this.db.exec("BEGIN");
    try {
      const summaries = new Map<string, Summary>();
      for (const row of this.db.prepare("SELECT * FROM sources").all()) {
        const count = Number(row.segments);
        const length = Number(row.length);
        if (!Number.isSafeInteger(count) || count < 1 || count > 4096 ||
            !Number.isSafeInteger(length) || length < 0) return;
        summaries.set(String(row.digest), { count, length });
      }
      const expression = [...terms].map(termKey).join(" OR ");
      const matches = this.db.prepare(`
        SELECT DISTINCT sources.digest FROM passages
        JOIN positions ON positions.rowid = passages.rowid
        JOIN sources ON sources.id = positions.source
        WHERE passages MATCH ?
      `);
      for (const row of matches.all(expression)) summaries.delete(String(row.digest));
      const reuse = root && this.validation.canReuse(root);
      return {
        fromText: (item: MaskedItem, text: string) => summaries.get(sourceKey(item, text)),
        unchanged: (item: MaskedItem) => reuse ? this.validation.unchanged(item, summaries) : undefined,
        read: reuse ? (item: MaskedItem) => this.validation.read(root, item, sourceKey) : undefined,
      };
    } finally {
      this.db.exec("COMMIT");
    }
  }
}
