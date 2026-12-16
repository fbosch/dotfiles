import { expect, test } from "bun:test";
import openaiCapabilities, {
  applyFastServiceTierForPayload,
  resolveFastModelRequest,
} from "../openai-capabilities";

const fast = { provider: "openai-codex", id: "gpt-9-nova-fast", codexFastBaseId: "gpt-9-nova" };

test("only generated Codex aliases opt into priority service", () => {
  expect(resolveFastModelRequest(fast)).toEqual({ modelId: "gpt-9-nova", serviceTier: "priority" });
  expect(resolveFastModelRequest({ provider: fast.provider, id: fast.id })).toBeUndefined();
  expect(resolveFastModelRequest({ ...fast, provider: "openai" })).toBeUndefined();
  expect(resolveFastModelRequest({ ...fast, id: "gpt-9-nova" })).toBeUndefined();
  expect(applyFastServiceTierForPayload({ model: "another-model" }, fast)).toBeUndefined();
  expect(applyFastServiceTierForPayload(null, fast)).toBeUndefined();
});

test("a refreshed catalog routes new aliases without reloading the extension", () => {
  const models = new Map<string, typeof fast>();
  const ctx = { modelRegistry: { find: (provider: string, id: string) =>
    provider === fast.provider ? models.get(id) : undefined } };
  const handlers = new Map<string, (payload: unknown) => unknown>();
  openaiCapabilities({
    on(event: string, handler: unknown) {
      if (typeof handler !== "function") throw Error("Missing handler");
      handlers.set(event, (payload) => handler({ payload }, ctx));
      return () => { handlers.delete(event); };
    },
  });
  const send = handlers.get("before_provider_request");
  if (!send) throw Error("Missing request handler");
  const payload = { model: fast.id, stream: true, tools: [{ name: "read" }] };
  expect(send(payload)).toBeUndefined();
  models.set(fast.id, fast);
  expect(send(payload)).toEqual({ ...payload, model: fast.codexFastBaseId, service_tier: "priority" });
  expect(payload.model).toBe(fast.id);
  expect(send({ model: fast.codexFastBaseId })).toBeUndefined();
  models.clear();
  expect(send(payload)).toBeUndefined();
});
