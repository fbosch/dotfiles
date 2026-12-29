import { writeSync } from "node:fs";
import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import skillDiscovery from "../../index";

export default function runtimeCheck(pi: ExtensionAPI): void {
  let search: ((ctx: ExtensionToolContext) => Promise<string>) | undefined;
  let options: BeforeAgentStartEvent["systemPromptOptions"] | undefined;
  let searchResult = "";
  let classifierCandidates: string[] = [];
  const firstRequest = Promise.withResolvers<void>();
  const evaluated = Promise.withResolvers<void>();
  let firstHadAdvice = false;
  pi.registerProvider("advisory-test", {
    api: "openai-completions",
    baseUrl: "https://fixture.invalid",
    models: [{
      id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
      contextWindow: 200000, maxTokens: 2000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
    streamSimple(model) {
      firstRequest.resolve();
      const message: AssistantMessage = {
        role: "assistant", provider: model.provider, api: model.api, model: model.id,
        timestamp: Date.now(), stopReason: "toolUse",
        content: [{ type: "toolCall", id: "probe", name: "advisory_probe", arguments: {} }],
        usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: "toolUse", message });
      return stream;
    },
  });
  pi.registerTool({
    name: "advisory_probe", label: "Probe", description: "Wait for background advice",
    parameters: Type.Object({}),
    async execute() {
      await evaluated.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
      return { content: [{ type: "text", text: "ok" }], details: undefined };
    },
  });
  skillDiscovery(
    {
      ...pi,
      registerTool(tool) {
        if (tool.name === "skill_search") {
          search = async (ctx) => {
            const args = Value.Parse(tool.parameters, { query: "xstate", limit: 1 });
            const result = await tool.execute(
              "runtime-search",
              args,
              new AbortController().signal,
              undefined,
              ctx,
            );
            return result.content
              .filter((item) => item.type === "text")
              .map((item) => item.text)
              .join("\n");
          };
        }
        pi.registerTool(tool);
      },
    },
    {
      getConfig: () => ({
        enabled: true,
        threshold: 0.72,
        timeoutMs: 2400,
        maxRecommendations: 3,
      }),
      selectSkillsDetailed: async (_prompt, candidates) => {
        if (process.env.ADVICE_TIMING !== "early") await firstRequest.promise;
        classifierCandidates = candidates.map((skill) => skill.name);
        evaluated.resolve();
        return {
          ok: true,
          value: {
            recommendations: [{ name: "xstate", score: 0.95 }],
            scores: new Map([["xstate", 0.95]]),
            noMatchScore: 0,
          },
        };
      },
    },
  );
  pi.on("before_agent_start", async (event, ctx) => {
    // Simulate unrelated preparation that gives the classifier time to finish.
    if (process.env.ADVICE_TIMING === "early") {
      await evaluated.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    if (search === undefined) throw new Error("skill_search was not registered");
    options = event.systemPromptOptions;
    searchResult = await search({
      ...ctx,
      tools: [],
      executeTool: async () => {
        throw new Error("Nested calls are not used in this fixture");
      },
    });
  });
  let requests = 0;
  pi.on("context_with_system", (event, ctx) => {
    if (++requests === 1) {
      firstHadAdvice = event.messages.some(m => m.role === "custom" && m.customType === "skill-recommendation-advice");
      return;
    }
    const prompt = ctx.getSystemPrompt();
    const systems = JSON.stringify(event.messages.filter((message) => message.role === "system"));
    const report = {
      firstHadAdvice,
      adviceCount: event.messages.filter(m => m.role === "custom" && m.customType === "skill-recommendation-advice").length,
      coldVisible: prompt.includes("<name>xstate</name>"),
      globalColdVisible: prompt.includes("<name>global-cold</name>"),
      globalWarmVisible: prompt.includes("<name>global-warm</name>"),
      localWarmVisible: prompt.includes("<name>local-warm</name>"),
      explicitOnlyVisible: prompt.includes("<name>explicit-only</name>"),
      structuredColdVisible: systems.includes("<name>xstate</name>"),
      structuredGlobalColdVisible: systems.includes("<name>global-cold</name>"),
      structuredWarmVisible: systems.includes("<name>global-warm</name>"),
      optionsColdVisible: options?.skills?.some((skill) => skill.name === "xstate"),
      classifierCandidates,
      recommendations: event.messages
        .flatMap((message) =>
          message.role === "custom" &&
          message.customType === "skill-recommendation-advice" &&
          typeof message.content === "string"
            ? [message.content]
            : [],
        )
        .join("\n"),
      structuredRecommendation: event.messages.some(
        (message) =>
          message.role === "custom" &&
          message.customType === "skill-recommendation-advice" &&
          typeof message.content === "string" &&
          message.content.includes('name="xstate"'),
      ),
      recommendationEntries: ctx.sessionManager
        .getBranch()
        .filter((entry) => entry.type === "custom" && entry.customType === "skill-recommendations")
        .map((entry) => (entry.type === "custom" ? entry.data : undefined)),
      userOnlyEntryInModelContext: event.messages.some(
        (message) => message.role === "custom" && message.customType === "skill-recommendations",
      ),
      searchResult,
    };
    writeSync(1, `SKILL_RUNTIME_CHECK ${JSON.stringify(report)}\n`);
    process.exit(0);
  });
}
