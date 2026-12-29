import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
  CADENCE_SETTINGS, hash,
  makeFixture, scoreProbe, shouldAssess,
} from "../context-masking-cadence-policy";
import {
  CADENCE_LIMITS, CADENCE_PROVIDER_OPTIONS, cacheSessionId, retrieveOriginal, runCadenceComparison,
  runCadenceRow, summarizeCadence, type CadenceAdapters,
} from "../context-masking-cadence";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  collectRollingCandidates, planRollingJudgment, ROLLING_LIMITS,
} from "../../extensions/context-masking/masking-retention";

const roots: string[] = [];
async function temporary() { const root = await mkdtemp(join(tmpdir(), "cadence-test-")); roots.push(root); return root; }
afterAll(async () => { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))); });
const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const classify: CadenceAdapters["classify"] = async input => ({ api: "typesafe-system-one", provider: "test", model: "test",
  stopReason: "stop", timestamp: 0, usage,
  answers: Object.fromEntries(Object.keys(input.questions).map(id => [id, { type: "bool", probability: 0 }])) });
const answer: CadenceAdapters["answer"] = async () => ({ role: "assistant", api: "test", provider: "test", model: "test", usage,
  stopReason: "stop", timestamp: 0, content: [{ type: "text", text: '{"migration":null,"schema":null,"route":null,"owner":null}' }] });

