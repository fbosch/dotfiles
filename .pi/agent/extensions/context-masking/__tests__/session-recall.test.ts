import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recallableTextArchiveRecords } from "../evidence-archive";
import { PASSAGE_FILE } from "../passage-store";
import { recallSaved } from "../recall";
import { SessionRecall } from "../session-recall";
import { sessionWith } from "./fixtures";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "recall-index-"));
  const { manager, resultIds } = sessionWith([{ resultChars: 100 }, { resultChars: 100 }]);
  const id = manager.getSessionId();
  const directory = join(root, id);
  await mkdir(directory, { mode: 0o700 });
  const session = new SessionRecall(root, id);
  const commit = async (position: number, content: string) => {
    const entryId = resultIds[position];
    if (!entryId) throw new Error("Missing result");
    const path = join(directory, `${entryId}.txt`);
    await writeFile(path, content);
    manager.appendCustomEntry("context-masking", { items: [{ path, entryId, toolName: "read" }] });
    return manager.getBranch();
  };
  return {
    session, root, commit, file: join(directory, PASSAGE_FILE),
    async cleanup() {
      session.close();
      await rm(root, { force: true, recursive: true });
    },
  };
}

test("verified misses skip bytes but a same-size replacement with restored mtime is searched", async () => {
  const f = await setup();
  try {
    const branch = await f.commit(0, "alpha receipt");
    await f.session.observe(branch);
    const item = recallableTextArchiveRecords(branch)[0];
    if (!item) throw new Error("Missing archive");
    const index = f.session.index();
    const search = () => recallSaved(branch, f.root, "gamma", 3, undefined, index);
    expect(await search()).toMatchObject({ scanned: 1, bytes: 0, passages: [] });
    const old = await stat(item.path);
    const replacement = `${item.path}.new`;
    await writeFile(replacement, "gamma receipt");
    await utimes(replacement, old.atime, old.mtime);
    await rename(replacement, item.path);
    expect((await search()).passages[0]?.text).toContain("gamma receipt");
    await rm(item.path);
    await symlink(f.file, item.path);
    expect(await search()).toMatchObject({ skipped: 1, passages: [] });
  } finally {
    await f.cleanup();
  }
});

test("metadata cannot authorize a different snapshot, root, or partial-read status", async () => {
  const f = await setup();
  try {
    const branch = await f.commit(0, "alpha ".repeat(24_000));
    await f.session.observe(branch);
    const item = recallableTextArchiveRecords(branch)[0];
    if (!item) throw new Error("Missing archive");
    const index = f.session.index();
    const terms = new Set(["absent"]);
    const lookup = index.unmatched(terms, f.root);
    expect(await lookup?.unchanged(item)).toMatchObject({ partial: true });
    expect(await lookup?.unchanged({ ...item, text: "different" })).toBeUndefined();
    expect(await lookup?.unchanged({ ...item, archiveId: "a".repeat(64) })).toBeUndefined();
    expect(await index.unmatched(terms, tmpdir())?.unchanged(item)).toBeUndefined();
    expect(await recallSaved(branch, f.root, "absent", 3, undefined, index))
      .toMatchObject({ bytes: 0, limited: true, scanned: 1 });
    f.session.close();
    expect(await lookup?.unchanged(item)).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

test("commits add passages asynchronously and the active branch still controls eligibility", async () => {
  const f = await setup();
  try {
    const first = await f.commit(0, "alpha receipt");
    const building = f.session.observe(first);
    const search = (branch: typeof first, query: string) =>
      recallSaved(branch, f.root, query, 3, undefined, f.session.index());
    expect((await search(first, "alpha")).passages).toHaveLength(1);
    await building;
    expect(existsSync(f.file)).toBe(true);
    const both = await f.commit(1, "beta receipt");
    const pending = f.session.observe(both);
    expect(f.session.observe(both)).toBe(pending);
    await pending;
    const misses = f.session.index().unmatched(new Set(["missing"]));
    const [a, b] = recallableTextArchiveRecords(both);
    if (!a || !b || !misses) throw new Error("Missing persistent index");
    expect(misses.fromText(a, "alpha receipt")?.count).toBe(1);
    expect(misses.fromText(b, "beta receipt")?.count).toBe(1);
    expect((await search(both, "beta")).passages).toHaveLength(1);
    expect((await search(first, "beta")).passages).toHaveLength(0);
    const old = f.session.index();
    f.session.close();
    expect(old.unmatched(new Set(["alpha"]))).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

test("cancelled startup never creates an index", async () => {
  const f = await setup();
  try {
    const pending = f.session.observe(await f.commit(0, "alpha receipt"));
    f.session.close();
    await pending;
    expect(existsSync(f.file)).toBe(false);
  } finally {
    await f.cleanup();
  }
});

test("unusable SQLite file falls back to original evidence", async () => {
  const f = await setup();
  try {
    await writeFile(f.file, "not a database", { mode: 0o600 });
    const branch = await f.commit(0, "original evidence");
    await f.session.observe(branch);
    const report = await recallSaved(branch, f.root, "original", 3, undefined, f.session.index());
    expect(report.passages[0]?.text).toContain("original evidence");
  } finally {
    await f.cleanup();
  }
});
