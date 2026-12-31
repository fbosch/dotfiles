import { ok } from "node:assert/strict";
import { createJiti } from "jiti";

const { getClassifierSanitizer } = await createJiti(import.meta.url).import("../lib/classifier-sanitizer.ts");
const detector = getClassifierSanitizer();
let body = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) body += chunk;
const { cached, uncached } = JSON.parse(body);
const samples = [];

async function run(kind, values) {
  const timing = { queueMs: 0, detectorMs: 0, overheadMs: 0, messages: 0 };
  const start = performance.now();
  const output = await detector.sanitizeBatch(values, undefined, timing);
  const elapsedMs = performance.now() - start;
  ok(output.length === values.length && timing.messages === 1);
  const { worker, ...measurements } = timing;
  samples.push({ kind, strings: values.length, elapsedMs, ...measurements });
  return { worker, output };
}

try {
  const cold = await run("cold", uncached);
  const warm = await run("cached", cached);
  for (let i = 0; i < 6; i++) {
    for (const [kind, values, expected] of [["cached", cached, warm], ["uncached", uncached, cold]]) {
      const result = await run(kind, values);
      ok(result.worker?.threadId === cold.worker?.threadId, "Unexpected worker restart");
      ok(result.output.every((value, index) => value === expected.output[index]), "Redaction changed");
    }
  }
  console.log(JSON.stringify({ worker: cold.worker, samples }));
} finally {
  detector.close();
}
