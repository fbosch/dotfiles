import { expect, test } from "bun:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime, resolveCliModel } from "@earendil-works/pi-coding-agent";
import { resolveCommitRequest } from "../pi-model";

test("ai_commit resolves a configured fast alias even without generated aliases", async () => {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    executorSocket: null,
  });
  try {
    const { model } = resolveCliModel({
      cliModel: "openai-codex/gpt-6-luna-fast",
      modelRuntime: runtime,
    });
    if (!model) throw Error("Missing CLI model");
    const base = runtime.getModel("openai-codex", "gpt-6-luna");
    if (!base) throw Error("Missing Codex base model");
    const expected = { requestModel: base, tierOptions: { serviceTier: "priority" } };
    expect(resolveCommitRequest(runtime, model)).toEqual(expected);
    const generated = { ...model, codexFastBaseId: base.id };
    expect(resolveCommitRequest(runtime, generated)).toEqual(expected);
    expect(resolveCommitRequest(runtime, base)).toEqual({ requestModel: base, tierOptions: {} });
    const native = { ...base, id: "native-fast" };
    expect(resolveCommitRequest({ getModel: () => native }, native)).toEqual({
      requestModel: native, tierOptions: {},
    });
    expect(() => resolveCommitRequest(runtime, { ...model, id: "missing-fast" })).toThrow("missing");
  } finally {
    await runtime.dispose();
  }
});
