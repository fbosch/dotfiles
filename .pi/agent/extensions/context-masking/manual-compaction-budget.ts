const MANUAL_CLASSIFIER_BUDGET_MS = 5_000;

export class ManualCompactionBudget {
  private blocked = false;

  constructor(private readonly deadline = AbortSignal.timeout(MANUAL_CLASSIFIER_BUDGET_MS)) {}

  get archiveOnly(): boolean {
    return this.blocked || this.deadline.aborted;
  }

  stopClassifier(): void {
    this.blocked = true;
  }

  async classify<T>(request: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    if (this.archiveOnly) throw new Error("Manual classifier budget exhausted");
    const bounded = AbortSignal.any([signal, this.deadline]);
    bounded.throwIfAborted();
    // Do not wait for an upstream request to acknowledge cancellation before archiving locally.
    let abort: (() => void) | undefined;
    try {
      const stopped = new Promise<never>((_, reject) => {
        abort = () => reject(bounded.reason);
        bounded.addEventListener("abort", abort, { once: true });
      });
      return await Promise.race([stopped, Promise.resolve().then(() => {
        bounded.throwIfAborted();
        return request(bounded);
      })]);
    } finally {
      if (abort) bounded.removeEventListener("abort", abort);
    }
  }
}
