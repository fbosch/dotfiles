import { identifierLexemes, lexicalTokens, stem, STOP_WORDS } from "../../lib/lexical";

export { lexicalTokens } from "../../lib/lexical";

export interface LexicalQuery {
  /** Stemmed identifier parts and words; coverage and match counts use these. */
  terms: string[];
  /** Whole multi-part identifiers, scored as a bonus so exact matches outrank split ones. */
  compounds: string[];
}
export function lexicalQuery(text: string): LexicalQuery {
  const terms = new Set<string>();
  const compounds = new Set<string>();
  for (const { parts, compound } of identifierLexemes(text)) {
    for (const part of parts) if (!STOP_WORDS.has(part)) terms.add(stem(part));
    if (compound !== undefined) compounds.add(compound);
  }
  return { terms: [...terms], compounds: [...compounds] };
}

export function countTerms(text: string, terms: readonly string[]): number {
  const tokens = new Set(lexicalTokens(text));
  return terms.filter((term) => tokens.has(term)).length;
}

export interface LexicalDocument {
  readonly counts: ReadonlyMap<string, number>;
  readonly length: number;
}

export function lexicalDocument(tokens: readonly string[]): LexicalDocument {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return { counts, length: tokens.length };
}

export function mergeDocuments(documents: readonly LexicalDocument[]): LexicalDocument {
  const counts = new Map<string, number>();
  let length = 0;
  for (const document of documents) {
    length += document.length;
    for (const [token, count] of document.counts)
      counts.set(token, (counts.get(token) ?? 0) + count);
  }
  return { counts, length };
}

const K1 = 1.2;
const B = 0.75;

/** Okapi BM25 with document frequencies taken over archive segments. */
export class Bm25Corpus {
  private readonly frequency = new Map<string, number>();
  private size = 0;
  private totalLength = 0;

  constructor(
    documents: readonly LexicalDocument[],
    private readonly terms?: ReadonlySet<string>,
  ) {
    for (const document of documents) this.add(document);
  }

  // A verified FTS miss contributes to document count and length but not to
  // document frequency for any term in the current query.
  addUnmatched(count: number, length: number): void {
    this.size += count;
    this.totalLength += length;
  }

  add(document: LexicalDocument): void {
    this.size++;
    this.totalLength += document.length;
    for (const token of document.counts.keys()) {
      if (!this.terms || this.terms.has(token))
        this.frequency.set(token, (this.frequency.get(token) ?? 0) + 1);
    }
  }

  private get averageLength(): number {
    return this.size === 0 ? 1 : Math.max(1, this.totalLength / this.size);
  }

  idf(term: string): number {
    const count = this.frequency.get(term) ?? 0;
    return Math.log(1 + (this.size - count + 0.5) / (count + 0.5));
  }

  /** `averageSpan` scales the average length when scoring windows of several segments. */
  score(document: LexicalDocument, query: LexicalQuery, averageSpan = 1): number {
    const norm = K1 * (1 - B + (B * document.length) / (this.averageLength * averageSpan));
    let score = 0;
    for (const term of [...query.terms, ...query.compounds]) {
      const count = document.counts.get(term) ?? 0;
      if (count > 0) score += (this.idf(term) * count * (K1 + 1)) / (count + norm);
    }
    return score;
  }
}
