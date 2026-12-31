import type { MaskedItem } from "./evidence-archive";
import type { PassageStore } from "./passage-store";
import { type LexicalDocument, lexicalDocument, lexicalTokens } from "./recall-lexical";

interface Segment {
  text: string;
  line: number;
}

interface IndexedText {
  text: string;
  literal: boolean;
  segments: Segment[];
  documents: LexicalDocument[];
  weight: number;
}

// Account for segment objects, token maps and decoded text, not just file bytes.
// The weight is a cache budget, not an exact measurement of JS heap usage.
const MAX_WEIGHT = 16 * 1024 * 1024;
const MAX_ENTRIES = 2048;

export class RecallIndex {
  private readonly entries = new Map<string, IndexedText>();
  private weight = 0;

  constructor(private readonly store?: PassageStore) {}

  unmatched(terms: ReadonlySet<string>, root?: string) {
    try {
      return this.store?.unmatched(terms, root);
    } catch {
      // A busy or unavailable SQLite cache must never suppress evidence.
      return undefined;
    }
  }

  // A path is only a lookup key. Both passes must read through readSavedArtifact
  // before calling this method, even for an unchanged content-addressed file.
  prepare(item: MaskedItem, text: string, split: (text: string, literal: boolean) => Segment[]) {
    const literal = item.toolName === "compaction:calls";
    const prior = this.entries.get(item.path);
    if (prior) {
      this.entries.delete(item.path);
      if (prior.text === text && prior.literal === literal) {
        this.entries.set(item.path, prior);
        return prior;
      }
      this.weight -= prior.weight;
    }
    const segments = split(text, literal);
    const documents = segments.map(segment => lexicalDocument(lexicalTokens(segment.text)));
    const weight = 256 + item.path.length * 2 + text.length * 2 +
      segments.reduce((sum, segment) => sum + 256 + 2 * segment.text.length, 0) +
      documents.reduce((sum, doc) => sum + doc.counts.size * 96 + doc.length * 8, 0);
    const entry = { text, literal, segments, documents, weight };
    if (weight > MAX_WEIGHT) return entry;
    while (this.weight + weight > MAX_WEIGHT || this.entries.size >= MAX_ENTRIES) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.weight -= oldest[1].weight;
    }
    this.entries.set(item.path, entry);
    this.weight += weight;
    return entry;
  }
}

// Keep I/O bounded and yield in branch order, regardless of completion order.
// This preserves recency ties and the order in which the candidate pool is pruned.
export async function* readInOrder<T>(
  items: readonly MaskedItem[],
  load: (item: MaskedItem) => Promise<T | undefined>,
  width: number,
  signal?: AbortSignal,
) {
  for (let start = 0; start < items.length; start += width) {
    signal?.throwIfAborted();
    const batch = items.slice(start, start + width);
    const reads = await Promise.all(batch.map(load));
    for (const [i, item] of batch.entries()) {
      signal?.throwIfAborted();
      const read = reads[i];
      if (read !== undefined) yield { item, read };
    }
  }
}
