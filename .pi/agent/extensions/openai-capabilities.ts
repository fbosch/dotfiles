import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type RequestModel = { provider: string; id: string };

export function resolveFastModelRequest(model: RequestModel) {
  // A native model can itself end in "-fast". Only Pi's generated aliases opt into priority.
  if (model.provider !== "openai-codex" || !("codexFastBaseId" in model)) return undefined;
  const base = model.codexFastBaseId;
  if (typeof base !== "string" || !base || model.id !== `${base}-fast`) return undefined;
  return { modelId: base, serviceTier: "priority" };
}

export function applyFastServiceTierForPayload(payload: unknown, model: RequestModel) {
  const request = resolveFastModelRequest(model);
  if (!request || !payload || typeof payload !== "object" || !("model" in payload) || payload.model !== model.id)
    return undefined;
  return { ...payload, model: request.modelId, service_tier: request.serviceTier };
}

export default function openaiCapabilities(pi: Pick<ExtensionAPI, "on">): void {
  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!payload || typeof payload !== "object" || !("model" in payload) || typeof payload.model !== "string")
      return undefined;
    if (!payload.model.endsWith("-fast")) return undefined;
    const model = ctx.modelRegistry.find("openai-codex", payload.model);
    return model && applyFastServiceTierForPayload(payload, model);
  });
}
