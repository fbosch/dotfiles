import { monitorEventLoopDelay } from "node:perf_hooks";
import type { ScanTiming } from "./classifier-sanitizer";

type Phase = "providerSetup" | "network" | "response";

export interface AttemptTrace {
  provider: string;
  model: string;
  startMs: number;
  allowanceMs: number;
  elapsedMs: number;

  providerSetupMs: number;
  networkMs: number;
  responseMs: number;
  lastPhase: Phase;
  dispatched: boolean;
  httpStatus?: number;
  outcome: string;
}

export interface ClassifierTrace {
  budgetMs: number;
  preparationMs: number;
  sanitizeMs: number;
  stringsScanned: number;
  staticCacheHits: number;
  sanitizerWorker: ScanTiming;
  eventLoopDelayMs: number;
  overrunMs: number;
  attempts: AttemptTrace[];
  skipped: { provider: string; model: string; reason: "cooldown" | "unavailable" }[];
}

// Keep diagnostics strictly structural. Never retain prompts, URLs, credentials,
// response bodies, or raw provider errors in the session status.
export function startTrace(budgetMs: number, start: number) {
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  const data: ClassifierTrace = {
    budgetMs, preparationMs: 0, sanitizeMs: 0, eventLoopDelayMs: 0, overrunMs: 0,
    stringsScanned: 0, staticCacheHits: 0, attempts: [], skipped: [],
    sanitizerWorker: { queueMs: 0, detectorMs: 0, overheadMs: 0, messages: 0 },
  };
  return {
    data,
    begin(provider: string, model: string, started: number, allowance: number) {
      const row: AttemptTrace = {
        provider, model, startMs: Math.round(started - start), allowanceMs: Math.round(allowance),
        elapsedMs: 0, providerSetupMs: 0, networkMs: 0, responseMs: 0,
        lastPhase: "providerSetup", dispatched: false, outcome: "pending",
      };
      data.attempts.push(row);
      let since = started;
      const mark = (phase: Phase) => {
        if (row.outcome !== "pending") return;
        const now = performance.now();
        row[`${row.lastPhase}Ms`] += Math.round(now - since);
        row.lastPhase = phase;
        since = now;
      };
      return {
        mark,
        dispatch() {
          mark("network");
          row.dispatched = true;
        },
        finish(outcome: string, status?: number) {
          mark(row.lastPhase);
          row.elapsedMs = Math.round(since - started);
          row.outcome = outcome;
          if (status !== undefined) row.httpStatus = status;
        },
      };
    },
    finish() {
      lag.disable();
      data.overrunMs = Math.max(0, Math.round(performance.now() - start - budgetMs));
      // The histogram measures timer spacing, including its 10 ms resolution.
      data.eventLoopDelayMs = Math.max(0, Math.round(lag.max / 1e6 - 10));
    },
  };
}
