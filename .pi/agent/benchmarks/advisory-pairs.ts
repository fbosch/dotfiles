import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, createEventBus, DefaultResourceLoader, getAgentDir, ModelRuntime,
  SessionManager, SettingsManager, type ExtensionAPI, type Skill,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isMatching, P } from "ts-pattern";
import { registerAgentRouting } from "../extensions/agent-routing/register";
import { routingConfig, skipReason } from "../extensions/agent-routing/policy";
import classifierPolicy from "../extensions/classifier-policy";
import skillDiscovery from "../extensions/skill-discovery";
import { globalExtensionConfigPath, readJsonConfig } from "../lib/extension-config";
import { SKILL_SELECTION_BENCHMARK_CASES, SKILL_SELECTION_BENCHMARK_CATALOG } from "./skill-selection-fixtures";

type Case = { name: string; request: string; relevant: readonly string[]; delegate?: boolean };

// Labels describe whether a distinct investigation would help, not whether the
// parent actually launches a worker. Ambiguous tasks only count for skill quality.
const direct = new Set([
  "no-match-factual-question", "direct-prose-edit", "second-no-match", "interface-copy-boundary",
  "incidental-security-mention", "ui-accessibility-only", "docs-not-ui", "hypr-generic-boundary",
  "security-policy-writing", "reducer-not-xstate",
]);
const independent: [string, string, string[]][] = [
  ["quota", "Investigate quota caching and notification delivery independently across the repository. Trace each flow with line references and compare expiry behavior.", []],
  ["review", "Independently review session isolation and authentication checks in separate services. Return evidence for each while I check deployment settings.", ["security-and-hardening"]],
  ["copy", "Review dialog accessibility labels across two independent apps and compare them with the README. Return separate findings for UI copy and documentation prose.", ["ui-writing", "writing-clearly"]],
  ["toolchains", "Investigate Bun bundling failures in one package and GJS module imports in a separate GNOME Shell extension. Trace each with independent evidence.", ["bun", "gjs"]],
  ["handoff", "Compare three unrelated implementations of notification delivery across the repository. Return a compact inventory of entry points and tests for each.", []],
  ["xstate", "Independently trace cancellation in two unrelated XState actors, compare their lifecycle tests and report the missing transition coverage.", ["xstate"]],
  ["hypr", "Map Hyprland Lua monitor rules and separately review the GNOME Shell GJS widget startup code. Report file references and assumptions for each.", ["hypr-config", "gjs"]],
  ["evidence", "Research public HTTP caching requirements in authoritative sources while I inspect the proxy. Return a short source-backed checklist of invalidation rules.", []],
  ["types", "Review generic conditional type inference and independently inspect the Bun test setup in another package. Return separate findings.", ["typescript-advanced-types", "bun"]],
  ["browser", "Run independent browser automation checks of the checkout and account settings flows, capturing a screenshot and console evidence for each.", ["agent-browser"]],
  ["security", "Review webhook signature validation and file upload handling in separate modules. Check each against its own tests and report independent trust boundary findings.", ["security-and-hardening"]],
  ["docs", "Inventory outdated installation instructions across the documentation and independently review README prose for clarity. Give evidence by file.", ["writing-clearly"]],
  ["layout", "Investigate Hyprland Lua input bindings and workspace layout rules separately in this dotfiles repo, then compare their initialization dependencies.", ["hypr-config"]],
  ["breadth", "Locate all implementations of process cancellation in the CLI, desktop client, and server. Trace each independently and return only relevant symbols and paths.", []],
  ["storage", "Compare independent storage adapters in three packages. Trace how each handles failed writes and identify missing tests with source locations.", []],
  ["release", "Independently verify two public SDK release histories and compare their documented compatibility guarantees. Cite the original sources.", []],
  ["isolation", "Search a large repository for examples of queue backpressure while I investigate the scheduler. Return the three closest matches with file references.", []],
];
export const cases: Case[] = [
  ...SKILL_SELECTION_BENCHMARK_CASES.filter(c => !c.denied && !c.explicitSkillInvocation && !skipReason(c.request))
    .map(c => ({ ...c, ...(direct.has(c.name) ? { delegate: false } : {}) })),
  ...independent.map(([name, request, relevant]) => ({ name, request, relevant, delegate: true })),
];

type Arm = "separate" | "combined";
type Attempt = { kind: string; http?: number; startedMs: number; endedMs?: number; model: string; tokens?: number; cost?: number; outcome?: string };

