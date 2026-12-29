import { expect, test } from "bun:test";
import type { ExtensionAPI, TurnEndEventResult } from "@earendil-works/pi-coding-agent";
import { registerBackgroundAdvisory, type AdvisoryResult } from "../prompt-advisory";
import { userStartEvent } from "./agent-start-events";

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const advice = {
  chat: { type: "custom", customType: "chat", data: {} },
  message: { customType: "advice", display: false, content: "hint" },
} satisfies AdvisoryResult;

function fixture() {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => TurnEndEventResult | undefined>();
  const gate = Promise.withResolvers<AdvisoryResult>();
  let signal: AbortSignal | undefined;
  // SAFETY: this fixture only dispatches the event fields the boundary scheduler consumes.
  const api = { on: (name: string, handler: (event: unknown, ctx: unknown) => TurnEndEventResult | undefined) => {
    handlers.set(name, handler);
  } } as unknown as Pick<ExtensionAPI, "on">;
  const stats = registerBackgroundAdvisory(api, (event, _ctx, cancel) => {
    if (event.messageType === "user" && event.prompt === "Next") return Promise.resolve(undefined);
    signal = cancel;
    return gate.promise;
  });
  const emit = (name: string, event: unknown = {}) => handlers.get(name)?.(event, {});
  const turn = {
    outcome: "completed", continue: false, toolResults: [{}],
    entries: [{ type: "custom" as const, customType: "prior" }],
    context: { canContinue: true, pendingMessages: [] },
  };
  expect(emit("before_agent_start", userStartEvent("Review this"))).toBeUndefined();
  expect(emit("agent_start")).toBeUndefined();
  return { emit, gate, turn, stats, signal: () => signal };
}

test("a pending advisory never blocks a turn and a ready one appends exactly once", async () => {
  const f = fixture();
  expect(f.signal()).toBeUndefined();
  await tick();
  expect(f.emit("context_with_system", { messages: [] })).toBeUndefined();
  expect(f.emit("turn_end", f.turn)).toBeUndefined();
  f.gate.resolve(advice);
  await tick();
  expect(f.emit("turn_end", f.turn)).toEqual({
    entries: [...f.turn.entries, advice.chat, { type: "custom_message", ...advice.message }],
  });
  expect(f.stats()).toMatchObject({ firstRequest: 0, laterBoundary: 1, pending: false });
  expect(f.emit("turn_end", f.turn)).toBeUndefined();
});

test("ready advice reaches the first request once and is recorded at settlement without forcing a turn", async () => {
  const f = fixture();
  f.gate.resolve(advice);
  await tick();
  await tick();
  const system = { role: "system", content: "unchanged" };
  const request = { messages: [system] };
  expect(f.emit("context_with_system", request)).toMatchObject({
    messages: [system, { role: "custom", ...advice.message }],
  });
  expect(request.messages).toEqual([system]);
  expect(f.emit("context_with_system", request)).toBeUndefined();
  expect(f.emit("turn_end", { ...f.turn, toolResults: [] })).toEqual({
    entries: [...f.turn.entries, advice.chat, { type: "custom_message", ...advice.message }],
  });
  expect(f.stats()).toMatchObject({ firstRequest: 1, laterBoundary: 0, pending: false });
});

test("in-flight work at settlement is counted separately from a discarded match", async () => {
  const f = fixture();
  await tick();
  f.emit("turn_end", { ...f.turn, toolResults: [] });
  expect(f.stats()).toMatchObject({ unfinished: 1, discarded: 0 });
  f.emit("session_start");
  expect(f.stats().unfinished).toBe(0);
});

test.each(["input", "session_tree", "session_before_compact", "session_shutdown", "agent_end", "before_agent_start"])(
  "%s cancels outstanding advice even if the classifier ignores abort", async name => {
    const f = fixture();
    await tick();
    f.emit(name, userStartEvent("Next"));
    expect(f.signal()?.aborted).toBe(true);
    f.gate.resolve(advice);
    await tick();
    expect(f.emit("turn_end", f.turn)).toBeUndefined();
  },
);

test("a final response discards ready advice instead of requesting another inference", async () => {
  const f = fixture();
  f.gate.resolve(advice);
  await tick();
  await tick();
  expect(f.emit("turn_end", { ...f.turn, toolResults: [] })).toBeUndefined();
  expect(f.stats()).toMatchObject({ discarded: 1, unfinished: 0 });
  expect(f.emit("turn_end", f.turn)).toBeUndefined();
});
