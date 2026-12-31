import { afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClassifierRegistry, type ClassifierRequestContext, createClassifierRequester, installClassifierGate,
} from "../classifier";
import { getClassifierSanitizer } from "../classifier-sanitizer";
import { AttemptTiming } from "../classifier-schedule";
import type { ClassifierTrace } from "../classifier-timing";
import { createNativeClassifierRegistry } from "./native-classifier-registry";

const input: ClassifierRequestContext = {
  state: { request: "Synthetic request" },
  questions: { gate: { type: "bool", instructions: "Is this synthetic?", criteria: { true: "Yes", false: "No" } } },
};
const roots: string[] = [];
let native: Awaited<ReturnType<typeof createNativeClassifierRegistry>>;
beforeAll(async () => {
  native = await createNativeClassifierRegistry();
  await (await getClassifierSanitizer()).sanitize("warm");
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "schedule-"));
  roots.push(root);
  const request = createClassifierRequester(Date.now, root);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const registry: ClassifierRegistry = {
    findOfType: native.findOfType.bind(native),
    async classify(model, _input, options) {
      calls.push(model.id);
      if (options?.signal) signals.push(options.signal);
      started.resolve();
      await release.promise;
      return {
        api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: 0,
        answers: { gate: { type: "bool", probability: 1 } },
        usage: { input: 5, output: 1, totalTokens: 6, cacheRead: 0, cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
    },
  };
  return { root, request, registry, calls, started: started.promise, release: release.resolve, signals };
}

test("single candidate gets the full deadline; fallbacks adapt and reserve time for later models", () => {
  const timing = new AttemptTiming();
  expect(timing.allowance(2400, ["a", "b", "c", "d"], true)).toBe(1200);
  expect(timing.allowance(1200, ["b", "c", "d"], false)).toBe(500);
  expect(timing.allowance(700, ["c", "d"], false)).toBe(437);
  expect(timing.allowance(2400, ["a"], true)).toBe(2400);
  expect(timing.allowance(134, ["d"], false)).toBe(134);
  timing.observe("b", 200);
  expect(timing.allowance(1200, ["b", "c", "d"], false)).toBe(200);
  timing.observe("b", 1000);
  expect(timing.allowance(1200, ["b", "c", "d"], false)).toBe(333);
});

test("in-flight sharing bills once, isolates answers and never caches completed work", async () => {
  const f = fixture();
  const first = f.request(f.registry, input);
  await f.started;
  const second = f.request(f.registry, structuredClone(input));
  f.release();
  const [a, b] = await Promise.all([first, second]);
  expect(f.calls).toHaveLength(1);
  expect(a.usage?.totalTokens).toBe(6);
  expect(b.usage).toBeUndefined();
  if (!a.ok || !b.ok) throw new Error("Missing answers");
  expect(a.value).toEqual(b.value);
  expect(a.value.answers).not.toBe(b.value.answers);
  await f.request(f.registry, input);
  expect(f.calls).toHaveLength(2);
});

test("one cancellation preserves the remaining subscriber and transfers billing", async () => {
  const f = fixture();
  const cancel = new AbortController();
  const first = f.request(f.registry, input, { signal: cancel.signal });
  const second = f.request(f.registry, input);
  await f.started;
  cancel.abort();
  expect(await first).toMatchObject({ ok: false, reason: "caller-cancellation" });
  expect(f.signals[0]?.aborted).toBe(false);
  f.release();
  expect(await second).toMatchObject({ ok: true, usage: { totalTokens: 6 } });
  expect(f.calls).toHaveLength(1);
});

test("last cancellation stops the transport and a subsequent call starts fresh", async () => {
  const f = fixture();
  const cancel = new AbortController();
  const first = f.request(f.registry, input, { signal: cancel.signal });
  await f.started;
  cancel.abort();
  expect(await first).toMatchObject({ reason: "caller-cancellation" });
  expect(f.signals[0]?.aborted).toBe(true);
  f.release();
  expect((await f.request(f.registry, input)).ok).toBe(true);
  expect(f.calls).toHaveLength(2);
});

test("cancelling the final caller preserves earlier billed fallback usage", async () => {
  const f = fixture();
  const controller = new AbortController();
  const original = f.registry.classify;
  let calls = 0;
  f.registry.classify = async (model, data, options) => {
    if (++calls === 2) {
      controller.abort();
      return new Promise(() => {});
    }
    const result = await original(model, data, options);
    return { ...result, stopReason: "error", answers: {} };
  };
  f.release();
  expect(await f.request(f.registry, input, { signal: controller.signal })).toMatchObject({
    ok: false, reason: "caller-cancellation", usage: { totalTokens: 6 },
  });
  expect(calls).toBe(2);
});
test("deadlines, transports, registry, input, policy context and model routes stay isolated", async () => {
  const f = fixture();
  const jobs = [
    f.request(f.registry, input),
    f.request(f.registry, input, { timeoutMs: 2000 }),
    f.request(f.registry, input, { fetch: async () => new Response() }),
    f.request({ ...f.registry }, input),
    f.request(f.registry, { ...input, state: { request: "another" } }),
    f.request(f.registry, input, { settingsContext: { cwd: f.root, isProjectTrusted: () => false } }),
  ];
  await f.started;
  writeFileSync(join(f.root, "settings.json"), JSON.stringify({
    classifier: { providers: [{ provider: "openrouter", model: "typesafe/jev-1.14" }] },
  }));
  jobs.push(f.request(f.registry, input));
  writeFileSync(join(f.root, "settings.json"), JSON.stringify({ classifier: { enabled: false } }));
  expect(await f.request(f.registry, input)).toMatchObject({ reason: "disabled" });
  f.release();
  expect((await Promise.all(jobs)).every(value => value.ok)).toBe(true);
  expect(f.calls).toHaveLength(jobs.length);
});

test("slow primary and secondary cannot consume the third model's entire deadline", async () => {
  const f = fixture();
  const success = f.registry.classify;
  const attempts: string[] = [];
  f.registry.classify = async (model, data, options) => {
    attempts.push(model.id);
    if (attempts.length < 3) return new Promise(() => {});
    return success(model, data, options);
  };
  f.release();
  const result = await f.request(f.registry, input, { timeoutMs: 360 });
  expect(result.ok).toBe(true);
  expect(attempts).toEqual(["typesafe/jev-1.16", "typesafe/jev-1.14", "openai/gpt-6-luna-decisions"]);
});

test("a redaction timeout cannot dispatch a late request", async () => {
  const f = fixture();
  const detector = await getClassifierSanitizer();
  const scan = spyOn(detector, "sanitizeBatch").mockImplementation(() => new Promise(() => {}));
  try {
    const traces: ClassifierTrace[] = [];
    expect(await f.request(f.registry, input, { timeoutMs: 30, onTrace: t => traces.push(t) }))
      .toMatchObject({ reason: "timeout", stage: "request" });
    expect(f.calls).toHaveLength(0);
    expect(traces[0]?.attempts).toEqual([]);
    expect(traces[0]?.sanitizeMs).toBeGreaterThan(0);
  } finally {
    scan.mockRestore();
  }
});

test("trace distinguishes provider setup, transport, response and success without prompt data", async () => {
  const f = fixture();
  const success = f.registry.classify;
  const traces: ClassifierTrace[] = [];
  let calls = 0;
  f.registry.classify = async (model, data, options) => {
    calls++;
    if (calls === 1) return new Promise(() => {});
    await options?.fetch?.("https://fixture.invalid/private-url");
    return success(model, data, options);
  };
  f.release();
  const result = await f.request(f.registry, input, {
    timeoutMs: 400,
    onTrace: trace => traces.push(trace),
    fetch: async () => calls === 2 ? new Response("private-body", { status: 503 }) : new Response(),
  });
  expect(result.ok).toBe(true);
  expect(traces).toHaveLength(1);
  const attempts = traces[0]?.attempts;
  expect(attempts?.[0]).toMatchObject({ lastPhase: "providerSetup", dispatched: false, outcome: "timeout" });
  expect(attempts?.[1]).toMatchObject({ dispatched: true, httpStatus: 503, outcome: "http-status" });
  expect(attempts?.[2]).toMatchObject({ lastPhase: "response", httpStatus: 200, outcome: "ok" });
  expect(JSON.stringify(traces)).not.toMatch(/Synthetic request|private-body|private-url|fixture.invalid/);
});

test("a gated fallback reuses only this request's redactions", async () => {
  const f = fixture();
  const success = f.registry.classify;
  let attempt = 0;
  f.registry.classify = async (model, data, options) => {
    const result = await success(model, data, options);
    return ++attempt % 2 ? { ...result, stopReason: "error", answers: {} } : result;
  };
  const restore = installClassifierGate(f.registry, { cwd: f.root, isProjectTrusted: () => false }, f.root);
  const scan = spyOn(await getClassifierSanitizer(), "sanitizeBatch");
  try {
    f.release();
    expect((await f.request(f.registry, input)).ok).toBe(true);
    expect(scan.mock.calls.filter(([values]) => values.includes("Synthetic request"))).toHaveLength(1);
    expect((await f.request(f.registry, input)).ok).toBe(true);
    expect(scan.mock.calls.filter(([values]) => values.includes("Synthetic request"))).toHaveLength(2);
    expect(attempt).toBe(4);
  } finally {
    scan.mockRestore();
    restore();
  }
});

for (const gated of [false, true]) {
  test(`only static classifier questions are reused within one advisory scope (gate: ${gated})`, async () => {
    const f = fixture();
    f.release();
    const restore = gated
      ? installClassifierGate(f.registry, { cwd: f.root, isProjectTrusted: () => false }, f.root)
      : undefined;
    const scan = spyOn(await getClassifierSanitizer(), "sanitizeBatch");
    const traces: ClassifierTrace[] = [];
    const scope = { kind: "advisory" } as const;
    const run = async (packet: ClassifierRequestContext, advisoryScope = scope) => {
      const result = await f.request(f.registry, packet, { advisoryScope, onTrace: t => traces.push(t) });
      expect(result.ok).toBe(true);
      return traces.at(-1);
    };
    try {
      expect(await run(input)).toMatchObject({ staticCacheHits: 0 });
      // The protocol type, instructions, and two criteria are distinct static strings.
      expect(await run(input)).toMatchObject({ staticCacheHits: 4, stringsScanned: 1 });
      expect(scan.mock.calls.map(([values]) => values)).toEqual([
        ["Synthetic request", "bool", "Is this synthetic?", "Yes", "No"], ["Synthetic request"],
      ]);
      const changed = structuredClone(input);
      const question = changed.questions.gate;
      if (!question) throw new Error("Missing test question");
      question.instructions = "Revised description";
      expect(await run(changed)).toMatchObject({ staticCacheHits: 3, stringsScanned: 2 });
      // A prompt equal to a cached instruction must still pass through the detector.
      await run({ ...input, state: { request: "Revised description" } });
      expect(scan.mock.calls.filter(([values]) => values.includes("Revised description"))).toHaveLength(2);
      expect(await run(input, { kind: "advisory" })).toMatchObject({ staticCacheHits: 0 });
      await f.request(f.registry, input, { onTrace: t => traces.push(t) });
      expect(traces.at(-1)?.staticCacheHits).toBe(0);
      expect(JSON.stringify(traces)).not.toContain("Synthetic request");
    } finally {
      scan.mockRestore();
      restore?.();
    }
  });
}

test("redacted question values must be scanned again on every advisory", async () => {
  const f = fixture();
  f.release();
  const detector = await getClassifierSanitizer();
  const original = detector.sanitizeBatch.bind(detector);
  const scope = { kind: "advisory" } as const;
  const scan = spyOn(detector, "sanitizeBatch").mockImplementation(async values => {
    const result = await original(values);
    return result.map((safe, i) => values[i] === "Is this synthetic?" ? "[REDACTED]" : safe);
  });
  const classify = f.registry.classify;
  const sent: string[] = [];
  f.registry.classify = async (model, packet, options) => {
    sent.push(JSON.stringify(packet.questions));
    return classify(model, packet, options);
  };
  try {
    for (let i = 0; i < 2; i++) await f.request(f.registry, input, { advisoryScope: scope });
    expect(scan.mock.calls.filter(([values]) => values.includes("Is this synthetic?"))).toHaveLength(2);
    expect(sent).toHaveLength(2);
    for (const packet of sent) expect(packet).toContain("[REDACTED]");
  } finally {
    scan.mockRestore();
  }
});

test("a failed detector pass cannot publish partial static cache entries", async () => {
  const f = fixture();
  f.release();
  const advisoryScope = { kind: "advisory" } as const;
  const detector = await getClassifierSanitizer();
  const original = detector.sanitizeBatch.bind(detector);
  const scan = spyOn(detector, "sanitizeBatch").mockImplementation(async values => {
    if (values.includes("No")) throw new Error("Synthetic detector failure");
    return original(values);
  });
  try {
    expect((await f.request(f.registry, input, { advisoryScope })).ok).toBe(false);
    expect(f.calls).toHaveLength(0);
  } finally {
    scan.mockRestore();
  }
  const traces: ClassifierTrace[] = [];
  await f.request(f.registry, input, { advisoryScope, onTrace: t => traces.push(t) });
  expect(traces[0]?.staticCacheHits).toBe(0);
});
