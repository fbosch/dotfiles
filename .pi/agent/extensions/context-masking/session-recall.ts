import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { recallableTextArchiveRecords } from "./evidence-archive";
import { PassageStore } from "./passage-store";
import { RecallIndex } from "./recall-index";

/** Each instance owns one session branch. Old work never publishes into the next branch. */
export class SessionRecall {
  private readonly controller = new AbortController();
  private store: PassageStore | undefined;
  private memory = new RecallIndex();
  private readonly indexed = new Set<string>();
  private latestCatalog?: string;
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly root: string, private readonly sessionId: string) {}

  index() { return this.memory; }

  observe(branch: readonly SessionEntry[]) {
    const { signal } = this.controller;
    if (signal.aborted) return this.pending;
    let catalog: string | undefined;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry?.type === "custom" && entry.customType === "context-masking") {
        catalog = entry.id;
        break;
      }
    }
    if (!catalog || catalog === this.latestCatalog) return this.pending;
    this.latestCatalog = catalog;
    // Inspect committed records only. Never hold a SQLite transaction across
    // file reads or make prompt delivery depend on the background build.
    this.pending = this.pending.then(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (signal.aborted || this.latestCatalog !== catalog) return;
      const items = recallableTextArchiveRecords(branch).filter(item => !this.indexed.has(item.entryId));
      if (!items.length) return;
      if (!this.store) {
        const store = await PassageStore.open(this.root, this.sessionId);
        if (signal.aborted) {
          store.close();
          return;
        }
        this.store = store;
        this.memory = new RecallIndex(store);
      }
      await this.store.update(this.root, items, signal);
      for (const item of items) this.indexed.add(item.entryId);
    }).catch(() => {
      // The cache is optional. Failed opens, locks and missing FTS5 leave
      // authoritative file reads intact. Retry on the next committed catalog.
      if (signal.aborted) return;
      this.memory = new RecallIndex();
      this.indexed.clear();
      this.store?.close();
      this.store = undefined;
    });
    return this.pending;
  }

  close() {
    this.controller.abort();
    this.store?.close();
    this.store = undefined;
    this.memory = new RecallIndex();
    this.indexed.clear();
  }
}

export function registerSessionRecall(
  pi: Pick<ExtensionAPI, "on">,
  root: () => string,
  enabled: (ctx: ExtensionContext) => boolean,
) {
  let session: SessionRecall | undefined;
  let fallback = new RecallIndex();
  const reset = () => {
    fallback = new RecallIndex();
    session?.close();
    session = undefined;
  };
  const start = (_event: unknown, ctx: ExtensionContext) => {
    reset();
    if (!enabled(ctx)) return;
    session = new SessionRecall(root(), ctx.sessionManager.getSessionId());
    void session.observe(ctx.sessionManager.getBranch());
  };
  pi.on("session_start", start);
  pi.on("session_tree", start);
  pi.on("session_compact", start);
  pi.on("session_shutdown", reset);
  const observe = (_event: unknown, ctx: ExtensionContext) => {
    if (session) void session.observe(ctx.sessionManager.getBranch());
  };
  pi.on("context", observe);
  pi.on("agent_end", observe);
  return { index: () => session?.index() ?? fallback };
}
