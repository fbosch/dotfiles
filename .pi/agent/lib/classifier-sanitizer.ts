import { Worker } from "node:worker_threads";

interface Scan {
  id: number;
  value: string;
  finish: (text?: string, error?: Error) => void;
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
      if (!scan || !reply || typeof reply !== "object" || !("id" in reply) || reply.id !== scan.id ||
          !("text" in reply) || typeof reply.text !== "string") {
        failed();
        return;
      }
      clearTimeout(this.timer);
      this.active = undefined;
      if (!this.queue.size) worker.unref();
      scan.finish(reply.text);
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
      const worker = this.worker ?? this.connect();
      worker.ref();
      // A hung detector must not strand every subsequent request.
      this.timer = setTimeout(() => this.close(), 10_000);
      worker.postMessage({ id: next.id, value: next.value });
      next.value = "";
    } catch {
      this.close();
    }
  }

  sanitize(value: string, signal?: AbortSignal): Promise<{ text: string }> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const scan: Scan = {
        id: ++this.nextId, value,
        finish: (text, error) => {
          signal?.removeEventListener("abort", cancel);
          if (text === undefined) reject(error ?? new Error("Classifier redaction failed"));
          else resolve({ text });
        },
      };
      const cancel = () => {
        // Drop queued work immediately. Drain at most one already-dispatched
        // string without killing another request's detector or reusing its reply.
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
