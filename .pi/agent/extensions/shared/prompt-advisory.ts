import type {
  BeforeAgentStartEvent, BeforeAgentStartEventResult, CustomEntryDraft, ExtensionAPI, ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export type AdvisoryResult = {
  message: NonNullable<BeforeAgentStartEventResult["message"]>;
  chat?: CustomEntryDraft;
};

export type EvaluateAdvisory = (
  event: BeforeAgentStartEvent, ctx: ExtensionContext, signal?: AbortSignal,
) => Promise<AdvisoryResult | undefined>;

type Delivery = "firstRequest" | "laterBoundary" | "noResult" | "discarded" | "unfinished" | "cancelled" | "failed";

export function registerBackgroundAdvisory(pi: Pick<ExtensionAPI, "on">, evaluate: EvaluateAdvisory) {
  const counts: Record<Delivery, number> = {
    firstRequest: 0, laterBoundary: 0, noResult: 0, discarded: 0, unfinished: 0, cancelled: 0, failed: 0,
  };
  let active: AbortController | undefined;
  let ready: AdvisoryResult | undefined;
  let first = false;
  let included = false;

  function finish(outcome: Delivery) {
    if (!active) return;
    if (!included) counts[outcome]++;
    active.abort();
    active = undefined;
    ready = undefined;
    included = false;
  }
  const cancel = () => finish("cancelled");
  const settle = () => finish(ready ? "discarded" : "unfinished");
  pi.on("session_start", () => {
    cancel();
    for (const key of Object.keys(counts) as Delivery[]) counts[key] = 0;
  });
  pi.on("input", cancel);
  pi.on("session_before_switch", cancel);
  pi.on("session_tree", cancel);
  pi.on("session_before_compact", cancel);
  pi.on("session_compact", cancel);
  pi.on("session_shutdown", cancel);
  pi.on("agent_end", settle);
  pi.on("before_agent_start", (event, ctx) => {
    cancel();
    if (event.messageType !== "user") return;
    first = true;
    const controller = new AbortController();
    active = controller;
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
    // Start at the earliest hook with transformed input. Never await enrichment on the submission path.
    setImmediate(async () => {
      if (signal.aborted) return;
      try {
        const result = await evaluate(event, ctx, signal);
        if (signal.aborted) return;
        if (result) ready = result;
        else finish("noResult");
      } catch {
        if (!signal.aborted) finish("failed");
      }
    });
  });
  pi.on("context_with_system", (event, ctx) => {
    if (!first || !active) return;
    first = false;
    if (!ready || ctx.signal?.aborted) return;
    // Pi projects a request-local copy. Commit the same advice once at turn_end
    // for subsequent requests, the chat renderer and branch-wide deduplication.
    included = true;
    counts.firstRequest++;
    return {
      messages: [...event.messages, { role: "custom" as const, ...ready.message, timestamp: Date.now() }],
    };
  });
  pi.on("turn_end", (event, ctx) => {
    first = false;
    if (!active) return;
    if (event.outcome !== "completed" || ctx.signal?.aborted || event.entries.some(e => e.type === "compaction") ||
        event.context.pendingMessages.some(m => m.role === "user")) {
      cancel();
      return;
    }
    if (!included && !event.continue && !event.toolResults.length) {
      settle();
      return;
    }
    if (!ready || (!included && !event.context.canContinue)) return;
    const { message, chat } = ready;
    finish("laterBoundary");
    const entries = [...event.entries];
    if (chat) entries.push(chat);
    entries.push({ type: "custom_message", ...message });
    return { entries };
  });
  return () => ({ ...counts, pending: Boolean(active && !included) });
}

// Only skip standalone acknowledgements, never short questions, commands or identifiers.
export function isAcknowledgement(prompt: string): boolean {
  return /^(?:done|ready|ok(?:ay)?|yes|no|thanks|thank you|go ahead|sounds good|ja|nej|tak|klar|færdig)[.!]*$/iu.test(prompt.trim());
}

// Include local preparation in the budget. A classifier may not honor cancellation immediately.
export async function withinAdvisoryBudget<T>(
  remainingMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  if (remainingMs <= 0) return undefined;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<undefined>(resolve => {
    timer = setTimeout(() => {
      resolve(undefined);
      controller.abort();
    }, remainingMs);
  });
  try {
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    clearTimeout(timer!);
  }
}
