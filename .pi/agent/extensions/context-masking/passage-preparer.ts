import { Worker } from "node:worker_threads";

interface Prepared {
  length: number;
  passages: { line: number; terms: string }[];
}

// SessionRecall serializes updates. Allow only one bounded prefix in flight,
// and never let a cancelled worker settle a later request.
export class PassagePreparer {
  private worker: Worker | undefined;
  private pending: ((error?: Error, value?: Prepared | null) => void) | undefined;

  private start() {
    // Node's --input-type applies to stdin/eval, not file-backed workers.
    const worker = new Worker(new URL("./passage-worker.mjs", import.meta.url), {
      execArgv: process.execArgv.filter(arg => !arg.startsWith("--input-type=")),
    });
    this.worker = worker;
    worker.on("message", (value: Prepared | null) => {
      if (this.worker === worker) this.pending?.(undefined, value);
    });
    const fail = () => {
      if (this.worker === worker) this.close(new Error("Passage worker failed"));
    };
    worker.on("error", fail);
    worker.on("messageerror", fail);
    worker.on("exit", fail);
    worker.unref();
    return worker;
  }

  prepare(text: string, literal: boolean, signal?: AbortSignal): Promise<Prepared | null> {
    signal?.throwIfAborted();
    if (this.pending) throw new Error("Overlapping passage preparation");
    const worker = this.worker ?? this.start();
    return new Promise((resolve, reject) => {
      const abort = () => this.close(new DOMException("Indexing cancelled", "AbortError"));
      const timeout = setTimeout(() => this.close(new Error("Passage worker timed out")), 10_000);
      this.pending = (error, value) => {
        this.pending = undefined;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        if (error || value === undefined) reject(error ?? new Error("Missing prepared passages"));
        else resolve(value);
      };
      signal?.addEventListener("abort", abort, { once: true });
      try {
        worker.postMessage({ text, literal });
      } catch {
        this.close(new Error("Could not send archive to passage worker"));
      }
    });
  }

  close(error = new Error("Passage worker closed")) {
    const worker = this.worker;
    this.worker = undefined;
    this.pending?.(error);
    if (worker) void worker.terminate().catch(() => {});
  }
}
