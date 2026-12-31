import { expect, test } from "bun:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import type { ClassifierRegistry, ClassifierRequestContext, requestClassifier } from "../../../lib/classifier";
import { routingRequest } from "../../agent-routing/policy";
import { shortlist } from "../../skill-discovery/ranking";
import { createSkillSelectionRequest } from "../../skill-discovery/selection";
import { advisoryRequester, combinedInput, installAdvisoryBatch } from "../advisory-batch";
import { userStartEvent } from "./agent-start-events";

const prompt = "Find notification code in /home/private/project";
const routing = routingRequest(prompt, [{ name: "explore", description: "Find files" }],
  { recentTools: [], distinctFilesRead: 0, matchingFilesRead: 0 });
const candidates = Array.from({ length: 14 }, (_, index) => ({
  name: `candidate-${index}`, description: index === 12 ? "notification code" : "other code",
}));
function skills(count = 1) {
  const request = createSkillSelectionRequest(prompt, candidates.slice(0, count));
  if (!request) throw new Error("Missing skill request");
  return request;
}
const registry: ClassifierRegistry = {
  findOfType: () => undefined,
  classify: async () => { throw new Error("Unexpected native dispatch"); },
};

function fixture() {
  const events = createEventBus();
  const stats = installAdvisoryBatch({ events, on: () => () => {} });
  const calls: ClassifierRequestContext[] = [];
  const deadlines: Array<number | undefined> = [];
  const request: typeof requestClassifier = async (_, input, options) => {
    calls.push(input);
    deadlines.push(options?.timeoutMs);
    options?.onFetchAttempt?.();
    options?.onTrace?.({
      budgetMs: options.timeoutMs ?? 0, preparationMs: 1, sanitizeMs: 2,
      stringsScanned: 3, staticCacheHits: 4,
      sanitizerWorker: { queueMs: 1, detectorMs: 1, overheadMs: 0, messages: 1 },
      eventLoopDelayMs: 3, overrunMs: 4, attempts: [], skipped: [],
    });
    return { ok: false, stage: "request", reason: "timeout" };
  };
  const key = userStartEvent(prompt).systemPromptOptions;
  return { calls, stats, deadlines, request, events, key,
    route: advisoryRequester(events, key, "routing", request),
    select: advisoryRequester(events, key, "skills", request) };
}

test("skill-first and routing-first use the shorter deadline and propagate one failure without retries", async () => {
  for (const reverse of [false, true]) {
    const f = fixture();
    const jobs = [
      () => f.select(registry, skills(), { timeoutMs: 2000 }),
      () => f.route(registry, routing, { timeoutMs: 1500 }),
    ];
    if (reverse) jobs.reverse();
    const results = await Promise.all(jobs.map(run => run()));
    for (const result of results) expect(result).toMatchObject({ ok: false, reason: "timeout" });
    expect(f.deadlines).toEqual([1500]);
    expect(f.stats()).toMatchObject({
      requests: 1, attempts: 1, combined: 1,
      latest: { outcome: "timeout", trace: { budgetMs: 1500, eventLoopDelayMs: 3, overrunMs: 4 } },
    });
    expect(JSON.stringify(f.calls)).not.toContain("/home/private");
  }
});

test("separate prompt identities cannot share requests even for identical text", async () => {
  const f = fixture();
  const other = advisoryRequester(f.events, userStartEvent(prompt).systemPromptOptions, "skills", f.request);
  await Promise.all([f.route(registry, routing), other(registry, skills())]);
  expect(f.calls).toHaveLength(2);
  expect(f.stats().combined).toBe(0);
});

test("cancelled work does not dispatch or suppress a still-eligible peer", async () => {
  const f = fixture();
  const controller = new AbortController();
  const cancelled = f.select(registry, skills(), { signal: controller.signal });
  controller.abort();
  await f.route(registry, routing);
  expect(await cancelled).toMatchObject({ reason: "caller-cancellation" });
  expect(f.calls).toEqual([routing]);
});

test("single-consumer dispatch keeps the original packet and over-limit pairs stay separate", async () => {
  const f = fixture();
  await f.select(registry, skills());
  expect(f.calls).toEqual([skills()]);
  await Promise.all([f.select(registry, skills(11)), f.route(registry, routing)]);
  expect(f.calls).toHaveLength(3);
  expect(f.stats().combined).toBe(0);
});

test("shortlisting bounds large catalogs, retains semantic fallback, and respects the joint packet limit", () => {
  const ranked = shortlist(prompt, candidates);
  expect(ranked).toHaveLength(10);
  expect(ranked.map(item => item.name)).toContain("candidate-12");
  expect(shortlist("unrelated", candidates)).toEqual(candidates);
  expect(shortlist(prompt, candidates.slice(0, 3))).toEqual(candidates.slice(0, 3));
  expect(Object.keys(combinedInput(routing, skills(10))?.questions ?? {})).toHaveLength(16);
  expect(combinedInput(routing, skills(11))).toBeUndefined();
});
