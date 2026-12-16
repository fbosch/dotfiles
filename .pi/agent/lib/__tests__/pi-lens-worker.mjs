import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Expose the bundle internals only in this test process. Workers load the real entry point.
const url = pathToFileURL(resolve(process.argv[2])).href;
registerHooks({
  load(id, context, next) {
    const result = next(id, context);
    if (id !== url) return result;
    return {
      ...result,
      source: `${result.source}
        export { buildWordIndexOffThread, buildWordIndex, collectWordIndexDocs, serializeWordIndex,
          searchWordIndex, init_project_snapshot, PROJECT_SNAPSHOT_VERSION };`,
    };
  },
});
const lens = await import(url);
const root = process.argv[3];
writeFileSync(resolve(root, "example.lua"), "local myIdentifier = 10\nprint(myIdentifier)\n".repeat(10000));
for (let i = 0; i < 20; i++) {
  writeFileSync(resolve(root, `other${i}.lua`), "local OtherIdentifier = 1\n");
}

let ticks = 0;
const clock = setInterval(() => ticks++, 10);
const job = await lens.buildWordIndexOffThread(root).finally(() => clearInterval(clock));
assert.ok(job.threadId > 0);
assert.ok(ticks > 0);
assert.equal(job.index.docCount, 21);
const expected = lens.buildWordIndex(await lens.collectWordIndexDocs(root));
const original = lens.serializeWordIndex(expected);
assert.deepEqual(lens.serializeWordIndex(job.index), original);
assert.deepEqual(lens.searchWordIndex(job.index, "myIdentifier"), lens.searchWordIndex(expected, "myIdentifier"));

lens.init_project_snapshot();
const path = resolve(root, "../snapshot.json");
writeFileSync(path, JSON.stringify({
  version: lens.PROJECT_SNAPSHOT_VERSION,
  projectRoot: root,
  generatedAt: new Date().toISOString(),
  seq: 0,
  files: {},
  symbols: {},
  reverseDeps: {},
  cachedExports: [],
  wordIndex: original,
}));
const options = { snapshotRoot: root, source: { body: { path, gz: false } }, effectiveSeq: 0, unlockedThrough: 0 };
const again = await lens.buildWordIndexOffThread(root, options);
assert.equal(again.result.mode, "incremental");
assert.equal(again.result.reused, 21);
assert.equal(again.save, false);
assert.deepEqual(lens.serializeWordIndex(again.index), original);

writeFileSync(resolve(root, "other1.lua"), "local ChangedIdentifier = 101\n");
const changed = await lens.buildWordIndexOffThread(root, options);
assert.equal(changed.result.refreshed, 1);
assert.equal(changed.save, true);
assert.ok(lens.searchWordIndex(changed.index, "ChangedIdentifier").length > 0);

const stop = new AbortController();
process.once("worker", () => stop.abort());
await assert.rejects(lens.buildWordIndexOffThread(root, {}, stop.signal), { name: "AbortError" });
