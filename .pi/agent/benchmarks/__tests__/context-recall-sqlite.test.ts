import { expect, test } from "bun:test";
import { link, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { recallableTextArchiveRecords } from "../../extensions/context-masking/evidence-archive";
import { PASSAGE_FILE, PassageStore } from "../../extensions/context-masking/passage-store";
import { recallSaved } from "../../extensions/context-masking/recall";
import { RecallIndex } from "../../extensions/context-masking/recall-index";
import { recallSession } from "../context-recall-offline";
import { crowdedQuery } from "../context-recall-sqlite";

test("a decisive passage in a long log survives 16 shorter near matches", async () => {
  expect(await crowdedQuery()).toEqual({ memory: true, sqlite: true, sqliteCandidate: true });
});

test("reopened FTS5 index reuses verified prefixes and handles changed or missing evidence", async () => {
  const session = await recallSession(["alpha", "beta"].map(text => ({ tool: "read", args: {}, text })));
  const { root, manager } = session;
  const branch = manager.getBranch();
  const items = recallableTextArchiveRecords(branch);
  const id = manager.getSessionId();
  try {
    const initial = await PassageStore.open(root, id);
    try {
      expect(await initial.update(root, items)).toBe(2);
    } finally {
      initial.close();
    }
    const path = join(root, id, PASSAGE_FILE);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await readFile(path)).includes("alpha")).toBe(false);
    const db = await PassageStore.open(root, id);
    try {
      const first = items[0];
      if (!first) throw new Error("Missing archive");
      const index = new RecallIndex(db);
      const search = (term: string) => recallSaved(branch, root, term, 3, undefined, index);
      expect(await db.update(root, items)).toBe(0);
      expect(db.unmatched(new Set(["beta"]))?.fromText(first, "alpha")).toEqual({ count: 1, length: 1 });
      expect((await search("alpha")).passages[0]?.path).toBe(first.path);
      await writeFile(first.path, "gamma");
      expect((await search("gamma")).passages[0]?.path).toBe(first.path);
      expect(await db.update(root, items)).toBe(1);
      expect((await search("alpha")).passages).toHaveLength(0);
      await rm(first.path);
      expect(await search("gamma")).toMatchObject({ skipped: 1, passages: [] });
      expect((await search("beta")).passages).toHaveLength(1);
    } finally {
      db.close();
    }
  } finally {
    await session.cleanup();
  }
});

test("untrusted links and invalid session IDs cannot redirect SQLite writes", async () => {
  const { root, manager, cleanup } = await recallSession([]);
  const id = manager.getSessionId();
  const path = join(root, id, PASSAGE_FILE);
  const target = join(root, "unrelated");
  try {
    await writeFile(target, "untouched", { mode: 0o600 });
    await expect(PassageStore.open(root, "..")).rejects.toThrow("Invalid recall session");
    await symlink(target, path);
    await expect(PassageStore.open(root, id)).rejects.toThrow("Unsafe recall database");
    await rm(path);
    await link(target, path);
    await expect(PassageStore.open(root, id)).rejects.toThrow("Unsafe recall database");
    expect(await readFile(target, "utf8")).toBe("untouched");
  } finally {
    await cleanup();
  }
});