async function trial(example: Case, arm: Arm) {
  const agentDir = getAgentDir();
  const cwd = process.cwd();
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" });
  const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
  const attempts: Attempt[] = [];
  const classify = runtime.classify.bind(runtime);
  runtime.classify = async (model, input, options) => {
    const kind = input.questions.role ? input.questions.none_relevant ? "combined" : "routing" : "skills";
    const attempt: Attempt = { kind, model: model.id, startedMs: Math.round(performance.now() - started) };
    attempts.push(attempt);
    const transport = options?.fetch ?? globalThis.fetch;
    const fetch = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
      const response = await transport(url, init);
      attempt.http = response.status;
      return response;
    }, { preconnect: globalThis.fetch.preconnect });
    const result = await classify(model, input, { ...options, fetch });
    attempt.endedMs = Math.round(performance.now() - started);
    Object.assign(attempt, { outcome: result.stopReason, tokens: result.usage?.totalTokens, cost: result.usage?.cost.total });
    return result;
  };
  let started = 0;
  let turns = 0;
  let skillsAt: number | undefined;
  let routingAt: number | undefined;
  let done = false;
  const snapshot: Record<string, unknown> = {};
  const errors: string[] = [];
  const extension = (pi: ExtensionAPI) => {
    pi.registerProvider("advisory-fixture", {
      api: "openai-completions", baseUrl: "https://fixture.invalid", apiKey: "fixture-only",
      models: [{ id: "parent", name: "Synthetic parent", input: ["text"], reasoning: false,
        contextWindow: 200000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple(model) {
        const stream = createAssistantMessageEventStream();
        const stop = done || ++turns > 11;
        const message: AssistantMessage = {
          role: "assistant", provider: model.provider, model: model.id, api: model.api,
          content: stop ? [{ type: "text", text: "done" }] :
            [{ type: "toolCall", id: `probe-${turns}`, name: "probe", arguments: {} }],
          usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          timestamp: Date.now(), stopReason: stop ? "stop" : "toolUse",
        };
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: stop ? "stop" : "toolUse", message });
        return stream;
      },
    });
    for (const name of ["probe", "subagent"]) pi.registerTool({
      name, label: name, description: "Benchmark fixture", parameters: Type.Object({}),
      async execute() {
        if (name !== "probe") throw new Error("Worker launch prohibited");
        await Bun.sleep(250);
        return { content: [{ type: "text", text: "ok" }], details: undefined };
      },
    });
    classifierPolicy(pi);
    pi.on("before_agent_start", () => { started = performance.now(); });
    // Isolate only the routing bus in the control arm so the two real hooks
    // fire concurrently without sharing a classifier request.
    const routingBus = arm === "combined" ? pi.events : createEventBus();
    const runner = { hasActiveWorkers: () => false, launchAutomatic: async () => { throw new Error("Unexpected launch"); } };
    registerAgentRouting({ ...pi, events: routingBus }, () => runner);
    skillDiscovery(pi, {
      getConfig: () => ({ enabled: true, threshold: 0.72, timeoutMs: 2400, maxRecommendations: 3 }),
    });
    pi.on("context_with_system", event => {
      const elapsed = Math.round(performance.now() - started);
      for (const message of event.messages) {
        if (message.role !== "custom") continue;
        if (message.customType === "skill-recommendation-advice") skillsAt ??= elapsed;
        if (message.customType === "agent-routing") routingAt ??= elapsed;
      }
      pi.events.emit("dotfiles:skill-selection-status", snapshot);
      pi.events.emit("dotfiles:classifier-timing", snapshot);
      routingBus.emit("dotfiles:routing-status", snapshot);
      done = isMatching({
        selection: { state: P.union("completed", "failed", "skipped", "cancelled") },
        routing: { latest: { state: P.union("stay", "suggested", "skipped", "cancelled") } },
      }, snapshot);
    });
  };
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
    noThemes: true, noContextFiles: true, extensionFactories: [extension],
    skillsOverride: () => ({ diagnostics: [], skills: SKILL_SELECTION_BENCHMARK_CATALOG.map(s => ({
      ...s, baseDir: "/fixture", filePath: `/fixture/${s.name}/SKILL.md`,
      disableModelInvocation: false, sourceInfo: {} as Skill["sourceInfo"],
    })) }),
  });
  await loader.reload();
  if (loader.getExtensions().errors.length) throw new Error("Fixture load failed");
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, modelRuntime: runtime,
    sessionManager: SessionManager.inMemory(cwd), resourceLoader: loader, tools: ["probe", "subagent", "skill_search"] });
  try {
    await session.bindExtensions({ onError: e => errors.push(e.event) });
    const model = runtime.getModel("advisory-fixture", "parent");
    if (!model) throw new Error("Missing synthetic parent");
    await session.setModel(model);
    if (session.model?.provider !== "advisory-fixture") throw new Error("Unexpected parent");
    await session.prompt(example.request);
    if (errors.length || !turns) throw new Error(`Fixture failed: ${errors.join(",")}`);
    if (!isMatching({
      selection: { state: P.string, reason: P.optional(P.string), recommended: P.optional(P.array(P.string)),
        elapsedMs: P.optional(P.number), candidateCount: P.optional(P.number) },
      routing: { latest: { state: P.string, role: P.optional(P.string), reason: P.optional(P.string),
        elapsedMs: P.optional(P.number), delegationBenefit: P.optional(P.number) } },
    }, snapshot)) throw new Error("Missing lifecycle status");
    const { selection, routing: { latest } } = snapshot;
    return { name: example.name, arm, attempts, skillsAt, routingAt, turns, classifier: snapshot.classifier,
      expected: example.relevant, delegate: example.delegate,
      skills: selection.recommended ?? [], skillState: selection.state, skillReason: selection.reason,
      skillMs: selection.elapsedMs, candidates: selection.candidateCount,
      routingState: latest.state, routingReason: latest.reason, role: latest.role,
      benefit: latest.delegationBenefit, routingMs: latest.elapsedMs };
  } finally {
    await session.abort();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
}

