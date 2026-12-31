import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { createSanitizer } from "@link-foundation/sensitive-data-sanitizer";
import { ClassifierSanitizer, type ScanTiming } from "../classifier-sanitizer";

const realWorker = () => new Worker(new URL("../classifier-sanitizer-worker.mjs", import.meta.url), { env: {} });

test("worker produces the same sanitized output as the local policy and reuses a single worker", async () => {
  const local = createSanitizer({ publicKnowledge: false, inlineAllow: false });
  let starts = 0;
  const detector = new ClassifierSanitizer(() => {
    starts++;
    return realWorker();
  });
  try {
    const values = ["Plain text æøå", "Contact: demo@example.com", "Bearer synthetic-test-only",
      "Use /home/example/private/config.json", "", "Review the authentication changes.", "demo@example.com"];
    const expected = [];
    for (const value of values) expected.push((await local.sanitize(value)).text);
    const timing: ScanTiming = { queueMs: 0, detectorMs: 0, overheadMs: 0, messages: 0 };
    expect(await detector.sanitizeBatch(values, undefined, timing)).toEqual(expected);
    expect(timing.messages).toBe(1);
    expect(timing.detectorMs).toBeGreaterThan(0);
    expect(timing.overheadMs).toBeGreaterThanOrEqual(0);
    expect(timing.batch).toBe(1);
    expect(timing.inputChars).toBe(values.join("").length);
    expect(timing.maxStringChars).toBe(Math.max(...values.map(value => value.length)));
    expect(timing.worker?.path).toEndWith("sensitive-data-sanitizer/src/index.js");
    expect(timing.worker?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(timing.worker?.patch).toBe("applied");
    expect(JSON.stringify(timing)).not.toContain("demo@example.com");
    expect(await detector.sanitizeBatch([])).toEqual([]);
    expect(await detector.sanitizeBatch(["", ""])).toEqual(["", ""]);
    expect(starts).toBe(1);
  } finally {
    detector.close();
  }
});

test("cancelled active and queued scans never resolve a different caller", async () => {
  const detector = new ClassifierSanitizer();
  try {
    const active = new AbortController();
    const queued = new AbortController();
    const a = rejects(detector.sanitizeBatch(["first", "discard"], active.signal), { name: "AbortError" });
    const b = rejects(detector.sanitizeBatch(["second", "queued"], queued.signal), { name: "AbortError" });
    const c = detector.sanitize("Contact: demo@example.com");
    active.abort();
    queued.abort();
    await Promise.all([a, b]);
    expect(await c).toEqual({ text: "Contact: [REDACTED]" });
  } finally {
    detector.close();
  }
});

test("worker exit fails closed for pending callers and a subsequent scan recovers", async () => {
  let starts = 0;
  const detector = new ClassifierSanitizer(() => {
    const worker = realWorker();
    if (++starts === 1) setImmediate(() => void worker.terminate());
    return worker;
  });
  try {
    await Promise.all([
      rejects(detector.sanitize("private fixture"), /^Error: Classifier redaction failed$/),
      rejects(detector.sanitize("queued fixture"), /^Error: Classifier redaction failed$/),
    ]);
    expect(await detector.sanitize("Contact: demo@example.com")).toEqual({ text: "Contact: [REDACTED]" });
    expect(starts).toBe(2);
  } finally {
    detector.close();
  }
});

test("incomplete worker replies reject the entire batch", async () => {
  const worker = realWorker();
  const detector = new ClassifierSanitizer(() => worker);
  try {
    const pending = rejects(detector.sanitizeBatch(["one", "two"]), /Classifier redaction failed/);
    worker.emit("message", { id: 1, texts: ["one"], detectorMs: 1 });
    await pending;
  } finally {
    detector.close();
  }
});

test("shutdown rejects pending scans", async () => {
  const detector = new ClassifierSanitizer();
  const pending = rejects(detector.sanitize("pending"), /Classifier redaction failed/);
  detector.close();
  await pending;
});

test("installed Node loads the detector and exits with an idle worker", async () => {
  const source = `
    import { createJiti } from "jiti";
    const jiti = createJiti(import.meta.url);
    const { getClassifierSanitizer } = await jiti.import("./lib/classifier-sanitizer.ts");
    const timing = { messages: 0, queueMs: 0, detectorMs: 0, overheadMs: 0 };
    const result = await getClassifierSanitizer().sanitizeBatch(["Contact: demo@example.com", "æøå"], undefined, timing);
    console.log(JSON.stringify({ result, timing }));
  `;
  const result = await promisify(execFile)("node", ["--input-type=module", "-e", source], {
    cwd: new URL("../../", import.meta.url), timeout: 15_000,
  });
  const report = JSON.parse(result.stdout);
  expect(report.result).toEqual(["Contact: [REDACTED]", "æøå"]);
  expect(report.timing.worker.runtime).toMatch(/^node /);
  expect(report.timing.worker.patch).toBe("applied");
  expect(report.timing.cpuMs).toBeGreaterThan(0);
  expect(result.stderr).toBe("");
}, 20_000);
