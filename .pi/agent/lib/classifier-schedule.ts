import { createHash } from "node:crypto";
import type {
  ClassifierOptions, ClassifierRegistry, ClassifierRequestContext, ClassifierRequestResult,
  ClassifierSettingsContext,
} from "./classifier";

// A modest cold estimate from the advisory agreement benchmark. Observations
// are per model and modality, not persisted or shared between registries.
const INITIAL_MS = 700;
export class AttemptTiming {
  private readonly estimates = new Map<string, number>();

  observe(key: string, durationMs: number) {
    const previous = this.estimates.get(key);
    const sample = Math.max(1, durationMs);
    if (previous === undefined && this.estimates.size >= 32) this.estimates.clear();
    this.estimates.set(key, previous === undefined ? sample : 0.75 * previous + 0.25 * sample);
  }

  allowance(remainingMs: number, keys: string[], primary: boolean) {
    if (keys.length <= 1) return remainingMs;
    // Keep the preferred model's half. Fallbacks get at least a proportional
    // share, with headroom for observed latency and time reserved for the tail.
    if (primary) return Math.max(1, Math.floor(remainingMs / 2));
    const estimates = keys.map(key => this.estimates.get(key) ?? INITIAL_MS);
    const current = estimates[0] ?? INITIAL_MS;
    const share = remainingMs * current / estimates.reduce((total, ms) => total + ms, 0);
    const target = Math.max(share, Math.min(share, current) * 1.25, remainingMs / (2 * keys.length));
    return Math.max(1, Math.floor(Math.min(target, remainingMs * 2 / 3)));
  }
}

type Subscriber = {
  settle: (result: ClassifierRequestResult) => void;
  attempt: (() => void) | undefined;
};
type Flight = {
  key: string;
  transport: ClassifierOptions["fetch"];
  classify: ClassifierRegistry["classify"];
  context: ClassifierSettingsContext | undefined;
  controller: AbortController;
  subscribers: Set<Subscriber>;
};

function identity(input: ClassifierRequestContext, route: unknown, timeoutMs: number) {
  const hash = createHash("sha256");
  // Do not store raw prompt data in the flight table or serialize large images twice.
  hash.update(JSON.stringify([route, timeoutMs, input.state, input.questions]));
  for (const image of input.images ?? []) {
    hash.update(JSON.stringify([image.mimeType, image.data.length]));
    hash.update(image.data);
  }
  return hash.digest("hex");
}

export class InFlightClassifications {
  private readonly active = new Set<Flight>();

  run(
    registry: ClassifierRegistry, context: ClassifierSettingsContext | undefined,
    input: ClassifierRequestContext, route: unknown, timeoutMs: number, options: ClassifierOptions,
    execute: (signal: AbortSignal, attempt: () => void) => Promise<ClassifierRequestResult>,
  ): Promise<ClassifierRequestResult> {
    const key = identity(input, route, timeoutMs);
    const prior = [...this.active].find(flight => flight.key === key &&
      flight.classify === registry.classify && flight.context === context && flight.transport === options.fetch);
    const flight: Flight = prior ?? {
      key, context, transport: options.fetch, classify: registry.classify,
      controller: new AbortController(), subscribers: new Set(),
    };
    const promise = new Promise<ClassifierRequestResult>(resolve => {
      const subscriber: Subscriber = {
        attempt: options.onFetchAttempt,
        settle: result => {
          options.signal?.removeEventListener("abort", cancel);
          resolve(result);
        },
      };
      const cancel = () => {
        if (flight.subscribers.size === 1) {
          // Keep the last caller attached until the aborted operation settles
          // so usage from earlier failed attempts is not lost.
          this.active.delete(flight);
          flight.controller.abort();
          return;
        }
        flight.subscribers.delete(subscriber);
        subscriber.settle({ ok: false, stage: "request", reason: "caller-cancellation" });
      };
      flight.subscribers.add(subscriber);
      options.signal?.addEventListener("abort", cancel, { once: true });
    });
    if (!prior) {
      this.active.add(flight);
      const finish = (result: ClassifierRequestResult) => {
        this.active.delete(flight);
        if (flight.controller.signal.aborted) {
          result = { ok: false, stage: "request", reason: "caller-cancellation",
            ...(result.usage ? { usage: result.usage } : {}) };
        }
        // Only one live consumer accounts for the shared provider usage.
        let first = true;
        for (const subscriber of flight.subscribers) {
          if (first) subscriber.settle(result);
          else {
            const { usage: _usage, ...unbilled } = result;
            subscriber.settle(structuredClone(unbilled));
          }
          first = false;
        }
        flight.subscribers.clear();
      };
      const attempt = () => flight.subscribers.values().next().value?.attempt?.();
      void execute(flight.controller.signal, attempt).then(finish, () =>
        finish({ ok: false, stage: "request", reason: "request-failure" }));
    }
    return promise;
  }
}
