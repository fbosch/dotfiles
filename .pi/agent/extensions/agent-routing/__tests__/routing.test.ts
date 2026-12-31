import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ClassifierRequestResult } from "../../../lib/classifier";
import { customStartEvent, userStartEvent } from "../../shared/__tests__/agent-start-events";
import skillDiscovery from "../../skill-discovery";
import { parentActivity } from "../activity";
import { decide, routingConfig, routingRequest, skipReason } from "../policy";
import { registerAgentRouting } from "../register";

const settings = {
  benefitThresholds: { weak: 0.5, strong: 0.7, launch: 0.9 },
  enabled: true, mode: "suggest", timeoutMs: 2400, suggestThreshold: 0.75,
  launchThreshold: 0.95, maxAutoLaunches: 1, autoLaunchRoles: ["explore", "patterns", "lookup"],
};
const roles = ["explore", "patterns", "lookup", "review"].map(name => ({ name, description: name }));
const answer = (
  choice = "explore", confidence = 1, bounded = 1, score = 4, factor = "parallel", decomposition = 0.1,
): ClassifierRequestResult => ({
  ok: true, value: { answers: {
    role: { type: "choice", choice, probabilities: { [choice]: confidence }, confidence },
    bounded: { type: "bool", probability: bounded },
    decomposition: { type: "bool", probability: decomposition },
    delegationBenefit: { type: "score", score, confidence: 0.82 },
    factor: { type: "choice", choice: factor, confidence: 1, probabilities: { [factor]: 1 } },
  } },
});

test("routing is opt-in and automatic authority cannot be widened through settings", () => {
  expect(routingConfig({})).toBeUndefined();
  for (const patch of [{ mode: "bad" }, { autoLaunchRoles: ["general"] }, { launchThreshold: 0.3 },
    { benefitThresholds: { weak: 0.8, strong: 0.7, launch: 0.9 } },
    { maxAutoLaunches: 2 }, { timeoutMs: 0 }]) {
    expect(() => routingConfig({ classifier: { agentRouting: { ...settings, ...patch } } })).toThrow();
  }
  const config = routingConfig({ classifier: { agentRouting: settings } });
  if (!config) throw new Error("Missing fixture settings");
  for (const role of settings.autoLaunchRoles) expect(decide(config, roles, answer(role)).action).toBe("launch");
  expect(decide(config, roles, answer("review")).action).toBe("suggest");
  expect(decide(config, roles, answer("explore", 0.75)).action).toBe("suggest");
  expect(decide(config, roles, answer("explore", 1, 0.94)).action).toBe("suggest");
  expect(decide(config, roles, answer("explore", 0.74))).toMatchObject({
    action: "suggest", roleNeutral: true, strength: "strong",
  });
  expect(decide(config, roles, answer("stay")).action).toBe("stay");
  expect(decide(config, roles, answer("unknown")).action).toBe("stay");
  expect(decide(config, roles, { ok: true, value: { answers: {} } }).action).toBe("stay");
  expect(decide({ ...config, maxAutoLaunches: 0 }, roles, answer()).action).toBe("suggest");
});

test("explicit requests and sensitive input bypass routing; classifier state is bounded", () => {
  for (const prompt of ["@review check", "do not delegate", "No subagents please", "do this yourself",
    "go ahead", "/report", "API key: example", "x".repeat(2001)]) expect(skipReason(prompt)).toBeDefined();
  const activity = parentActivity("", []);
  expect(routingRequest("Find /home/example/private", roles, activity).state)
    .toEqual({ request: "Find [path]", parentContext: activity });
});

