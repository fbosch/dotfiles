import { deepStrictEqual, ok } from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { approveEveryCandidate } from "../extensions/context-masking/__tests__/fixtures";
import { createRecallPrefetch, recallUnified } from "../extensions/context-masking/recall";
import { RecallIndex } from "../extensions/context-masking/recall-index";
import { userStartEvent } from "../extensions/shared/__tests__/agent-start-events";
import { recallArchives, recallProbes, recallSession, runRecallEval, summarizeRecallEval } from "./context-recall-offline";

function median(values: number[]) {
  return Math.round((values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0) * 10) / 10;
}

export async function compareRecall(size: number) {
  const fixtures = recallArchives();
  const archives = [...fixtures, ...Array.from({ length: size - fixtures.length }, (_, i) => ({
    tool: "read", args: { path: `services/${i}.log` },
    text: Array.from({ length: 10 }, (_, j) =>
      `Service worker${i} processed queue event ${j} with receipt æøå-${i}-${j}.`).join("\n"),
  }))];
  const session = await recallSession(archives);
  try {
    const index = new RecallIndex();
    // SAFETY: with an injected classifier and archive root, prefetch reads only the session manager.
    const ctx = { sessionManager: session.manager } as unknown as ExtensionContext;
    const run = async (question: string, indexed: boolean) => {
      const packets: string[] = [];
      const start = performance.now();
      const explicit = await recallUnified(
        session.manager.getBranch(), session.root, session.manager.getSessionId(), [question], 3, {
          ...(indexed ? { index } : {}),
          classifier: async input => {
            packets.push(JSON.stringify(input));
            return { ok: false, stage: "request", reason: "request-failure" };
          },
        },
      );
      const boundary = performance.now();
      const prefetch = createRecallPrefetch(() => session.root, () => true, {
        ...(indexed ? { index: () => index } : {}),
        classifier: (input, options) => {
          packets.push(JSON.stringify(input));
          return approveEveryCandidate(input, options);
        },
      });
      const advice = await prefetch(userStartEvent(question), ctx);
      return {
        explicitMs: boundary - start, prefetchMs: performance.now() - boundary,
        result: { packets, explicit, advice },
      };
    };
    const probes = recallProbes().filter(p => p.prefetch && p.expected !== null).slice(0, 5);
    const cold = async (indexed: boolean) => run(probes[0]?.question ?? "", indexed);
    const baseline = await cold(false);
    const first = await cold(true);
    deepStrictEqual(first.result, baseline.result);
    const reference: (typeof baseline)[] = [];
    const indexed: (typeof baseline)[] = [];
    for (const [i, probe] of probes.entries()) {
      const a = await run(probe.question, i % 2 === 0);
      const b = await run(probe.question, i % 2 !== 0);
      deepStrictEqual(a.result, b.result, `${size}: ${probe.id} changed`);
      ok(a.result.packets.length === 2, `${size}: ${probe.id} did not reach both classifiers`);
      const content = a.result.advice?.message.content;
      ok(typeof content === "string" && probe.expected && content.includes(probe.expected), `${size}: ${probe.id} missing`);
      reference.push(i % 2 ? a : b);
      indexed.push(i % 2 ? b : a);
    }
    const timing = (runs: typeof reference) => ({
      explicitMs: median(runs.map(r => r.explicitMs)),
      prefetchMs: median(runs.map(r => r.prefetchMs)),
    });
    return { archives: archives.length, matched: probes.length, firstIndexedMs: Math.round(first.explicitMs),
      baseline: timing(reference), indexed: timing(indexed) };
  } finally {
    await session.cleanup();
  }
}

if (import.meta.main) {
  const baseline = await runRecallEval();
  const indexed = await runRecallEval(undefined, undefined, new RecallIndex());
  deepStrictEqual(indexed, baseline, "Offline recall quality changed");
  console.log(JSON.stringify(summarizeRecallEval(indexed)));
  for (const size of [20, 100, 500, 1000]) console.log(JSON.stringify(await compareRecall(size)));
}