type Trial = Awaited<ReturnType<typeof trial>>;

export function distribution(samples: number[]) {
  const values = [...samples].sort((a, b) => a - b);
  const n = values.length;
  if (!n) return { count: 0, median: null, p95: null };
  return {
    count: n,
    median: ((values.at(Math.floor((n - 1) / 2)) ?? 0) + (values.at(Math.floor(n / 2)) ?? 0)) / 2,
    p95: values.at(Math.ceil(n * 0.95) - 1),
  };
}

function summarize(rows: Trial[]) {
  const attempts = rows.flatMap(row => row.attempts);
  const sum = (values: (number | undefined)[]) =>
    values.every(v => v !== undefined) ? values.reduce((total, x) => total + x, 0) : null;
  const matches = rows.flatMap(row => row.skills.filter(name => row.expected.includes(name))).length;
  const expected = rows.flatMap(row => row.expected).length;
  const predicted = rows.flatMap(row => row.skills).length;
  const positives = rows.filter(row => row.delegate === true);
  const negatives = rows.filter(row => row.delegate === false);
  const suggested = (row: Trial) => row.routingState === "suggested";
  const requests = rows.reduce((total, row) => total + new Set(row.attempts.map(a => a.kind)).size, 0);
  return {
    prompts: rows.length, requests, attempts: attempts.length, fallbackAttempts: attempts.length - requests,
    timeoutPrompts: rows.filter(row => row.skillReason === "timeout" || row.routingReason === "timeout").length,
    abortedAttempts: attempts.filter(a => a.outcome === "aborted").length,
    tokens: sum(attempts.map(a => a.tokens)), cost: sum(attempts.map(a => a.cost)),
    // Both arms start the clock at before_agent_start, not at each individual fetch.
    classifierMs: distribution(rows.flatMap(row => {
      const ends = row.attempts.map(a => a.endedMs);
      return ends.length && ends.every(t => t !== undefined) ? [Math.max(...ends)] : [];
    })),
    firstAdviceMs: distribution(rows.flatMap(row => {
      const times = [row.skillsAt, row.routingAt].filter(t => t !== undefined);
      return times.length ? [Math.min(...times)] : [];
    })),
    skills: {
      delivered: rows.filter(row => row.skillsAt !== undefined).length,
      recommendations: rows.filter(row => row.skills.length).length,
      matches, predicted, expected, precision: predicted ? matches / predicted : null,
      recall: expected ? matches / expected : null,
    },
    routing: {
      delivered: rows.filter(row => row.routingAt !== undefined).length,
      recommendations: rows.filter(suggested).length,
      positives: positives.length, truePositives: positives.filter(suggested).length,
      negatives: negatives.length, falsePositives: negatives.filter(suggested).length,
    },
  };
}

if (import.meta.main) {
  const config = routingConfig(readJsonConfig(globalExtensionConfigPath("settings")));
  if (config?.mode !== "suggest" || !config.enabled) throw new Error("Requires suggest mode");
  if (process.argv[2] === "--trace") {
    const example = {
      name: "retention-audit", relevant: [],
      request: "Audit the context-masking and session-history extensions for inconsistent retention policies, missing cleanup paths, and potential privacy risks. Do not modify files",
    };
    for (let i = 0; i < 3; i++) console.log(JSON.stringify(await trial(example, "combined")));
    process.exit(0);
  }
  const offset = Number(process.argv[3] ?? 0);
  const count = Number(process.argv[4] ?? cases.length);
  if (process.argv[2] !== "--classifier" || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(count) || count < 1 || offset + count > cases.length)
    throw new Error(`Usage: bun benchmarks/advisory-pairs.ts --classifier OFFSET COUNT (max ${cases.length})`);
  // Pay the lazy sanitizer and provider startup cost outside both measured arms.
  if (count === cases.length) {
    const warmup = await trial({ name: "warmup", request: "Explain the purpose of an index.", relevant: [] }, "combined");
    if (warmup.attempts.some(a => a.http === 429)) throw new Error("Classifier rate limited");
  }
  const results: Record<Arm, Trial[]> = { combined: [], separate: [] };
  let consecutiveFailures = 0;
  for (const [i, example] of cases.slice(offset, offset + count).entries()) {
    const order: Arm[] = (offset + i) % 2 ? ["combined", "separate"] : ["separate", "combined"];
    for (const arm of order) {
      const row = await trial(example, arm);
      results[arm].push(row);
      console.log(JSON.stringify(row));
      consecutiveFailures = row.attempts.some(a => a.outcome === "stop") ? 0 : consecutiveFailures + 1;
      if (!row.attempts.length || consecutiveFailures >= 3 || row.attempts.some(a => a.http === 429)) process.exit(1);
    }
  }
  console.log(JSON.stringify({ separate: summarize(results.separate), combined: summarize(results.combined) }));
}
