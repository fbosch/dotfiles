import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeClassifierRegistry } from "../lib/__tests__/native-classifier-registry";
import { createClassifierRequester, installClassifierGate, type ClassifierFetch } from "../lib/classifier";
import { routingRequest } from "../extensions/agent-routing/policy";

const input = routingRequest("Inspect a set of independent notification handlers.", [
  { name: "explore", description: "Trace related source files and symbols." },
], { recentTools: [], distinctFilesRead: 0, matchingFilesRead: 0 });
const response = () => Response.json({
  answers: {
    role: { type: "choice", choice: "explore", probabilities: { explore: 1, stay: 0 }, confidence: 1 },
    factor: { type: "choice", choice: "parallel", confidence: 1,
      probabilities: { parallel: 1, isolation: 0, expertise: 0, duplicate: 0, coupled: 0, overhead: 0, uncertain: 0 } },
    delegationBenefit: { type: "score", score: 3, confidence: 1 },
    decomposition: { type: "noul", noul: 1 }, bounded: { type: "noul", noul: 1 },
  },
});

async function main() {
  const directory = await mkdtemp(join(tmpdir(), "classifier-schedule-"));
  const registry = await createNativeClassifierRegistry();
  const restore = installClassifierGate(registry, { cwd: directory, isProjectTrusted: () => false }, directory);
  const preference = ["typesafe/jev-1.16", "typesafe/jev-1.14", "openai/gpt-6-luna-decisions", "microsoft/microsoft-decision-1"];
  async function run(name: string, actions: string[], callers = 1, request = createClassifierRequester(Date.now, directory)) {
    const start = performance.now();
    const attempts: Array<{ model: string; at: number }> = [];
    const fetch: ClassifierFetch = async (_, init) => {
      const index = attempts.length;
      const model = String(JSON.parse(String(init?.body)).model);
      attempts.push({ model, at: Math.round(performance.now() - start) });
      switch (actions[index]) {
        case "hang": return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        });
        case "503": return new Response(null, { status: 503 });
        case "429": return new Response(null, { status: 429, headers: { "Retry-After": "30" } });
        default:
          await Bun.sleep(75);
          return response();
      }
    };
    const results = await Promise.all(Array.from({ length: callers }, () => request(registry, input, { fetch })));
    const ms = Math.round(performance.now() - start);
    const outcomes = results.map(result => result.ok ? "ok" : result.reason);
    console.log(JSON.stringify({ name, callers, ms, attempts, outcomes }));
    assert.deepEqual(attempts.map(a => a.model), preference.slice(0, actions.length));
    const expected = name === "all slow" ? "timeout" : name.includes("cooldown") ? "http-status" : "ok";
    assert.ok(outcomes.every(outcome => outcome === expected));
  }
  try {
    await run("cold", ["ok"]);
    await run("normal", ["ok"]);
    await run("identical", ["ok"], 8);
    await run("fast errors", ["503", "503", "503", "ok"]);
    await run("secondary hangs", ["503", "hang", "ok"]);
    await run("first three hang", ["hang", "hang", "hang", "ok"]);
    await run("all slow", ["hang", "hang", "hang", "hang"]);
    const request = createClassifierRequester(Date.now, directory);
    await run("activate cooldown", ["429"], 1, request);
    await run("during cooldown", [], 1, request);
  } finally {
    restore();
    await rm(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
