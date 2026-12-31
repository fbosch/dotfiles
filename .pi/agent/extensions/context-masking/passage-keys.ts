import { createHash } from "node:crypto";

export const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");
// FTS must not reinterpret punctuation, diacritics or query operators. Only
// token fingerprints reach disk, not snippets, source paths or tool arguments.
export const termKey = (term: string) => fingerprint(term).slice(0, 32);

// Repeated log fields share a digest, but raw terms never outlive one archive.
export function archiveTermKeys() {
  const keys = new Map<string, string>();
  return (term: string) => {
    const cached = keys.get(term);
    if (cached !== undefined) return cached;
    const digest = termKey(term);
    keys.set(term, digest);
    return digest;
  };
}
