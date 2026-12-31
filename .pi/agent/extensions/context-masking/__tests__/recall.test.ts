import { afterEach, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BeforeAgentStartEvent,

  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { RECALL_LIMITS, recallSaved, registerRecall, createRecallPrefetch } from "../recall";
import { RecallIndex } from "../recall-index";
import { savedItems } from "../evidence-archive";
import { approveEveryCandidate, sessionWith } from "./fixtures";
import { customStartEvent, userStartEvent } from "../../shared/__tests__/agent-start-events";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(texts: string[]) {
  const root = await mkdtemp(join(tmpdir(), "recall-test-"));
  roots.push(root);
  const { manager, resultIds } = sessionWith(texts.map(() => ({ resultChars: 1_000 })));
  const dir = join(root, manager.getSessionId());
  await mkdir(dir);
  const paths: string[] = [];
  for (const [i, text] of texts.entries()) {
    const path = join(dir, `${resultIds[i]}.txt`);
    await writeFile(path, text);
    paths.push(path);
  }
  manager.appendCustomEntry("context-masking", {
    items: paths.map((path, i) => ({
      path,
      entryId: resultIds[i],
      toolName: "read",
    })),
  });
  return { root, manager, paths, resultIds };
}

test("an index hit still requires branch membership and fresh, readable evidence", async () => {
  const { root, manager, paths, resultIds } = await fixture(["audit receipt: abc123"]);
  const path = paths[0];
  const id = resultIds[0];
  if (!path || !id) throw new Error("Missing archive");
  const index = new RecallIndex();
  const branch = manager.getBranch();
  const search = (entries = branch) => recallSaved(entries, root, "audit receipt", 3, undefined, index);
  expect((await search()).text).toContain("abc123");
  expect((await search(branch.filter(entry => entry.id !== id))).scanned).toBe(0);
  expect((await search(branch.filter(entry => entry.type !== "custom"))).scanned).toBe(0);
  await writeFile(path, "audit receipt: xyz987");
  expect(await search()).toEqual(await recallSaved(branch, root, "audit receipt"));
  expect((await search()).text).toContain("xyz987");
  await rm(path);
  expect(await search()).toMatchObject({ skipped: 1, passages: [] });
  const alternate = join(root, "unregistered");
  await writeFile(alternate, "audit receipt: xyz987");
  await symlink(alternate, path);
  expect(await search()).toMatchObject({ skipped: 1, passages: [] });
});

test("shared catalog rows revalidate mutable metadata and appended records", async () => {
  const { root, manager, paths, resultIds } = await fixture(["first", "second"]);
  const row = { entryId: resultIds[0], toolName: "read", path: paths[0] };
  const branch: SessionEntry[] = manager.getBranch().filter(entry => entry.type !== "custom");
  const existing = manager.getBranch().find(entry => entry.type === "custom" && entry.customType === "context-masking");
  if (existing?.type !== "custom") throw new Error("Missing catalog");
  const items = [row];
  branch.push({ ...existing, data: { items } });
  const first = savedItems(branch);
  expect(first.size).toBe(1);
  expect([...savedItems(branch).values()][0]).toBe([...first.values()][0]);
  row.toolName = "bash";
  expect((await recallSaved(branch, root, "first")).scanned).toBe(0);
  items.push({ entryId: resultIds[1], toolName: "read", path: paths[1] });
  expect((await recallSaved(branch, root, "second")).scanned).toBe(1);
});

test("the lexical index reuses identical text but distinguishes literal call catalogs", () => {
  const index = new RecallIndex();
  const item = { entryId: "id", path: "path", toolName: "read" };
  let splits = 0;
  const split = (text: string, literal: boolean) => {
    splits++;
    return [{ text: literal ? text : text.toLowerCase(), line: 1 }];
  };
  const first = index.prepare(item, "ABC", split);
  expect(index.prepare(item, "ABC", split)).toBe(first);
  expect(index.prepare({ ...item, toolName: "compaction:calls" }, "ABC", split).segments[0]?.text).toBe("ABC");
  expect(splits).toBe(2);
});

test("returns the relevant passage with its exact saved path and line numbers", async () => {
  const f = await fixture([
    "routine passed",
    `${"routine passed\n".repeat(120)}Archived audit receipt: audit-æøå-1234\nfinished`,
  ]);
  const report = await recallSaved(f.manager.getBranch(), f.root, "old audit receipt");
  expect(report.passages).toHaveLength(1);
  expect(report.text).toContain("audit-æøå-1234");
  expect(report.text).toContain("121│Archived audit receipt");
  expect(report.text).toContain(f.paths[1] ?? "");
  expect(report.scanned).toBe(2);
  expect(report.skipped).toBe(0);
  expect(report.limited).toBe(false);
});

test("distinguishes no match from unreadable or missing artifacts", async () => {
  const f = await fixture(["routine passed"]);
  expect((await recallSaved(f.manager.getBranch(), f.root, "audit receipt")).passages).toHaveLength(
    0,
  );
  await rm(f.paths[0] ?? "");
  const report = await recallSaved(f.manager.getBranch(), f.root, "audit receipt");
  expect(report.skipped).toBe(1);
  expect(report.scanned).toBe(0);
});

test("does not read unrecorded results, arbitrary paths, or symlinks", async () => {
  const f = await fixture(["routine passed"]);
  const secret = join(f.root, "secret.txt");
  await writeFile(secret, "audit receipt: forbidden");
  f.manager.appendCustomEntry("context-masking", {
    items: [
      { entryId: f.resultIds[0], toolName: "read", path: secret },
      { entryId: "absent-entry", toolName: "read", path: f.paths[0] },
    ],
  });
  let report = await recallSaved(f.manager.getBranch(), f.root, "audit receipt");
  expect(report.scanned).toBe(0);
  expect(report.text).not.toContain("forbidden");
  await rm(f.paths[0] ?? "");
  await symlink(secret, f.paths[0] ?? "");
  f.manager.appendCustomEntry("context-masking", {
    items: [{ entryId: f.resultIds[0], toolName: "read", path: f.paths[0] }],
  });
  report = await recallSaved(f.manager.getBranch(), f.root, "audit receipt");
  expect(report.scanned).toBe(0);
  expect(report.skipped).toBe(1);
});

test("rejects symlinked session directories", async () => {
  const f = await fixture(["audit receipt: forbidden"]);
  const original = join(f.root, f.manager.getSessionId());
  const moved = join(f.root, "moved");
  await mkdir(moved);
  const name = `${f.resultIds[0]}.txt`;
  await link(f.paths[0] ?? "", join(moved, name));
  await rm(original, { recursive: true });
  await symlink(moved, original);
  const report = await recallSaved(f.manager.getBranch(), f.root, "audit");
  expect(report.scanned).toBe(0);
  expect(report.skipped).toBe(1);
});

test("reports scan limits and bounds returned output", async () => {
  const f = await fixture([`audit receipt: found\n${"x".repeat(RECALL_LIMITS.fileBytes * 2)}`]);
  const report = await recallSaved(f.manager.getBranch(), f.root, "audit receipt");
  expect(report.bytes).toBe(2 * RECALL_LIMITS.fileBytes);
  expect(report.limited).toBe(true);
  expect(report.text.length).toBeLessThanOrEqual(RECALL_LIMITS.outputChars);
  expect(report.text).toContain("found");
});

test("rejects invalid queries, supports cancellation, and follows only supplied branch records", async () => {
  const f = await fixture(["audit receipt: found"]);
  await expect(recallSaved(f.manager.getBranch(), f.root, " ", 1)).rejects.toThrow();
  await expect(recallSaved(f.manager.getBranch(), f.root, "audit", 4)).rejects.toThrow();
  await expect(
    recallSaved(f.manager.getBranch(), f.root, "audit", 1, AbortSignal.abort()),
  ).rejects.toThrow();
  const withoutRecords: SessionEntry[] = f.manager.getBranch().filter((e) => e.type !== "custom");
  expect((await recallSaved(withoutRecords, f.root, "audit")).scanned).toBe(0);
});

test("registers recall as an optional deferred tool without changing the active tool set", () => {
  const tools: { name: string; exposure: string | undefined }[] = [];
  registerRecall({
    registerTool: (tool) => {
      tools.push({ name: tool.name, exposure: tool.exposure });
    },
  });
  expect(tools[0]).toMatchObject({ name: "recall", exposure: "deferred" });
});

test("returns the matching region of an oversized line", async () => {
  const f = await fixture([
    `${"x".repeat(2_000)} audit receipt: audit-long-line ${"y".repeat(2_000)}`,
  ]);
  const report = await recallSaved(f.manager.getBranch(), f.root, "audit receipt");
  expect(report.text).toContain("audit-long-line");
});

test("prefetch adds relevant passages once, skips unrelated and custom requests, and honors disablement", async () => {
  const f = await fixture(["Archived audit receipt: audit-prefetched"]);
  let enabled = true;
  const handler = createRecallPrefetch(
    () => f.root,
    () => enabled,
    { classifier: approveEveryCandidate },
  );
  const ctx = { sessionManager: f.manager } as unknown as ExtensionContext;
  const invoke = async (event: unknown) => {
    return handler(event as BeforeAgentStartEvent, ctx);
  };
  const message = userStartEvent("What was the archived audit receipt?");
  expect(await invoke(customStartEvent())).toBeUndefined();
  expect(await invoke(userStartEvent("What is 17 * 23?"))).toBeUndefined();
  enabled = false;
  expect(await invoke(message)).toBeUndefined();
  enabled = true;
  const result = await invoke(message);
  expect(result?.message?.content).toContain("audit-prefetched");
  expect(f.manager.getEntries().filter((e) => e.type === "custom_message")).toHaveLength(0);
  if (!result?.message) throw new Error("Missing recalled passage");
  f.manager.appendCustomMessageEntry(result.message.customType, result.message.content, false);
  expect(await invoke(message)).toBeUndefined();
});

test("searches beyond the former total byte budget while bounding returned output", async () => {
  const f = await fixture(Array.from({ length: 17 }, (_, index) =>
    `audit receipt: recorded-${index}\n`.padEnd(RECALL_LIMITS.fileBytes, "x")));
  const report = await recallSaved(f.manager.getBranch(), f.root, "audit receipt recorded-0", 1);
  expect(report.scanned).toBe(17);
  expect(report.bytes).toBe(2 * 17 * RECALL_LIMITS.fileBytes);
  expect(report.text).toContain("recorded-0");
  expect(report.text.length).toBeLessThanOrEqual(RECALL_LIMITS.outputChars);
});

test("splits long saved lines into bounded passages that fit the output cap", async () => {
  const f = await fixture(
    Array.from({ length: 3 }, (_, file) =>
      Array.from({ length: 6 }, (_, i) =>
        (i === 3 ? `audit receipt r-${file} ` : "other ").padEnd(790, "x"),
      ).join("\n"),
    ),
  );
  const report = await recallSaved(f.manager.getBranch(), f.root, "audit receipt");
  expect(report.passages).toHaveLength(3);
  expect(report.text.length).toBeLessThanOrEqual(RECALL_LIMITS.outputChars);
  expect(report.text).not.toContain("[line clipped]");
  expect(report.text).toContain("4│audit receipt");
});

test("collapses the same evidence line from several saves into one passage with a count", async () => {
  const error = "error: cannot connect to socket at '/nix/var/nix/daemon-socket/socket': Operation not permitted";
  const f = await fixture([
    JSON.stringify({ name: "sdk", result: { output: `$ bun lib/runtime-sdk.ts\n${error}\n` } }),
    JSON.stringify({ i: 1, result: { output: `$ bun lib/runtime-sdk.ts --check\n${error}\n` } }),
    `${error}\nexit 1`,
    "Approved daemon socket path: /run/nix/socket-v2",
  ]);
  const report = await recallSaved(f.manager.getBranch(), f.root, "nix daemon socket error", 3);
  expect(report.passages.filter((passage) => passage.text.includes("Operation not permitted"))).toHaveLength(1);
  expect(report.text).toContain("Same passage in 2 other saved outputs.");
  expect(report.text).toContain("/run/nix/socket-v2");
});

test("streaming selection counts repeated evidence across more than 80 archives", async () => {
  const f = await fixture(Array.from({ length: 101 }, () => "Archived audit receipt: repeated-101"));
  const report = await recallSaved(f.manager.getBranch(), f.root, "audit receipt", 1);
  expect(report.passages).toHaveLength(1);
  expect(report.passages[0]?.path).toBe(f.paths.at(-1));
  expect(report.passages[0]?.duplicates).toBe(100);
  expect(report.text).toContain("Same passage in 100 other saved outputs.");
});

test("matches split identifiers, plurals, and exact compounds", async () => {
  const f = await fixture([
    "const roundedPercent = Math.round(percent);\ncolor: roundedPercent >= 50 ? warning : error",
    "  const cachePercent = cachedInputTokens / totalInputTokens;",
    "unrelated routine output",
  ]);
  const branch = f.manager.getBranch();
  expect((await recallSaved(branch, f.root, "cache percent formula", 1)).text).toContain("cachedInputTokens");
  expect((await recallSaved(branch, f.root, "rounded percent thresholds", 1)).text).toContain("roundedPercent >= 50");
  expect((await recallSaved(branch, f.root, "cachePercent", 1)).text).toContain("const cachePercent");
});

test("searches JSON-encoded output as decoded lines and cites the saved line", async () => {
  const output = [
    ...Array.from({ length: 40 }, (_, i) => `routine step ${i}: passed with nominal timing`),
    'Configured classifier: "typesafe/jev-1.14" with fallback luna',
    ...Array.from({ length: 40 }, (_, i) => `trailing step ${i}: passed with nominal timing`),
  ].join("\n");
  const f = await fixture([
    [
      "Script completed",
      JSON.stringify({ name: "settings", result: JSON.stringify({ text: output }) }),
    ].join("\n"),
  ]);
  const report = await recallSaved(f.manager.getBranch(), f.root, "configured classifier fallback");
  expect(report.text).toContain('2│Configured classifier: "typesafe/jev-1.14" with fallback luna');
  expect(report.text).not.toContain("\\n");
  expect(report.text).not.toContain("[line clipped]");
});

test("retrieves the oldest evidence without its source path", async () => {
  const count = 90;
  const f = await fixture(Array.from({ length: count }, (_, i) =>
    i === 0 ? "Archived audit receipt: oldest-007" : "routine passed"));
  const report = await recallSaved(f.manager.getBranch(), f.root, "audit receipt");
  expect(report.scanned).toBe(count);
  expect(report.text).toContain("oldest-007");
  expect(report.text).toContain(f.paths[0] ?? "");
});
