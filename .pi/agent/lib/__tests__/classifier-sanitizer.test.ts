import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { createSanitizer } from "@link-foundation/sensitive-data-sanitizer";
import { ClassifierSanitizer } from "../classifier-sanitizer";

const realWorker = () => new Worker(new URL("../classifier-sanitizer-worker.mjs", import.meta.url), { env: {} });

test("worker produces the same sanitized output as the local policy and reuses a single worker", async () => {
  const local = createSanitizer({ publicKnowledge: false, inlineAllow: false });
  let starts = 0;
  const detector = new ClassifierSanitizer(() => {
    starts++;
    return realWorker();
  });
  try {
    for (const value of ["Plain text æøå", "Contact: demo@example.com", "Bearer synthetic-test-only",
      "Use /home/example/private/config.json", "", "Review the authentication changes."]) {
      const expected = await local.sanitize(value);
      expect(await detector.sanitize(value)).toEqual({ text: expected.text });
    }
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
    const a = rejects(detector.sanitize("first", active.signal), { name: "AbortError" });
    const b = rejects(detector.sanitize("second", queued.signal), { name: "AbortError" });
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
    const result = await getClassifierSanitizer().sanitize("Contact: demo@example.com");
    console.log(result.text);
  `;
  const result = await promisify(execFile)("node", ["--input-type=module", "-e", source], {
    cwd: new URL("../../", import.meta.url), timeout: 15_000,
  });
  expect(result.stdout.trim()).toBe("Contact: [REDACTED]");
  expect(result.stderr).toBe("");
}, 20_000);
