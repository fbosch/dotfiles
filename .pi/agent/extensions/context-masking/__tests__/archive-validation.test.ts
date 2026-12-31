import { expect, test } from "bun:test";
import { watch } from "node:fs";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveValidation } from "../archive-validation";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "archive-validation-"));
  const directory = join(root, "session");
  await mkdir(directory);
  const item = { entryId: "a", toolName: "read", path: join(directory, "a.txt") };
  await writeFile(item.path, "alpha");
  return { root, directory, item, cleanup: () => rm(root, { force: true, recursive: true }) };
}

const misses = new Map([["alpha", { count: 1, length: 1 }]]);
const identity = (_item: unknown, text: string) => text;

test("watch notifications invalidate the matching file and watcher failure disables reuse", async () => {
  const f = await fixture();
  const watcher = watch(f.directory, { persistent: false });
  const cache = new ArchiveValidation(f.directory, () => watcher);
  try {
    await cache.read(f.root, f.item, identity);
    watcher.emit("change", "change", "unrelated.txt");
    expect(await cache.unchanged(f.item, misses)).toBeDefined();
    watcher.emit("change", "rename", "a.txt");
    expect(await cache.unchanged(f.item, misses)).toBeUndefined();
    await cache.read(f.root, f.item, identity);
    watcher.emit("error", new Error("watch unavailable"));
    expect(cache.canReuse(f.root)).toBe(false);
    expect(await cache.unchanged(f.item, misses)).toBeUndefined();
    expect((await cache.read(f.root, f.item, identity)).text).toBe("alpha");
  } finally {
    cache.close();
    await f.cleanup();
  }
});

test("metadata rejects a same-size in-place edit even when no watch event arrives", async () => {
  const f = await fixture();
  // Watch another directory to model a dropped event without timing assumptions.
  const cache = new ArchiveValidation(f.directory, () => watch(f.root, { persistent: false }));
  try {
    const old = await stat(f.item.path);
    await cache.read(f.root, f.item, identity);
    expect(await cache.unchanged(f.item, misses)).toBeDefined();
    await writeFile(f.item.path, "gamma");
    await utimes(f.item.path, old.atime, old.mtime);
    expect(await cache.unchanged(f.item, misses)).toBeUndefined();
  } finally {
    cache.close();
    await f.cleanup();
  }
});

test("watch setup failure falls back to regular reads", async () => {
  const f = await fixture();
  const cache = new ArchiveValidation(f.directory, () => { throw new Error("watch limit"); });
  try {
    expect(cache.canReuse(f.root)).toBe(false);
    expect((await cache.read(f.root, f.item, identity)).text).toBe("alpha");
    expect(await cache.unchanged(f.item, misses)).toBeUndefined();
  } finally {
    cache.close();
    await f.cleanup();
  }
});
