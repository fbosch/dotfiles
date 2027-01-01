import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";

const bundle = readFileSync(
  resolve(import.meta.dir, "../../npm/node_modules/pi-lens/dist/core.cjs"),
  "utf8",
);

function section(startMarker: string, endMarker: string): string {
  const start = bundle.indexOf(startMarker);
  const end = bundle.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end < 0) throw new Error(`Missing Pi Lens section: ${startMarker}`);
  return bundle.slice(start, end);
}

const policy = section("var CACHE_TELEMETRY_ENABLED = ", "\nfunction observeCacheContext(");
const entryPoints = [
  "observeCacheContext",
  "logCacheUsage",
  "observeCachePrefix",
  "recordTurnEndAdvisoryBytes",
  "recordToolResultDelivery",
  "emitCacheUsageSummaryAtSessionEnd",
] as const;
const instrumentation = entryPoints
  .map((name) => `${section(`function ${name}(`, "\n}")}\n}`)
  .join("\n");

test("cache telemetry skips message access, hashing, attribution, and logging", () => {
  const touches: string[] = [];
  const unexpected = (name: string) => () => {
    touches.push(name);
    throw new Error(`Disabled telemetry accessed ${name}`);
  };
  const input = new Proxy(
    {},
    {
      get: (_target, key) => unexpected(`input.${String(key)}`)(),
    },
  );
  const telemetry = runInNewContext(
    `${policy}\n${instrumentation}\n({ ${entryPoints.join(", ")} })`,
    {
      sessionLookupKey: unexpected("sessionLookupKey"),
      attributionFor: unexpected("attributionFor"),
      cacheCellOf: unexpected("cacheCellOf"),
      rollingMessageDigests: unexpected("rollingMessageDigests"),
      logLatency: unexpected("logLatency"),
    },
  ) as Record<(typeof entryPoints)[number], (...args: unknown[]) => unknown>;

  for (const name of entryPoints) {
    const result = telemetry[name](input, input, input, input, input);
    expect(result).toBe(name === "observeCachePrefix" ? "empty" : undefined);
  }
  expect(touches).toEqual([]);
});

test("message_end settles live answers without attributing cache usage", () => {
  const settled: unknown[] = [];
  let handler: ((event: object, ctx: object) => void) | undefined;
  const code = section('  pi.on("message_end",', "\n  const observeRequest = ");
  runInNewContext(`${policy}\n${code}`, {
    lensEnabled: true,
    pi: { on: (_name: string, callback: typeof handler) => { handler = callback; } },
    probeCtxActive: (ctx: { active: boolean }) => ctx.active,
    isModelAnswer: (message: string) => message === "answer",
    entryReader: (ctx: object) => ctx,
    transcriptEntries: { settle: (...args: unknown[]) => settled.push(args) },
    surfaceHandlerCrash: (_name: string, error: unknown) => { throw error; },
    dbg: () => {},
  });
  if (!handler) throw new Error("Missing message_end handler");
  handler({ message: "answer" }, { active: false });
  handler({ message: "answer" }, { active: true });
  expect(settled).toEqual([[{ active: true }, true]]);
});

test("before_agent_start delivers pending findings only when enabled", async () => {
  const code = section('  pi.on("before_agent_start", wrapSessionEventHandler("before_agent_start", async (_event, ctx) => {', '\n  pi.on("agent_before_settle",');
  for (const enabled of [true, false]) {
    const message = { content: "LSP findings" };
    const handler = runInNewContext(`${policy}\n${code}`, {
      pi: { on: (_name: string, callback: unknown) => callback },
      wrapSessionEventHandler: (_name: string, callback: unknown) => callback,
      lensEnabled: true,
      contextInjectionEnabled: enabled,
      transcriptEntries: { draftForPrompt: () => message },
      entryReader: () => ({}),
      dbg: () => {},
    });
    expect(await handler({}, {})).toEqual(enabled ? { message } : undefined);
  }
});
