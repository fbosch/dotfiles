import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parentPort, threadId } from "node:worker_threads";
import { createSanitizer } from "@link-foundation/sensitive-data-sanitizer";

// Public-address exemptions and inline suppression must not bypass redaction.
const detector = createSanitizer({ publicKnowledge: false, inlineAllow: false });
// Report the worker's own resolution at load time, not a later lookup from Pi.
// Only agent-relative paths are exposed; diagnostics must never prevent scans.
function identity() {
  const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`;
  const base = { runtime, threadId, patch: "unknown" };
  try {
    const entry = new URL(import.meta.resolve("@link-foundation/sensitive-data-sanitizer"));
    const root = fileURLToPath(new URL("../", import.meta.url));
    const path = relative(realpathSync(root), realpathSync(entry));
    const { version } = JSON.parse(readFileSync(new URL("../package.json", entry), "utf8"));
    const sha256 = createHash("sha256").update(readFileSync(new URL("personal-evidence.js", entry))).digest("hex");
    const info = { ...base, version, sha256, path: path.startsWith("..") ? "<outside agent>" : path };
    const manifest = readFileSync(new URL("../patches/agent/targets.tsv", import.meta.url), "utf8");
    const row = manifest.split(/\r?\n/).find(line =>
      line.startsWith("package\t@link-foundation/sensitive-data-sanitizer\t") &&
      line.split("\t")[3] === "src/personal-evidence.js");
    const [, , , , before, after] = row?.split("\t") ?? [];
    return { ...info, patch: sha256 === after ? "applied" : sha256 === before ? "original" : "unknown" };
  } catch {
    return base;
  }
}

function threadCpu() {
  try {
    const usage = process.threadCpuUsage?.();
    return usage ? (usage.user + usage.system) / 1000 : null;
  } catch {
    return null;
  }
}

const worker = identity();
let batches = 0;
parentPort.on("message", async ({ id, values, cancelled, measure }) => {
  try {
    const batch = ++batches;
    const cpuStart = measure ? threadCpu() : null;
    const start = performance.now();
    const texts = [];
    for (const value of values) {
      if (Atomics.load(cancelled, 0)) break;
      // Preserve field boundaries: a token in one value must not affect another.
      const { text } = await detector.sanitize(value);
      texts.push(text);
    }
    const detectorMs = performance.now() - start;
    const cpuEnd = measure ? threadCpu() : null;
    const cpuMs = cpuStart === null || cpuEnd === null ? null : Math.max(0, cpuEnd - cpuStart);
    parentPort.postMessage({ id, texts, detectorMs, ...(measure ? { worker, batch, cpuMs } : {}) });
  } catch {
    // Detector errors may quote input. Never relay them to the host.
    parentPort.postMessage({ id, failed: true });
  }
});
