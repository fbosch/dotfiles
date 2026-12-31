import type { BeforeAgentStartEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isMatching, P } from "ts-pattern";
import {
  assertClassifierInput,
  DEFAULT_CLASSIFIER_TIMEOUT_MS,
  type ClassifierOptions,
  type ClassifierRegistry,
  type ClassifierRequestContext,
  type ClassifierRequestResult,
  requestClassifier,
} from "../../lib/classifier";

const CHANNEL = "dotfiles:prompt-classifier";
type Consumer = "routing" | "skills";
type Requester = typeof requestClassifier;
type Job = {
  key: BeforeAgentStartEvent["systemPromptOptions"];
  consumer: Consumer;
  registry: ClassifierRegistry;
  input: ClassifierRequestContext;
  options: ClassifierOptions;
  request: Requester;
  result?: Promise<ClassifierRequestResult>;
};

export function combinedInput(routing: ClassifierRequestContext, skills: ClassifierRequestContext) {
  // Routing has already masked home paths. Never replace that request with raw skill input.
  // Keep the skill ID mapping but send each description just once. Judge skills
  // separately from whether the parent would benefit from delegating.
  const candidates: unknown = skills.state.skills;
  if (!isMatching(P.array({ id: P.string, name: P.string, description: P.string }), candidates)) return;
  const questions: ClassifierRequestContext["questions"] = {};
  for (const { id, name, description } of candidates) {
    if (!/^skill_\d+$/.test(id) || skills.questions[id]?.type !== "bool") return;
    questions[id] = {
      type: "bool",
      instructions: `Independently of delegation, does the request match ${name}? ${description}`,
      criteria: {
        true: "The specific trigger and prerequisites are present.",
        false: "Only topic overlap, prior activity, hypothetical use, or missing prerequisites.",
      },
    };
  }
  const none = skills.questions.none_relevant;
  if (!none || Object.keys(skills.questions).length !== candidates.length + 1) return;
  const input = {
    state: { ...routing.state, skills: candidates.map(({ id, name }) => ({ id, name })) },
    questions: { ...questions, none_relevant: none, ...routing.questions },
  };
  if (Object.keys(input.questions).length > 16) return;
  try {
    assertClassifierInput(input);
    return input;
  } catch {
    return undefined;
  }
}

export function advisoryRequester(
  events: ExtensionAPI["events"], key: Job["key"], consumer: Consumer, request: Requester = requestClassifier,
): Requester {
  return (registry, input, options = {}) => {
    const job: Job = { key, consumer, registry, input, options, request };
    events.emit(CHANNEL, job);
    return job.result ?? request(registry, input, options);
  };
}

function partition(result: ClassifierRequestResult, job: Job): ClassifierRequestResult {
  if (!result.ok) {
    if (job.consumer === "routing") return result;
    const { usage: _usage, ...failure } = result;
    return failure;
  }
  const answers = Object.fromEntries(Object.entries(result.value.answers)
    .filter(([name]) => Object.hasOwn(job.input.questions, name)));
  // Account for combined usage once, on the routing side.
  return { ok: true, value: { answers }, ...(job.consumer === "routing" && result.usage ? { usage: result.usage } : {}) };
}

export function installAdvisoryBatch(pi: Pick<ExtensionAPI, "events" | "on">) {
  // Pi may load shared modules separately. Its event bus and per-start prompt
  // options are shared by both extensions, including when load order changes.
  const pending = new WeakMap<Job["key"], Job & { resolve: (value: Promise<ClassifierRequestResult>) => void }>();
  const counts = { requests: 0, combined: 0, attempts: 0 };
  let latest: Record<string, unknown> = {};
  let advisoryScope = { kind: "advisory" } as const;
  pi.on("session_start", () => {
    advisoryScope = { kind: "advisory" };
    counts.requests = counts.combined = counts.attempts = 0;
    latest = {};
  });

  async function send(job: Job, combined?: ClassifierRequestContext, peer?: Job) {
    if (job.options.signal?.aborted)
      return { ok: false, stage: "request", reason: "caller-cancellation" } as const;
    const started = Date.now();
    const status = { kind: combined ? "combined" : job.consumer, attempts: 0 };
    latest = status;
    counts.requests++;
    if (combined) counts.combined++;
    const options: ClassifierOptions = { ...job.options, advisoryScope, onTrace: trace => {
      Object.assign(status, { trace });
    }, onFetchAttempt: () => {
      counts.attempts++;
      status.attempts++;
      job.options.onFetchAttempt?.();
      peer?.options.onFetchAttempt?.();
    } };
    if (combined && peer) {
      const signals = [job.options.signal, peer.options.signal].filter(s => s !== undefined);
      options.signal = AbortSignal.any(signals);
      options.timeoutMs = Math.min(job.options.timeoutMs ?? DEFAULT_CLASSIFIER_TIMEOUT_MS,
        peer.options.timeoutMs ?? DEFAULT_CLASSIFIER_TIMEOUT_MS);
    }
    const result = await job.request(job.registry, combined ?? job.input, options);
    Object.assign(status, {
      elapsedMs: Date.now() - started, outcome: result.ok ? "ok" : result.reason,
      tokens: result.usage?.totalTokens, cost: result.usage?.cost.total,
    });
    return result;
  }

  const unsubscribeStats = pi.events.on("dotfiles:classifier-timing", data => {
    if (data && typeof data === "object") Object.assign(data, { classifier: latest });
  });
  const unsubscribe = pi.events.on(CHANNEL, data => {
    const job = data as Job;
    if (job.result) return;
    const first = pending.get(job.key);
    if (!first) {
      const { promise, resolve } = Promise.withResolvers<ClassifierRequestResult>();
      job.result = promise;
      pending.set(job.key, { ...job, resolve });
      // Both background evaluators submit in setImmediate callbacks. Allow
      // one event-loop turn for the other evaluator, never a network wait.
      setImmediate(() => {
        if (pending.get(job.key)?.resolve !== resolve) return;
        pending.delete(job.key);
        resolve(send(job));
      });
      return;
    }
    if (job.consumer === first.consumer || job.registry !== first.registry ||
        job.options.fetch || first.options.fetch || job.options.signal?.aborted || first.options.signal?.aborted) {
      job.result = send(job);
      return;
    }
    const routing = job.consumer === "routing" ? job : first;
    const skills = job.consumer === "skills" ? job : first;
    const input = combinedInput(routing.input, skills.input);
    if (!input) {
      job.result = send(job);
      return;
    }
    pending.delete(job.key);
    const joint = send(routing, input, skills);
    first.resolve(joint.then(value => partition(value, first)));
    job.result = joint.then(value => partition(value, job));
  });
  pi.on("session_shutdown", event => {
    advisoryScope = { kind: "advisory" };
    if (event.reason === "reload") {
      unsubscribeStats();
      unsubscribe();
    }
  });
  return () => ({ ...counts, latest });
}
