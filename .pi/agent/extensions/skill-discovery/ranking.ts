import type { DiscoveryMatch } from "../../lib/discovery-ranking";
import type { SkillCandidate } from "./selection";

function tokens(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function searchSkillsBm25(
  skills: readonly SkillCandidate[],
  query: string,
  limit = 3,
): DiscoveryMatch[] {
  const terms = [...new Set(tokens(query))];
  if (terms.length === 0 || skills.length === 0) return [];
  const documents = skills.map((skill) => [
    ...tokens(skill.name),
    ...tokens(skill.description),
    ...tokens(skill.description),
  ]);
  const averageLength =
    documents.reduce((sum, document) => sum + document.length, 0) / documents.length;
  const containingCounts = new Map<string, number>();
  for (const document of documents) {
    for (const word of new Set(document)) containingCounts.set(word, (containingCounts.get(word) ?? 0) + 1);
  }
  const matches = terms.filter(term => containingCounts.has(term));
  return skills
    .map((skill, index) => {
      const document = documents[index] ?? [];
      const score = matches.reduce((total, term) => {
        const frequency = document.filter((word) => word === term).length;
        if (frequency === 0) return total;
        const containing = containingCounts.get(term) ?? 0;
        const idf = Math.log(1 + (documents.length - containing + 0.5) / (containing + 0.5));
        return (
          total +
          (idf * frequency * 2.5) /
            (frequency + 1.5 * (0.25 + (0.75 * document.length) / averageLength))
        );
      }, 0);
      return { name: skill.name, score };
    })
    .filter((match) => match.score > 0)
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
    .slice(0, limit);
}

// Five routing questions and the skill abstention leave ten relevance slots.
export function shortlist(prompt: string, candidates: SkillCandidate[]) {
  if (candidates.length <= 10) return candidates;
  const ranked = searchSkillsBm25(candidates, prompt, 10);
  if (!ranked.length) return candidates;
  const names = new Set(ranked.map(hit => hit.name));
  return candidates.filter(candidate => names.has(candidate.name));
}
