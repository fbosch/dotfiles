import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginClassifierTurn, installClassifierGate } from "../classifier";
import { getClassifierSanitizer } from "../classifier-sanitizer";
import { createNativeClassifierRegistry } from "./native-classifier-registry";

test("rolling turns reuse redactions only for their own live signal", async () => {
  const registry = await createNativeClassifierRegistry();
  const model = registry.findOfType("classifier", "openrouter", "typesafe/jev-1.16");
  if (!model) throw new Error("Missing classifier model");
  const directory = mkdtempSync(join(tmpdir(), "classifier-turn-"));
  const sanitizer = await getClassifierSanitizer();
  const sanitize = spyOn(sanitizer, "sanitizeBatch");
  const original = registry.classify;
  registry.classify = async (target, request) => {
    expect(request.state).toEqual({ text: "Contact: [REDACTED]" });
    return {
      api: target.api,
      provider: target.provider,
      model: target.id,
      answers: {},
      stopReason: "stop",
      timestamp: 0,
    };
  };
  const restore = installClassifierGate(
    registry,
    { cwd: directory, isProjectTrusted: () => false },
    directory,
  );
  const run = (signal: AbortSignal) =>
    registry.classify(
      model,
      {
        state: { text: "Contact: demo@example.com" },
        questions: {
          keep: { type: "bool", instructions: "Keep?", criteria: { true: "Yes", false: "No" } },
        },
      },
      { signal },
    );
  try {
    const first = new AbortController().signal;
    const second = new AbortController().signal;
    const endFirst = beginClassifierTurn(registry.classify, first);
    const endSecond = beginClassifierTurn(registry.classify, second);
    await run(first);
    const scans = sanitize.mock.calls.length;
    expect(scans).toBeGreaterThan(0);
    await run(first);
    expect(sanitize).toHaveBeenCalledTimes(scans);
    await run(second);
    expect(sanitize).toHaveBeenCalledTimes(2 * scans);
    endFirst?.();
    await run(first);
    await run(first);
    await run(second);
    expect(sanitize).toHaveBeenCalledTimes(4 * scans);
    endSecond?.();

    const cancelled = new AbortController();
    const endCancelled = beginClassifierTurn(registry.classify, cancelled.signal);
    const scan = sanitize.getMockImplementation();
    if (!scan) throw new Error("Missing sanitizer");
    sanitize.mockImplementationOnce(async (value, signal) => {
      cancelled.abort();
      endCancelled?.();
      return scan.call(sanitizer, value, signal);
    });
    await expect(run(cancelled.signal)).rejects.toThrow();
    expect(sanitize).toHaveBeenCalledTimes(4 * scans + 1);
  } finally {
    restore();
    registry.classify = original;
    sanitize.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});