describe("matched rolling-mask schedules", () => {
  test("ten-turn and token triggers share eligibility but fire at different times", () => {
    const at19 = makeFixture(1).turns.slice(0, 9).map(t => t.observation);
    expect(shouldAssess("ten-turn", 10, [])).toBe(false);
    expect(shouldAssess("ten-turn", 19, at19)).toBe(false);
    expect(shouldAssess("token-budget", 19, at19)).toBe(true);
    expect(shouldAssess("ten-turn", 20, at19)).toBe(true);
    expect(shouldAssess("token-budget", 20, [])).toBe(false);
    // The pressure arm waits until the 50% commit point is close, then classifies any backlog.
    const half = CADENCE_SETTINGS.contextWindow / 2;
    expect(shouldAssess("pressure", 19, at19, { contextTokens: half - 10_000, growthPerTurn: 500 })).toBe(false);
    expect(shouldAssess("pressure", 19, at19, { contextTokens: half - 3_000, growthPerTurn: 500 })).toBe(true);
    // Past the commit point, a small backlog waits until held masks could complete a batch.
    expect(shouldAssess("pressure", 19, at19.slice(0, 1), { contextTokens: half, growthPerTurn: undefined })).toBe(false);
    expect(shouldAssess("pressure", 19, at19.slice(0, 1), {
      contextTokens: half, growthPerTurn: undefined, heldSavedTokens: CADENCE_SETTINGS.contextWindow / 10,
    })).toBe(true);
    expect(() => shouldAssess("pressure", 19, at19)).toThrow("context estimate");
  });

  test.each(["ten-turn", "token-budget", "pressure"] as const)(
    "%s sends the production packets for the first eligible projection", async arm => {
      const fixture = makeFixture(1);
      const requests: Parameters<CadenceAdapters["classify"]>[0][] = [];
      const row = await runCadenceRow(await temporary(), 1, arm, {
        answer, classify: async (input, signal) => {
          requests.push(input);
          return classify(input, signal);
        },
      });
      const first = row.batches[0];
      if (!first) throw Error("No replay assessment");
      const manager = SessionManager.inMemory("/work");
      manager.appendMessage({ role: "user", content: fixture.goal, timestamp: 0 });
      const ids = new Map<string, string>();
      for (const { number, observation: item, direction } of fixture.turns.slice(0, first.turn)) {
        if (direction) manager.appendMessage({ role: "user", content: direction, timestamp: number });
        manager.appendMessage({
          ...await answer({ messages: [] }, new AbortController().signal), stopReason: "toolUse",
          content: [{ type: "toolCall", id: item.id, name: item.tool, arguments: item.args }],
        });
        const id = manager.appendMessage({ role: "toolResult", toolCallId: item.id, toolName: item.tool,
          content: [{ type: "text", text: item.text }], isError: item.isError, timestamp: number });
        if (!item.pinned) ids.set(id, item.id);
      }
      const entries = manager.buildSessionProjection().entries;
      const candidates = collectRollingCandidates(entries, CADENCE_SETTINGS, new Set()).flatMap(candidate => {
        const sourceId = ids.get(candidate.sourceId);
        return sourceId ? [{ ...candidate, sourceId }] : [];
      });
      const plan = planRollingJudgment(entries, candidates);
      expect(plan.batches.length).toBeGreaterThan(0);
      expect(requests.slice(0, plan.batches.length)).toEqual(plan.batches.map(packet => packet.request));
      expect(requests.every(input => Buffer.byteLength(JSON.stringify(input)) <= ROLLING_LIMITS.requestBytes)).toBe(true);
      expect(first.candidates).not.toContain("observation-3");
      expect(first.candidates).not.toContain("observation-" + (first.turn - 9));
      if (arm === "token-budget") {
        // This fixture never fills another batch after the pin expires.
        expect(row.batches.at(-1)?.turn).toBe(25);
        expect(row.pendingEligibleTokens).toBeGreaterThan(0);
        expect(row.pendingEligibleTokens).toBeLessThan(CADENCE_SETTINGS.tokenBatch);
      } else {
        expect(row.batches.some(batch => batch.turn >= 26 && batch.candidates.includes("observation-3"))).toBe(true);
      }
      expect(row.batches.some(batch => batch.superseded.includes("observation-8"))).toBe(true);
      expect(row.batches.every(batch => batch.superseded.every(id => !batch.classifierMasks.includes(id)))).toBe(true);
    },
  );

  test("offline paired replay preserves originals and does not fabricate live measurements", async () => {
    const result = await runCadenceComparison(await temporary());
    expect(result.rows).toHaveLength(9);
    for (const row of result.rows) {
      expect(row.complete && row.originalsPreserved).toBe(true);
      expect(row.calls).toEqual([]);
      expect(row.probes).toHaveLength(3);
      expect(row.probes.map(probe => probe.turn)).toEqual([...CADENCE_SETTINGS.probeTurns]);
      expect(row.probes.every(probe => probe.score === undefined)).toBe(true);
      expect(row.batches.every(batch => batch.masked.every(id => row.batches.filter(other => other.masked.includes(id)).length === 1))).toBe(true);
    }
    for (const seed of ["cadence-1", "cadence-2", "cadence-3"]) {
      const pair = result.rows.filter(row => row.seed === seed);
      expect(new Set(pair.map(row => row.fixtureHash)).size).toBe(1);
    }
    const fixed = result.rows.find(row => row.seed === "cadence-2" && row.arm === "ten-turn");
    const tokens = result.rows.find(row => row.seed === "cadence-2" && row.arm === "token-budget");
    expect(fixed?.batches.map(batch => batch.turn)).toEqual([20, 30]);
    expect(tokens?.batches.some(batch => batch.turn < 20)).toBe(true);
    // Pressure masks are decided before they are committed, and committed only once half the window is used.
    const small = result.rows.find(row => row.seed === "cadence-1" && row.arm === "pressure");
    expect(small?.commits).toEqual([]);
    expect(small?.heldMasks).toBeGreaterThan(0);
    const pressure = result.rows.find(row => row.seed === "cadence-2" && row.arm === "pressure");
    if (!pressure) throw Error("Missing pressure row");
    expect(pressure.commits.length).toBeGreaterThan(0);
    for (const record of pressure.commits)
      for (const id of record.masked)
        expect(pressure.batches.some(batch => batch.turn <= record.turn && batch.masked.includes(id))).toBe(true);
    expect(result.summary.every(summary => summary.usage === null && summary.total === 0)).toBe(true);
    for (const summary of result.summary) {
      expect(summary.ruleMasks).toBeGreaterThan(0);
      expect(summary.failedPackets).toBe(0);
      expect(summary.ruleMasks + summary.classifierMasks).toBe(summary.maskedOutputs + summary.heldMasks);
    }
  });

  test("large replays share 50 scripted turns and stay within the offline packet budget", async () => {
    const result = await runCadenceComparison(await temporary(), undefined, undefined, "large");
    expect(result.rows).toHaveLength(9);
    for (const row of result.rows) {
      expect(row.probes.map(probe => probe.turn)).toEqual([20, 35, 50]);
      expect(row.originalsPreserved).toBe(true);
      expect(row.calls).toEqual([]);
    }
    const packets = result.summary.reduce((sum, arm) => sum + arm.plannedPackets, 0);
    expect(packets).toBeGreaterThan(0);
    expect(packets).toBeLessThanOrEqual(CADENCE_LIMITS.classifierCalls);
    const fixture = makeFixture(1, "large");
    expect(fixture.turns).toHaveLength(50);
    expect(fixture.turns.slice(0, 30)).toEqual(makeFixture(1).turns);
    expect(fixture.probes[50]).toEqual(makeFixture(1).probes[30]);
  });

  test("bounded adapters exercise live probes and record usage independently of offline estimates", async () => {
    const row = await runCadenceRow(await temporary(), 0, "ten-turn", { classify, answer });
    expect(row.probes.every(probe => probe.score?.valid)).toBe(true);
    expect(row.probes.every(probe => probe.calls === 1)).toBe(true);
    expect(row.calls.some(call => call.kind === "classifier")).toBe(true);
    expect(row.calls.filter(call => call.kind === "model")).toHaveLength(3);
    expect(summarizeCadence([row])[0]?.usageComplete).toBe(true);
  });

  test("repeated cohorts use different namespaces while each row remains stable", async () => {
    const capture = async () => {
      const prompts: string[] = [];
      await runCadenceRow(await temporary(), 0, "ten-turn", { classify, answer: async (context, signal) => {
        prompts.push(context.systemPrompt ?? "");
        return answer(context, signal);
      } });
      expect(prompts).toHaveLength(3);
      expect(new Set(prompts).size).toBe(1);
      const namespace = prompts[0];
      if (!namespace) throw Error("Missing replay namespace");
      return namespace;
    };
    expect(await capture()).not.toBe(await capture());
  });

  test("cache session keys remain stable within an arm and isolated across arms", () => {
    const context = { systemPrompt: "Independent synthetic replay namespace arm-A", messages: [] };
    expect(cacheSessionId(context)).toBe(cacheSessionId({ ...context, messages: [{ role: "user", content: "new turn", timestamp: 1 }] }));
    expect(cacheSessionId(context)).not.toBe(cacheSessionId({ ...context, systemPrompt: "Independent synthetic replay namespace arm-B" }));
    expect(() => cacheSessionId({ messages: [] })).toThrow("Missing isolated");
  });

  test("probe answers never become evidence for later probes", async () => {
    let requests = 0;
    const laterHistory: string[] = [];
    await runCadenceRow(await temporary(), 0, "ten-turn", {
      classify,
      answer: async (context, signal) => {
        requests++;
        if (requests > 1) laterHistory.push(JSON.stringify(context.messages));
        const response = await answer(context, signal);
        return requests === 1 ? { ...response, content: [{ type: "text", text: '{"migration":"PROBE_ONLY_SENTINEL"}' }] } : response;
      },
    });
    expect(laterHistory).toHaveLength(2);
    expect(laterHistory.every(history => !history.includes("PROBE_ONLY_SENTINEL"))).toBe(true);
    expect(CADENCE_PROVIDER_OPTIONS.maxRetries).toBe(0);
  });

  test("a probe can recover a masked original through the declared recall tool", async () => {
    let requests = 0, recovered = "", laterProbeHistory = "";
    const row = await runCadenceRow(await temporary(), 0, "ten-turn", {
      classify,
      answer: async (context, signal) => {
        requests++;
        if (requests === 4) laterProbeHistory = JSON.stringify(context.messages);
        const last = context.messages.at(-1);
        if (last?.role === "toolResult" && last.toolName === "recall_observation")
          recovered = last.content.filter(block => block.type === "text").map(block => block.text).join("\n");
        const response: AssistantMessage = await answer(context, signal);
        return requests === 2 ? { ...response, stopReason: "toolUse", content: [{ type: "toolCall", id: "recall-test", name: "recall_observation", arguments: { id: "observation-2" } }] } : response;
      },
    });
    expect(row.probes.reduce((sum, probe) => sum + probe.recalls, 0)).toBe(1);
    expect(row.calls.filter(call => call.kind === "model")).toHaveLength(4);
    expect(recovered).toContain("Migration A checksum:");
    const migration = makeFixture(0).probes[30]?.find(fact => fact.key === "migration");
    if (!migration) throw Error("Missing migration fixture");
    expect(laterProbeHistory).not.toContain(migration.expected);
  });

  test("a recall-limit violation fails only its probe, not the paired campaign", async () => {
    let requests = 0;
    const row = await runCadenceRow(await temporary(), 0, "ten-turn", {
      classify,
      answer: async (context, signal) => {
        const response = await answer(context, signal);
        if (++requests !== 1) return response;
        return { ...response, stopReason: "toolUse", content: ["observation-1", "observation-2", "observation-4"].map((id, index) => ({ type: "toolCall" as const, id: "excess-" + index, name: "recall_observation", arguments: { id } })) };
      },
    });
    expect(row.complete && row.originalsPreserved).toBe(true);
    expect(row.probes).toHaveLength(3);
    expect(row.probes[0]?.failure).toBe("Probe exceeded its exact-ID recall allowance");
    expect(row.probes[0]?.score?.correct).toBe(0);
    expect(row.probes[0]?.score?.total).toBe(2);
    expect(row.probes[0]?.recalls).toBe(3);
    expect(row.probes[0]?.recallsServed).toBe(0);
    expect(summarizeCadence([row])[0]?.failedProbes).toBe(1);
    expect(row.calls.filter(call => call.kind === "model")).toHaveLength(3);
  });

  test.each(["exception", "invalid-verdict"] as const)("retries a failed %s packet after four assistant turns", async mode => {
    const root = await temporary();
    let first = true;
    const row = await runCadenceRow(root, 1, "pressure", { answer, classify: async (input, signal) => {
      if (!first) return classify(input, signal);
      first = false;
      if (mode === "exception") throw Error("simulated provider failure");
      return { ...await classify(input, signal), answers: {} };
    } });
    const batch = row.batches[0], failed = batch?.failures[0];
    if (!batch || !failed) throw Error("Missing failed packet");
    expect(failed.reason).toBe(mode === "exception" ? "request" : "invalid-verdict");
    const id = failed.ids[0];
    if (!id) throw Error("No failed candidate");
    const retry = row.batches.find(other => other.turn > batch.turn && other.candidates.includes(id));
    expect(retry?.turn).toBe(batch.turn + ROLLING_LIMITS.retryAfterTurns);
    expect(retry?.candidates.at(-1)).toBe(failed.ids.at(-1));
    expect(row.commits.filter(commit => commit.turn < batch.turn + ROLLING_LIMITS.retryAfterTurns)
      .every(commit => !commit.masked.includes(id))).toBe(true);
    expect(row.complete && row.originalsPreserved).toBe(true);
    expect(summarizeCadence([row]).find(arm => arm.arm === "pressure")?.failedPackets).toBe(1);
    const original = makeFixture(1).turns[1]?.observation.text;
    if (!original) throw Error("Missing migration fixture");
    expect(await readFile(join(root, row.seed, row.arm, "observation-2.txt"), "utf8"))
      .toBe(original);
  });

  test("campaign cancellation still leaves a partial row and never dispatches another packet", async () => {
    const root = await temporary(), controller = new AbortController();
    await expect(runCadenceRow(root, 1, "ten-turn", {
      answer, classify: async () => { controller.abort(); throw Error("campaign cancelled"); },
    }, controller.signal)).rejects.toThrow("campaign cancelled");
    const partial = JSON.parse(await readFile(join(root, "cadence-2", "ten-turn", "row.json"), "utf8"));
    expect(partial.complete).toBe(false);
    expect(partial.calls).toHaveLength(1);
  });

  test("recall only opens registered masked IDs and verifies exact original bytes", async () => {
    const root = await temporary(), observation = makeFixture(0).turns[0]?.observation;
    if (!observation) throw Error("Missing candidate");
    const path = join(root, "original.txt"); await writeFile(path, observation.text);
    const archives = new Map([[observation.id, { path, digest: hash(observation.text), observation, entryId: "source" }]]);
    const masked = new Set([observation.id]);
    expect(await retrieveOriginal(archives, masked, observation.id)).toBe(observation.text);
    await expect(retrieveOriginal(archives, masked, "../auth.json")).rejects.toThrow("Unknown masked observation");
    await expect(retrieveOriginal(archives, new Set(), observation.id)).rejects.toThrow("Unknown masked observation");
    await writeFile(path, "changed");
    await expect(retrieveOriginal(archives, masked, observation.id)).rejects.toThrow("Archive content changed");
    const link = join(root, "link.txt"); await symlink(path, link);
    archives.set(observation.id, { path: link, digest: hash("changed"), observation, entryId: "source" });
    await expect(retrieveOriginal(archives, masked, observation.id)).rejects.toThrow("symlinked");
  });

  test("fact scoring rejects invalid and stale answers and preserves Danish strings", () => {
    const facts = makeFixture(0).probes[30] ?? [];
    const expected = Object.fromEntries(facts.map(fact => [fact.key, fact.expected]));
    expect(scoreProbe(facts, JSON.stringify(expected)).correct).toBe(3);
    expect(scoreProbe(facts, "not json").valid).toBe(false);
    expect(scoreProbe(facts, JSON.stringify({ ...expected, route: "stale" })).correct).toBe(2);
    expect(scoreProbe([{ key: "danish", question: "field", expected: "æøå" }], '{"danish":"æøå"}').correct).toBe(1);
  });
});