test("benefit is independent of fit and boundedness, with inclusive thresholds", () => {
  const config = routingConfig({ classifier: { agentRouting: settings } });
  if (!config) throw new Error("Missing fixture settings");
  const route = (score: number, factor = "parallel") =>
    decide(config, roles, answer("explore", 1, 1, score, factor));
  expect(route(1.99, "duplicate")).toMatchObject({ action: "stay", roleFit: 1, strength: "none" });
  expect(route(2)).toMatchObject({ action: "suggest", strength: "weak", delegationBenefit: 0.5 });
  expect(route(2.8)).toMatchObject({ action: "suggest", strength: "strong", delegationBenefit: 0.7 });
  expect(route(3.6)).toMatchObject({ action: "launch", delegationBenefit: 0.9, benefitConfidence: 0.82 });
  expect(route(4, "uncertain").action).toBe("suggest");
  expect(route(4, "untrusted text").action).toBe("stay");
  for (const score of [-1, Number.NaN, 4.1]) expect(route(score).action).toBe("stay");
});

test("activity summarizes successful direct and nested reads after compaction without exporting paths", () => {
  const entry = (message: unknown) => ({ type: "message", message });
  const result = { role: "toolResult", toolCallId: "a", toolName: "read", isError: false };
  const path = "private/notifications/handler.ts";
  const activity = parentActivity("Trace notifications", [
    entry({ ...result, toolName: "webfetch" }), { type: "compaction" },
    entry({ role: "assistant", content: [{ type: "toolCall", name: "read", id: "a", arguments: { path } }] }),
    entry(result), entry({ ...result, toolName: "grep", isError: true }),
    entry({ ...result, toolName: "codemode", nestedCalls: { calls: [
      { name: "read", arguments: { path }, status: "ok" },
      { name: "read", arguments: { path: "other.ts" }, status: "ok" },
      { name: "read", arguments: { path: "failed.ts" }, status: "error" },
      { name: "private-extension", arguments: {}, status: "ok" },
    ] } }),
  ]);
  expect(activity).toEqual({ recentTools: ["read", "read", "read"], distinctFilesRead: 2, matchingFilesRead: 1 });
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const prompt = "Locate the code that handles notifications and report file references.";
const turn = { outcome: "completed", continue: true, entries: [], toolResults: [{}],
  context: { canContinue: true, pendingMessages: [] } };

async function fixture(mode: string, options: { trusted?: boolean; timeoutMs?: number; skills?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-routing-"));
  roots.push(root);
  await mkdir(join(root, "agents"));
  await writeFile(join(root, "agents/explore.md"), "---\ndescription: Locate files\n---\nPrivate role body");
  await writeFile(join(root, "settings.json"), JSON.stringify({
    classifier: { agentRouting: { ...settings, mode, timeoutMs: options.timeoutMs ?? 2400 } },
  }));
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Handler>();
  let status = "";
  const ctx = { cwd: root, isProjectTrusted: () => options.trusted ?? true,
    sessionManager: { getBranch: () => [], buildSessionProjection: () => ({ entries: [], messages: [] }) },
    ui: { notify: (message: string) => { status = message; } } };
  const emit = async (name: string, event: unknown = {}) => {
    let output: unknown;
    for (const handler of handlers.get(name) ?? []) {
      const result = await handler(event, ctx);
      if (result === undefined) continue;
      output = result;
      if (name === "turn_end") event = { ...turn, ...result };
    }
    return output;
  };
  // Simulate the shared event bus and per-start options used by Pi's extension runner.
  const pi = {
    events: createEventBus(),
    on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    getActiveTools: () => ["subagent"],
    registerEntryRenderer() {},
    registerTool() {},
    registerCommand(name: string, spec: { handler: Handler }) {
      commands.set(name, spec.handler);
    },
  } as unknown as ExtensionAPI;
  const launches: string[] = [];
  let active = false;
  const runner = {
    hasActiveWorkers: () => active,
    async launchAutomatic(role: string, task: string, current: () => boolean) {
      if (!current()) return;
      launches.push(`${role}: ${task}`);
      return { kind: "launched" as const, workerId: "worker", assignmentId: "assignment" };
    },
  };
  const gate = Promise.withResolvers<ClassifierRequestResult>();
  const requests: string[] = [];
  registerAgentRouting(pi, () => runner, root, async (_, input) => {
    requests.push(JSON.stringify(input));
    return gate.promise;
  });
  if (options.skills) skillDiscovery(pi, {
    getConfig: () => ({ enabled: true, threshold: 0.72, timeoutMs: 2400, maxRecommendations: 3 }),
  });
  const start = async () => {
    const event = userStartEvent(prompt);
    if (options.skills) Object.assign(event.systemPromptOptions, { skills: [{
      name: "notification-test", description: "Trace notification handlers", disableModelInvocation: false,
      filePath: "/private/notification-test/SKILL.md", baseDir: "/private/notification-test",
    }] });
    await emit("before_agent_start", event);
    await tick();
  };
  return { emit, gate, launches, requests, start, setActive: () => { active = true; },
    status: async (name = "agent-routing-status") => { await commands.get(name)?.("", ctx); return JSON.parse(status); } };
}

test("one prompt request delivers skill and routing advice with independent decisions", async () => {
  const f = await fixture("suggest", { skills: true });
  const result = answer();
  if (!result.ok) throw new Error("Missing test judgment");
  result.value.answers.skill_0 = { type: "bool", probability: 0.95 };
  result.value.answers.none_relevant = { type: "bool", probability: 0.02 };
  f.gate.resolve(result);
  await f.start();
  await tick();
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toContain("none_relevant");
  expect(f.requests[0]).not.toContain("/private/");
  const output = JSON.stringify(await f.emit("turn_end", turn));
  expect(output).toContain("agent-routing");
  expect(output).toContain("skill-recommendation-advice");
  expect(await f.status("advisory-status")).toMatchObject({
    classifier: { requests: 1, combined: 1, latest: { kind: "combined", outcome: "ok" } },
    selection: { state: "completed", recommended: ["notification-test"] },
    routing: { latest: { state: "suggested" } },
  });
});

test("suggestions never block input, reach the next boundary once and never launch", async () => {
  const f = await fixture("suggest");
  await f.start();
  expect(f.requests).toHaveLength(1);
  const packet = JSON.parse(f.requests[0] ?? "{}");
  expect(Object.keys(packet.questions).sort()).toEqual(["bounded", "decomposition", "delegationBenefit", "factor", "role"]);
  expect(packet.state.parentContext).toEqual({ recentTools: [], distinctFilesRead: 0, matchingFilesRead: 0 });
  expect(f.requests[0]).not.toContain("Private role body");
  expect(await f.emit("context_with_system", { messages: [] })).toBeUndefined();
  f.gate.resolve(answer());
  await tick();
  expect(await f.emit("turn_end", turn)).toMatchObject({ entries: [
    { type: "custom_message", customType: "agent-routing", content: expect.stringContaining("explore") },
  ] });
  expect(await f.emit("turn_end", turn)).toBeUndefined();
  expect(f.launches).toHaveLength(0);
  expect(await f.status()).toMatchObject({ latest: { state: "suggested" }, delivery: { laterBoundary: 1 } });
});

test("a separable comparison gets role-neutral advice without a launch even in automatic mode", async () => {
  const f = await fixture("automatic");
  f.gate.resolve(answer("explore", 0.45, 0.77, 2.37, "isolation", 0.75));
  await f.start();
  const output = JSON.stringify(await f.emit("turn_end", turn));
  expect(output).toContain("Weak delegation recommendation");
  expect(output).toContain("splitting independent work");
  expect(output).not.toContain("explore");
  expect(f.requests).toHaveLength(1);
  expect(f.launches).toHaveLength(0);
  expect(await f.status()).toMatchObject({ latest: {
    state: "suggested", roleNeutral: true, roleFit: 0.45, decomposition: 0.75, separable: true,
  } });
});

test("decomposition cannot override abstention, insufficient benefit, or unsupported reasons", () => {
  const config = routingConfig({ classifier: { agentRouting: settings } });
  if (!config) throw new Error("Missing fixture settings");
  for (const result of [
    answer("stay", 1, 1, 4, "parallel", 1),
    answer("explore", 1, 1, 1.99, "parallel", 1),
    answer("explore", 0.45, 1, 4, "duplicate", 1),
    answer("explore", 0.45, 1, 2.37, "isolation", 0.74),
    answer("explore", 1, 1, 4, "parallel", 1.1),
  ]) expect(decide(config, roles, result).action).toBe("stay");
});

test("high benefit alone can suggest a handoff, not a split or an automatic launch", async () => {
  const f = await fixture("automatic");
  f.gate.resolve(answer("explore", 0.45, 1, 4, "expertise", 0.1));
  await f.start();
  const output = JSON.stringify(await f.emit("turn_end", turn));
  expect(output).toContain("Strong delegation recommendation");
  expect(output).not.toContain("splitting independent work");
  expect(output).not.toContain("explore");
  expect(f.launches).toHaveLength(0);
});

test("weak advice includes the score and a fixed reason without authorizing execution", async () => {
  const f = await fixture("automatic");
  f.gate.resolve(answer("explore", 0.99, 1, 2.4, "isolation"));
  await f.start();
  const output = JSON.stringify(await f.emit("turn_end", turn));
  expect(output).toContain("Weak delegation recommendation: explore (benefit 0.60, role fit 0.99)");
  expect(output).toContain("A compact report");
  expect(f.launches).toHaveLength(0);
  expect(await f.status()).toMatchObject({ latest: { strength: "weak", factor: "isolation", delegationBenefit: 0.6 } });
});

test("shadow records the candidate without injecting or running it", async () => {
  const f = await fixture("shadow");
  f.gate.resolve(answer());
  await f.start();
  expect(await f.emit("turn_end", turn)).toBeUndefined();
  expect(f.launches).toHaveLength(0);
  expect(await f.status()).toMatchObject({ latest: { state: "shadow", role: "explore", action: "launch" } });
  expect(JSON.stringify(await f.status())).not.toContain(prompt);
});

test("automatic mode waits for a continuing boundary and reports one background receipt", async () => {
  const f = await fixture("automatic");
  f.gate.resolve(answer());
  await f.start();
  expect(await f.emit("context_with_system", { messages: [] })).toBeUndefined();
  expect(f.launches).toHaveLength(0);
  const output = await f.emit("turn_end", turn);
  expect(JSON.stringify(output)).toContain("workerId");
  expect(JSON.stringify(output)).toContain("assignmentId");
  await f.emit("turn_end", turn);
  expect(f.launches).toHaveLength(1);
  expect(f.launches[0]).toContain("Read-only");
  expect(await f.status()).toMatchObject({ latest: { state: "launched" } });
});

test.each(["manual", "active", "switch", "finished", "input", "abort"])("suppresses stale or duplicate work: %s", async reason => {
  const f = await fixture("automatic");
  f.gate.resolve(answer());
  await f.start();
  if (reason === "manual") await f.emit("tool_call", { toolName: "subagent" });
  if (reason === "active") f.setActive();
  if (reason === "switch") await f.emit("session_before_switch");
  if (reason === "input") await f.emit("input");
  if (reason === "finished") await f.emit("turn_end", { ...turn, continue: false, toolResults: [] });
  if (reason === "abort") await f.emit("agent_end");
  expect(await f.emit("turn_end", turn)).toBeUndefined();
  expect(f.launches).toHaveLength(0);
});

test("custom starts and explicit delegation do not classify; untrusted projects only get suggestions", async () => {
  const f = await fixture("automatic", { trusted: false });
  await f.emit("before_agent_start", customStartEvent());
  await tick();
  await f.emit("before_agent_start", userStartEvent("@explore check the handlers"));
  await tick();
  expect(f.requests).toHaveLength(0);
  f.gate.resolve(answer());
  await f.start();
  expect(await f.emit("context_with_system", { messages: [] })).toMatchObject({ messages: [{ customType: "agent-routing" }] });
  await f.emit("turn_end", turn);
  expect(f.launches).toHaveLength(0);
});

test("late classifier success after timeout cannot dispatch a worker", async () => {
  const f = await fixture("automatic", { timeoutMs: 5 });
  await f.start();
  await Bun.sleep(20);
  f.gate.resolve(answer());
  await tick();
  expect(await f.emit("turn_end", turn)).toBeUndefined();
  expect(await f.status()).toMatchObject({ latest: { reason: "timeout" } });
  expect(f.launches).toHaveLength(0);
});
