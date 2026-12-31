import { existsSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createClassifierRequester } from "../../lib/classifier";
import { cachedJsonConfigReader } from "../../lib/extension-config";
import { loadAgentMentions } from "../mentions/agent-mentions";
import { advisoryRequester } from "../shared/advisory-batch";
import { registerBackgroundAdvisory, withinAdvisoryBudget } from "../shared/prompt-advisory";
import type { ParentRuntime } from "../subagents/parent-runtime";
import { parentActivity } from "./activity";
import { assignment, decide, routingConfig, routingRequest, skipReason } from "./policy";

type Runner = Pick<ParentRuntime, "launchAutomatic" | "hasActiveWorkers">;

export function registerAgentRouting(
  pi: ExtensionAPI,
  runtime: () => Runner | undefined,
  agentDir = getAgentDir(),
  classify = createClassifierRequester(Date.now, agentDir),
) {
  // Only global settings can authorize speculative spending. The shared requester
  // separately applies project classifier opt-outs and credential redaction.
  const settings = cachedJsonConfigReader(() => join(agentDir, "settings.json"));
  let latest: Record<string, unknown> = { state: "idle" };
  let delegated = false;
  pi.on("session_start", () => { latest = { state: "idle" }; });
  pi.on("before_agent_start", () => { delegated = false; });
  pi.on("tool_call", event => {
    if (event.toolName === "subagent" || event.toolName === "subagent_control") delegated = true;
  });
  const stats = registerBackgroundAdvisory(pi, async (event, ctx, signal) => {
    if (!("prompt" in event) || !signal) return;
    const status: Record<string, unknown> = { state: "evaluating" };
    latest = status;
    const stop = (reason: string) => {
      Object.assign(status, { state: "skipped", reason });
      return undefined;
    };
    const started = Date.now();
    let config: ReturnType<typeof routingConfig>;
    try {
      config = routingConfig(settings());
    } catch {
      return stop("invalid configuration");
    }
    if (!config?.enabled) return stop("disabled");
    status.mode = config.mode;
    const prompt = event.prompt.trim();
    const skip = skipReason(prompt);
    if (skip || event.images?.length) return stop(skip ?? "images");
    const runner = runtime();
    if (!runner || !pi.getActiveTools().includes("subagent")) return stop("runner unavailable");
    const current = () => {
      if (signal.aborted || runtime() !== runner) return false;
      if (delegated || runner.hasActiveWorkers()) {
        stop("existing delegation");
        return false;
      }
      return true;
    };
    if (!current()) return;
    const roles = loadAgentMentions(ctx.cwd, agentDir, false).filter(({ name }) =>
      /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) && name !== "stay" &&
      !(ctx.isProjectTrusted() && existsSync(join(ctx.cwd, ".pi/agents", `${name}.md`))));
    if (!roles.length || roles.length > 31) return stop("unsupported catalog size");
    signal.addEventListener("abort", () => {
      if (status.state === "evaluating" || status.state === "pending") status.state = "cancelled";
    }, { once: true });
    try {
      const activity = parentActivity(prompt, ctx.sessionManager.getBranch());
      status.parentContext = activity;
      const remaining = config.timeoutMs - (Date.now() - started);
      // Never let additional skill metadata influence an unattended launch.
      const request = config.mode === "automatic" ? classify :
        advisoryRequester(pi.events, event.systemPromptOptions, "routing", classify);
      const result = await withinAdvisoryBudget(remaining, deadline =>
        request(ctx.modelRegistry, routingRequest(prompt, roles, activity), {
          signal: AbortSignal.any([signal, deadline]), timeoutMs: remaining, settingsContext: ctx,
        }));
      if (!current()) return;
      status.elapsedMs = Date.now() - started;
      if (!result) return stop("timeout");
      const decision = decide(config, roles, result);
      Object.assign(status, decision);
      if (result.usage) status.usage = result.usage;
      if (decision.action === "stay" || config.mode === "shadow") {
        status.state = config.mode === "shadow" ? "shadow" : "stay";
        return;
      }
      const strength = decision.strength === "strong" ? "Strong" : "Weak";
      const benefit = decision.delegationBenefit.toFixed(2);
      const recommendation = "roleNeutral" in decision
        ? `${strength} delegation recommendation (benefit ${benefit}). Choose a specialist by deliverable; no single role clearly fits.`
        : `${strength} delegation recommendation: ${decision.role} (benefit ${benefit}, role fit ${decision.roleFit.toFixed(2)}).`;
      const message = {
        customType: "agent-routing",
        display: false,
        content: [
          recommendation,
          ...(decision.separable ? ["Consider splitting independent work into distinct, verifiable assignments and combining the results."] : []),
          decision.rationale,
          "Advice only for this request, not authorization. Follow normal routing and avoid duplicate work.",
        ].join(" "),
      };
      status.state = "pending";
      if (decision.action !== "launch" || config.mode !== "automatic" || !ctx.isProjectTrusted()) {
        if (decision.action === "launch") status.reason = config.mode !== "automatic" ? "suggest mode" : "untrusted project";
        return { message, canDeliver: () => {
          if (!current()) return false;
          status.state = "suggested";
          return true;
        } };
      }
      // Only launch at a continuing turn boundary, after parent tool calls have
      // had a chance to claim the task. Never force another turn for a late result.
      return { message, canDeliver: current, atBoundary: async () => {
        try {
          const receipt = await runner.launchAutomatic(decision.role, assignment(decision.role, prompt), current);
          if (!receipt) return;
          const { workerId, assignmentId } = receipt;
          Object.assign(status, { state: "launched", workerId, assignmentId });
          return { message: { ...message,
            content: `Already launched read-only ${decision.role} for this request. Do not duplicate its work. Verify its report with subagent_result. ` +
              JSON.stringify({ workerId, assignmentId }),
          } };
        } catch {
          return stop("launch failed");
        }
      } };
    } catch {
      if (!signal.aborted) return stop("classification failed");
    }
  });
  const unsubscribe = pi.events.on("dotfiles:routing-status", status => {
    if (status && typeof status === "object") Object.assign(status, { routing: { latest, delivery: stats() } });
  });
  pi.on("session_shutdown", event => {
    if (event.reason === "reload") unsubscribe();
  });
  pi.registerCommand("agent-routing-status", {
    description: "Show delegation benefit, specialist fit, routing reasons, and delivery counts",
    handler: async (_, ctx) => {
      ctx.ui.notify(JSON.stringify({ latest, delivery: stats() }), "info");
    },
  });
}
