import { getAgentDir, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { decide, routingConfig, routingRequest } from "../extensions/agent-routing/policy";
import { loadAgentMentions } from "../extensions/mentions/agent-mentions";
import { combinedInput } from "../extensions/shared/advisory-batch";
import { createSkillSelectionRequest, parseSkillSelectionResponse } from "../extensions/skill-discovery/selection";
import { installClassifierGate, normalizeClassifierAnswers } from "../lib/classifier";
import { globalExtensionConfigPath, readJsonConfig } from "../lib/extension-config";
import { cases, distribution } from "./advisory-pairs";
import { SKILL_SELECTION_BENCHMARK_CATALOG } from "./skill-selection-fixtures";

const reference = "typesafe/jev-1.16";
const candidates = ["typesafe/jev-1.14", "openai/gpt-6-luna-decisions", "microsoft/microsoft-decision-1"];
const skills = SKILL_SELECTION_BENCHMARK_CATALOG.map(({ name, description }) => ({
  name, description: description.length > 400 ? `${description.slice(0, 399).trimEnd()}…` : description,
}));
type Decision = { suggest: boolean; skills: string; role: string; benefit: number; ms: number };

export function agreement(pairs: [Decision, Decision][]) {
  const match = (same: (a: Decision, b: Decision) => boolean) =>
    pairs.filter(([a, b]) => same(a, b)).length;
  return {
    pairs: pairs.length,
    both: match((a, b) => a.suggest === b.suggest && a.skills === b.skills),
    routing: match((a, b) => a.suggest === b.suggest),
    skills: match((a, b) => a.skills === b.skills),
    specialist: match((a, b) => a.role === b.role),
    meanBenefitDelta: pairs.length
      ? pairs.reduce((sum, [a, b]) => sum + Math.abs(a.benefit - b.benefit), 0) / pairs.length : null,
    latencyMs: distribution(pairs.map(([, b]) => b.ms)),
  };
}

async function main() {
  const count = Number(process.argv[3] ?? cases.length);
  if (process.argv[2] !== "--classifier" || !Number.isSafeInteger(count) || count < 1 || count > cases.length)
    throw new Error("Usage: bun benchmarks/classifier-agreement.ts --classifier [count]");
  const config = routingConfig(readJsonConfig(globalExtensionConfigPath("settings")));
  if (!config?.enabled || config.mode !== "suggest") throw new Error("Requires suggest mode");
  const roles = loadAgentMentions(process.cwd(), getAgentDir(), false);
  const registry = new ModelRegistry(await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false }));
  const restore = installClassifierGate(registry, { cwd: process.cwd(), isProjectTrusted: () => false });
  const ids = [reference, ...candidates];
  const rows = new Map<string, Decision[]>(ids.map(id => [id, []]));
  try {
    for (const { name, request } of cases.slice(0, count)) {
      const routing = routingRequest(request, roles, { recentTools: [], distinctFilesRead: 0, matchingFilesRead: 0 });
      const selection = createSkillSelectionRequest(request, skills);
      const input = selection && combinedInput(routing, selection);
      if (!input || !selection) throw new Error("Invalid benchmark packet");
      const results = await Promise.allSettled(ids.map(async id => {
        const model = registry.findOfType("classifier", "openrouter", id);
        if (!model) throw new Error("missing model");
        const start = performance.now();
        const result = await registry.classify(model, input, { signal: AbortSignal.timeout(10000), maxRetries: 0 });
        const ms = Math.round(performance.now() - start);
        if (result.stopReason !== "stop") throw new Error(result.stopReason);
        const answers = normalizeClassifierAnswers(result, input);
        const route = decide(config, roles, { ok: true, value: { answers } });
        const selected = parseSkillSelectionResponse(Object.fromEntries(
          Object.entries(answers).filter(([key]) => Object.hasOwn(selection.questions, key)),
        ), skills);
        if (!selected || !("delegationBenefit" in route)) throw new Error("invalid decision");
        return {
          suggest: route.action !== "stay", role: route.role, benefit: route.delegationBenefit, ms,
          skills: selected.recommendations.map(skill => skill.name).sort().join(","),
        };
      }));
      // Compare only complete paired rows. Never count transport errors as agreement.
      const failed = ids.filter((_, i) => results[i]?.status !== "fulfilled");
      if (failed.length) {
        console.error(JSON.stringify({ name, failed }));
        if (name === cases[0]?.name) throw new Error("First packet failed");
        continue;
      }
      results.forEach((result, i) => {
        const id = ids[i];
        if (id && result.status === "fulfilled") rows.get(id)?.push(result.value);
      });
    }
    const baseline = rows.get(reference) ?? [];
    console.log(JSON.stringify({ reference, requested: count, complete: baseline.length,
      suggested: baseline.filter(d => d.suggest).length, latencyMs: distribution(baseline.map(d => d.ms)),
      comparison: candidates.map(id => {
        const other = rows.get(id) ?? [];
        return { id, ...agreement(baseline.map((a, i) => {
          const b = other[i];
          if (!b) throw new Error("Unpaired result");
          return [a, b];
        })) };
      }),
    }));
  } finally {
    restore();
  }
}

if (import.meta.main) await main();
