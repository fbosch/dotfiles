import { getAgentDir } from "@earendil-works/pi-coding-agent";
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
    const run = async () => {
      // A fresh requester isolates each sample from the simulated provider cooldown.
      const request = createClassifierRequester();
      const start = performance.now();
      let fetchAt = 0;
      const result = await request(registry, input, {
        fetch: async () => {
          fetchAt = performance.now();
          return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
        },
      });
      if (result.ok || result.httpStatus !== 429 || !fetchAt) throw new Error("Missing mock transport");
      return { gateMs: Math.round(dispatch - start), providerMs: Math.round(fetchAt - dispatch) };
    };
    if (!["--cold", "--stages", "--prepared"].includes(mode)) throw new Error("Unknown startup mode");
    const stages = mode === "--stages" ? await stage() : undefined;
    const warmup = performance.now();
    if (mode === "--prepared") await prepareClassifier({ cwd: process.cwd(), isProjectTrusted: () => false });
    const preparationMs = elapsed(warmup);
    const first = await run();
    const repeat = await run();
    return { registryMs, catalogMs, stages, preparationMs, first, repeat };
  } finally {
    restore();
  }
}

if (import.meta.main) console.log(JSON.stringify(await measure()));
