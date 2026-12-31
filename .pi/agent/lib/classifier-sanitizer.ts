import { Worker } from "node:worker_threads";

export interface ScanTiming {
  queueMs: number;
  detectorMs: number;
  overheadMs: number;
  messages: number;
  worker?: { runtime: string; threadId: number; patch: string; version?: string; path?: string; sha256?: string };
  batch?: number;
  cpuMs?: number | null;
  inputChars?: number;
  maxStringChars?: number;
}

interface Scan {
  id: number;
  values: readonly string[];
  count: number;
  cancelled: Int32Array;
  queued: number;
  sent: number;
  timing?: ScanTiming;
  finish: (texts?: string[], error?: Error) => void;
}

function startWorker() {
  return new Worker(new URL("./classifier-sanitizer-worker.mjs", import.meta.url), {
    // A file-backed worker cannot inherit the CLI's stdin/eval input type.
    execArgv: process.execArgv.filter(arg => !arg.startsWith("--input-type=")),
    env: {},
  });
}

export class ClassifierSanitizer {
  private worker: Worker | undefined;
  private active: Scan | undefined;
  private readonly queue = new Set<Scan>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nextId = 0;

  constructor(private readonly start = startWorker) {}

  private connect() {
    const worker = this.start();
    this.worker = worker;
    const failed = () => {
      if (worker === this.worker) this.close();
    };
    worker.on("error", failed);
    worker.on("messageerror", failed);
    worker.on("exit", failed);
    worker.on("message", (reply: unknown) => {
      if (worker !== this.worker) return;
      const scan = this.active;
      if (!scan || !reply || typeof reply !== "object" || !("id" in reply) || reply.id !== scan.id) {
        failed();
        return;
      }
      clearTimeout(this.timer);
      this.active = undefined;
      if (!this.queue.size) worker.unref();
      if (Atomics.load(scan.cancelled, 0)) {
        this.pump();
        return;
      }
      if (!("texts" in reply) || !Array.isArray(reply.texts) || reply.texts.length !== scan.count ||
          !("detectorMs" in reply) || typeof reply.detectorMs !== "number" ||
          !Number.isFinite(reply.detectorMs) || reply.detectorMs < 0 ||
          Array.from(reply.texts).some(text => typeof text !== "string")) {
        scan.finish();
        failed();
        return;
      }
      if (scan.timing) {
        scan.timing.detectorMs += reply.detectorMs;
        scan.timing.overheadMs += Math.max(0, performance.now() - scan.sent - reply.detectorMs);
        if ("batch" in reply && typeof reply.batch === "number") scan.timing.batch = reply.batch;
        if ("worker" in reply && reply.worker && typeof reply.worker === "object") {
          const info = reply.worker;
          if ("runtime" in info && typeof info.runtime === "string" &&
              "threadId" in info && typeof info.threadId === "number" &&
              "patch" in info && typeof info.patch === "string") {
            scan.timing.worker = {
              runtime: info.runtime, threadId: info.threadId, patch: info.patch,
              ...("version" in info && typeof info.version === "string" ? { version: info.version } : {}),
              ...("sha256" in info && typeof info.sha256 === "string" ? { sha256: info.sha256 } : {}),
              ...("path" in info && typeof info.path === "string" ? { path: info.path } : {}),
            };
          }
        }
        const cpu = "cpuMs" in reply ? reply.cpuMs : null;
        scan.timing.cpuMs = typeof cpu === "number" && Number.isFinite(cpu) && scan.timing.cpuMs !== null
          ? (scan.timing.cpuMs ?? 0) + cpu : null;
      }
      scan.finish(reply.texts);
      this.pump();
    });
    return worker;
  }

  private pump() {
    if (this.active) return;
    const next = this.queue.values().next().value;
    if (!next) return;
    this.queue.delete(next);
    this.active = next;
    try {
      next.sent = performance.now();
      if (next.timing) {
        next.timing.queueMs += next.sent - next.queued;
        next.timing.messages++;
        for (const value of next.values) {
          next.timing.inputChars = (next.timing.inputChars ?? 0) + value.length;
          next.timing.maxStringChars = Math.max(next.timing.maxStringChars ?? 0, value.length);
        }
      }
      const worker = this.worker ?? this.connect();
      worker.ref();
      // A hung detector must not strand every subsequent request.
      this.timer = setTimeout(() => this.close(), 10_000);
      worker.postMessage({ id: next.id, values: next.values, cancelled: next.cancelled, measure: Boolean(next.timing) });
      next.values = [];
    } catch {
      this.close();
    }
  }

  async sanitize(value: string, signal?: AbortSignal): Promise<{ text: string }> {
    const [text] = await this.sanitizeBatch([value], signal);
    if (text === undefined) throw new Error("Missing redaction result");
    return { text };
  }

  sanitizeBatch(values: readonly string[], signal?: AbortSignal, timing?: ScanTiming): Promise<string[]> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (!values.length) return resolve([]);
      const scan: Scan = {
        id: ++this.nextId, values: [...values], count: values.length,
        cancelled: new Int32Array(new SharedArrayBuffer(4)), queued: performance.now(), sent: 0,
        ...(timing ? { timing } : {}),
        finish: (text, error) => {
          signal?.removeEventListener("abort", cancel);
          if (text === undefined) reject(error ?? new Error("Classifier redaction failed"));
          else resolve(text);
        },
      };
      const cancel = () => {
        // A shared flag lets the worker stop between strings even while
        // detector microtasks prevent it from processing another message.
        Atomics.store(scan.cancelled, 0, 1);
        this.queue.delete(scan);
        scan.finish(undefined, new DOMException("Classifier scan cancelled", "AbortError"));
      };
      signal?.addEventListener("abort", cancel, { once: true });
      this.queue.add(scan);
      this.pump();
    });
  }

  close() {
    const worker = this.worker;
    this.worker = undefined;
    clearTimeout(this.timer);
    this.active?.finish();
    this.active = undefined;
    for (const scan of this.queue) scan.finish();
    this.queue.clear();
    if (worker) void worker.terminate().catch(() => {});
  }
}

const detector = new ClassifierSanitizer();

export function getClassifierSanitizer() {
  return detector;
}

export function closeClassifierSanitizer() {
  detector.close();
}

export async function warmClassifierSanitizer() {
  await detector.sanitize("Check the requested workflow and its prerequisites.");
}
