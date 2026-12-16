import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getSupportedThinkingLevels, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { MODEL_PRESETS } from "../model-presets";
import { resolveFastModelRequest } from "../openai-capabilities";

test("configured model policies match the installed provider capabilities", async () => {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: fileURLToPath(new URL("../../models.json", import.meta.url)),
    // Include the local Pi catalog cache without contacting providers.
    allowModelNetwork: false,
    executorSocket: null,
  });
  expect(runtime.getError()).toBeUndefined();
  const settings = JSON.parse(
    readFileSync(new URL("../../settings.json", import.meta.url), "utf8"),
  );
  expect(settings.defaultProvider).toBe("openai-codex");
  expect(settings.defaultModel).toBe("gpt-6.2-sol");
  expect(settings.defaultThinkingLevel).toBe("medium");
  const defaultModel = runtime.getModel(settings.defaultProvider, settings.defaultModel);
  if (!defaultModel) throw new Error("Missing configured default model");
  expect(getSupportedThinkingLevels(defaultModel)).toContain(settings.defaultThinkingLevel);
  // The installed bridge projects the native catalog's thinkingLevelMap unchanged.
  runtime.registerProvider("claude-bridge", {
    api: "anthropic-messages",
    models: runtime
      .getModels("anthropic")
      .map((model) => ({ ...model, provider: "claude-bridge" })),
  });
  for (const [preset, { models }] of Object.entries(MODEL_PRESETS)) {
    for (const policy of models) {
      const split = policy.model.indexOf("/");
      const provider = policy.model.slice(0, split);
      const id = policy.model.slice(split + 1);
      const model = runtime.getModel(provider, id);
      if (!model) throw new Error(`${preset}: missing configured model ${policy.model}`);
      const supported = getSupportedThinkingLevels(model);
      for (const thinking of policy.thinking) expect(supported).toContain(thinking);
      expect([...policy.thinking]).toContain(policy.defaultThinking);
    }
  }
  for (const family of ["sonnet", "opus"]) {
    const latest = runtime
      .getModels("anthropic")
      .filter(({ id }) => new RegExp(`^claude-${family}-\\d+(?:-\\d+)?$`, "u").test(id))
      .map(({ id }) => id)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
    if (!latest) throw new Error(`Missing ${family} catalog models`);
    const configured = Object.values(MODEL_PRESETS).flatMap(({ models }) =>
      models
        .filter(({ model }) => model.includes(`/claude-${family}-`))
        .map(({ model }) => model.split("/")[1]),
    );
    expect(configured.length).toBeGreaterThan(0);
    expect(configured.every((id) => id === latest)).toBe(true);
  }
});

test("Pi validates models.json and derives fast aliases from the offline Codex catalog", async () => {
  const modelsPath = fileURLToPath(new URL("../../models.json", import.meta.url));
  const modelsStore = new InMemoryModelsStore();
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath,
    modelsStore,
    refreshOnCreate: false,
    allowModelNetwork: false,
    executorSocket: null,
  });
  try {
    expect(runtime.getError()).toBeUndefined();
    const config = JSON.parse(readFileSync(modelsPath, "utf8"));
    expect(config.$schema).toBe("https://pi.dev/schemas/models.schema.json");
    const overrides = config.providers["openai-codex"].modelOverrides;
    const models = runtime.getModels("openai-codex");
    expect(models.length).toBeGreaterThan(0);
    for (const base of models) {
      if (base.id.endsWith("-fast")) continue;
      const id = `${base.id}-fast`;
      const fast = runtime.getModel("openai-codex", id);
      expect(fast).toEqual({ ...base, id, name: `${base.name} Fast`, codexFastBaseId: base.id, ...overrides[id] });
      if (overrides[base.id]) expect(base).toMatchObject(overrides[base.id]);
    }

    const template = runtime.getModel("openai-codex", "gpt-6-luna");
    if (!template) throw Error("Missing Codex catalog fixture");
    const fresh = { ...template, id: "gpt-9-nova", name: "Nova", contextWindow: 345678, maxTokens: 54321 };
    const native = { ...template, id: "gpt-9-native-fast", name: "Native" };
    await modelsStore.write("openai-codex", {
      lastModified: Number.MAX_SAFE_INTEGER,
      models: [fresh, native, { ...template, id: "gpt-9-native" }],
    });
    await runtime.refresh({ allowNetwork: false });
    const fast = runtime.getModel("openai-codex", "gpt-9-nova-fast");
    if (!fast) throw Error("Missing refreshed Codex alias");
    expect(fast).toMatchObject({ contextWindow: fresh.contextWindow, maxTokens: fresh.maxTokens });
    expect(resolveFastModelRequest(fast)).toEqual({ modelId: fresh.id, serviceTier: "priority" });
    const original = runtime.getModel("openai-codex", native.id);
    if (!original) throw Error("Missing native fast model");
    expect(resolveFastModelRequest(original)).toBeUndefined();
  } finally {
    await runtime.dispose();
  }
});
