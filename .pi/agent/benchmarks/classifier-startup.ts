import { equal } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ClassifierTrace } from "../lib/classifier-timing";
import { routingRequest } from "../extensions/agent-routing/policy";
import { loadAgentMentions } from "../extensions/mentions/agent-mentions";
import { combinedInput } from "../extensions/shared/advisory-batch";
import { createSkillSelectionRequest } from "../extensions/skill-discovery/selection";
import { createNativeClassifierRegistry } from "../lib/__tests__/native-classifier-registry";
import { createClassifierRequester, installClassifierGate, prepareClassifier } from "../lib/classifier";
import { getClassifierSanitizer } from "../lib/classifier-sanitizer";
import { SKILL_SELECTION_BENCHMARK_CATALOG } from "./skill-selection-fixtures";

const prompt = "Review this webhook handler for ways hostile input could leak credentials.";
const elapsed = (start: number) => Math.round((performance.now() - start) * 10) / 10;

async function measure() {
  const started = performance.now();
  const registry = await createNativeClassifierRegistry();
  const registryMs = elapsed(started);
  const classify = registry.classify.bind(registry);
  let dispatch = 0;
  registry.classify = (...args) => {
    dispatch = performance.now();
    return classify(...args);
  };
  const restore = installClassifierGate(registry, { cwd: process.cwd(), isProjectTrusted: () => false });
  const mode = process.argv[2] ?? "--cold";
  try {
    const prepare = performance.now();
    const roles = loadAgentMentions(process.cwd(), getAgentDir(), false);
    const routing = routingRequest(prompt, roles, { recentTools: [], distinctFilesRead: 0, matchingFilesRead: 0 });
    const selection = createSkillSelectionRequest(prompt, SKILL_SELECTION_BENCHMARK_CATALOG);
    const input = selection && combinedInput(routing, selection);
    if (!input) throw new Error("Missing advisory packet");
    const catalogMs = elapsed(prepare);
    const stage = async () => {
      const init = performance.now();
      const detector = await getClassifierSanitizer();
      const initMs = elapsed(init);
      const scan = performance.now();
      await detector.sanitize(prompt);
      const firstScanMs = elapsed(scan);
      const repeat = performance.now();
      await detector.sanitize(prompt);
      return { initMs, firstScanMs, secondScanMs: elapsed(repeat) };
    };
    const advisoryScope = { kind: "advisory" } as const;
    const run = async (cached = false, sample = 0) => {
      // A fresh requester isolates each sample from the simulated provider cooldown.
      const request = createClassifierRequester();
      const start = performance.now();
      let fetchAt = 0;
      const traces: ClassifierTrace[] = [];
      let packet: string | undefined;
      const result = await request(registry, {
        ...input, state: { ...input.state, request: `${prompt} Sample ${sample}.` },
      }, {
        ...(cached ? { advisoryScope } : {}),
        onTrace: trace => traces.push(trace),
        fetch: async (_, init) => {
          packet = String(init?.body);
          fetchAt = performance.now();
          return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
        },
      });
      if (result.ok || result.httpStatus !== 429 || !fetchAt) throw new Error("Missing mock transport");
      const trace = traces[0];
      if (!trace || !packet) throw new Error("Missing trace or transport payload");
      const { sanitizeMs, stringsScanned, staticCacheHits, eventLoopDelayMs } = trace;
      return { packet, result: { gateMs: Math.round(dispatch - start), providerMs: Math.round(fetchAt - dispatch),
        sanitizeMs, stringsScanned, staticCacheHits, eventLoopDelayMs, ...trace.sanitizerWorker } };
    };
    if (mode === "--detectors" || mode === "--regex" || mode === "--worker") {
      const detector = getClassifierSanitizer();
      const batch = detector.sanitizeBatch.bind(detector);
      const samples: string[][] = [];
      try {
        detector.sanitizeBatch = (values, signal, timing) => {
          samples.push([...values]);
          return batch(values, signal, timing);
        };
        await run(true);
        await run(true, 1);
      } finally {
        detector.sanitizeBatch = batch;
      }
      equal(samples.length, 2);
      const input = JSON.stringify({ uncached: samples[0], cached: samples[1] });
      const results = [];
      for (const runtime of ["node", process.execPath]) {
        const file = fileURLToPath(new URL(`./classifier-${mode.slice(2)}.mjs`, import.meta.url));
        const output = execFileSync(runtime, [file], { input, encoding: "utf8", timeout: 60000 });
        results.push(JSON.parse(output));
      }
      return { results };
    }
    if (mode === "--batch") {
      const first = await run(true);
      const detector = getClassifierSanitizer();
      const batch = detector.sanitizeBatch.bind(detector);
      const pairs = [];
      // Replay one message per string against the same worker and detector.
      const serial: typeof batch = async (values, signal, timing) => {
        const results: string[] = [];
        for (const value of values) results.push(...await batch([value], signal, timing));
        return results;
      };
      try {
        for (const cached of [true, false]) {
          for (let i = 1; i <= 10; i++) {
            detector.sanitizeBatch = i % 2 ? serial : batch;
            const a = await run(cached, i);
            detector.sanitizeBatch = i % 2 ? batch : serial;
            const b = await run(cached, i);
            equal(a.packet, b.packet, "Sanitized classifier payload changed");
            pairs.push({ cached, serial: i % 2 ? a.result : b.result, batch: i % 2 ? b.result : a.result });
          }
        }
      } finally {
        detector.sanitizeBatch = batch;
      }
      return { first: first.result, pairs };
    }
    if (mode === "--cache") {
      const first = await run(true);
      const pairs = [];
      for (let i = 1; i <= 10; i++) {
        const a = await run(i % 2 === 0, i);
        const b = await run(i % 2 !== 0, i);
        equal(a.packet, b.packet, "Sanitized classifier payload changed");
        pairs.push(i % 2 ? { uncached: a.result, cached: b.result } : { uncached: b.result, cached: a.result });
      }
      return { first: first.result, pairs };
    }
    if (!["--cold", "--stages", "--prepared"].includes(mode)) throw new Error("Unknown startup mode");
    const stages = mode === "--stages" ? await stage() : undefined;
    const warmup = performance.now();
    if (mode === "--prepared") await prepareClassifier({ cwd: process.cwd(), isProjectTrusted: () => false });
    const preparationMs = elapsed(warmup);
    const first = await run();
    const repeat = await run();
    return { registryMs, catalogMs, stages, preparationMs, first: first.result, repeat: repeat.result };
  } finally {
    restore();
  }
}

if (import.meta.main) console.log(JSON.stringify(await measure()));
