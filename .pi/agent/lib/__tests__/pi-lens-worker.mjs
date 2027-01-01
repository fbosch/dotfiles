import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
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
      source: String(result.source).replace("return module.exports; });", `
        return { buildWordIndexOffThread, buildWordIndex, collectWordIndexDocs, serializeWordIndex,
          runLensWorker, serializeSnapshotBody, preparedWordIndexes, searchWordIndex,
          init_project_snapshot, PROJECT_SNAPSHOT_VERSION, resolveAnalysisRootPath }; });`),
    };
  },
});
const lens = (await import(url)).default({
  typebox: await import("typebox"),
  "@earendil-works/pi-tui": await import("@earendil-works/pi-tui"),
});
const root = process.argv[3];
const adopted = resolve(root, "../adopted");
const nested = resolve(adopted, "nested");
mkdirSync(nested, { recursive: true });
writeFileSync(resolve(adopted, "package.json"), "{}");
writeFileSync(resolve(nested, "jsconfig.json"), "{}");
const shared = await import(new URL("./chunk-PKWERESB.js", url));
for (const resolver of [lens.resolveAnalysisRootPath, shared.resolveAnalysisRootPath]) {
  assert.equal(resolver(resolve(nested, "app.jsx"), root), nested);
  assert.equal(resolver(resolve(nested, "app.tsx"), root), adopted);
}
writeFileSync(resolve(nested, "tsconfig.json"), "{}");
for (const resolver of [lens.resolveAnalysisRootPath, shared.resolveAnalysisRootPath]) {
  assert.equal(resolver(resolve(nested, "app.tsx"), root), nested);
  assert.equal(resolver(resolve(nested, "app.py"), root), adopted);
  assert.equal(resolver(resolve(nested, "app.tsx"), adopted), adopted);
}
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
mkdirSync(resolve(root, ".git"), { recursive: true });
const scan = await lens.runLensWorker({ kind: "pi-lens-startup-scan", cwd: root, source: options.source });
assert.ok(scan.threadId > 0);
assert.ok(scan.scan.canWarmCaches);
assert.ok(scan.profile.present);
assert.equal(scan.header.seq, 0);
assert.equal(scan.header.wordIndex, undefined);
const lsp = await lens.runLensWorker({ kind: "pi-lens-lsp-scan", cwd: root });
assert.ok(lsp.threadId > 0);
assert.ok(lsp.files.includes(resolve(root, "example.lua")));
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

const snapshot = { seq: 1, cachedExports: [], wordIndex: undefined };
lens.preparedWordIndexes.set(snapshot, changed.wire);
const persisted = lens.serializeSnapshotBody(snapshot);
assert.deepEqual(JSON.parse(new TextDecoder().decode(persisted.bytes)), {
  seq: 1, cachedExports: [], wordIndex: lens.serializeWordIndex(changed.index),
});
assert.equal(persisted.wordIndexWireBytes, changed.wire.byteLength);

const stop = new AbortController();
process.once("worker", () => stop.abort());
await assert.rejects(lens.buildWordIndexOffThread(root, {}, stop.signal), { name: "AbortError" });