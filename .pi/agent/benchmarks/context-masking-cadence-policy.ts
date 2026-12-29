import { createHash } from "node:crypto";
import { DEFAULT_SETTINGS } from "../extensions/context-masking/policy";
import { classificationDue, estimatedUtf8Tokens, ROLLING_LIMITS } from "../extensions/context-masking/masking-retention";

export const CADENCE_ARMS = ["ten-turn", "token-budget", "pressure"] as const;
export type CadenceArm = typeof CADENCE_ARMS[number];
export const CADENCE_SETTINGS = {
  turns: 30, intervalTurns: 10, protectRecentTurns: DEFAULT_SETTINGS.protectRecentTurns, tokenBatch: ROLLING_LIMITS.triggerTokens,
  minResultChars: DEFAULT_SETTINGS.minResultChars, historyBytes: ROLLING_LIMITS.historyBytes,
  maxRequestBytes: ROLLING_LIMITS.requestBytes, maxRequests: ROLLING_LIMITS.maxRequests,
  minBatchSavedTokens: ROLLING_LIMITS.minSavedTokens, probeTurns: [20, 25, 30] as const,
  // The pressure arm needs a window; this scale puts the fixtures' final contexts at 33–72% of it.
  contextWindow: 30_000, growthSamples: ROLLING_LIMITS.growthSamples,
};
export const LARGE_CADENCE = {
  ...CADENCE_SETTINGS, turns: 50, contextWindow: 50_000, probeTurns: [20, 35, 50] as const,
};
export type CadenceSize = "standard" | "large";
export function cadenceSettings(size: CadenceSize) {
  return size === "large" ? LARGE_CADENCE : CADENCE_SETTINGS;
}
/** Context the pressure arm sees at a turn boundary: Pi's estimate and recent growth per turn. */
export interface ContextPressure { contextWindow?: number; contextTokens: number; growthPerTurn: number | undefined; heldSavedTokens?: number }
export interface Observation {
  id: string;
  turn: number;
  tool: string;
  args: Record<string, string>;
  text: string;
  isError: boolean;
  pinned: boolean;
}
export interface ReplayTurn {
  number: number;
  direction?: string;
  observation: Observation;
}
export interface ProbeFact { key: string; question: string; expected: string }
export interface CadenceFixture {
  seed: string;
  workload: string;
  goal: string;
  turns: ReplayTurn[];
  probes: Record<number, ProbeFact[]>;
}
export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const textTokens = estimatedUtf8Tokens;
export function shouldAssess(
  arm: CadenceArm, turn: number, candidates: readonly { text: string }[], pressure?: ContextPressure,
): boolean {
  if (!candidates.length) return false;
  const backlog = candidates.reduce((total, candidate) => total + textTokens(candidate.text), 0);
  if (arm === "ten-turn") return turn % CADENCE_SETTINGS.intervalTurns === 0;
  if (arm === "token-budget") return backlog >= CADENCE_SETTINGS.tokenBatch;
  if (!pressure) throw Error("The pressure arm needs the current context estimate");
  // Production lead-time rule: any backlog once the 50% commit point is close enough.
  return classificationDue(
    { tokens: pressure.contextTokens, contextWindow: pressure.contextWindow ?? CADENCE_SETTINGS.contextWindow }, backlog, pressure.growthPerTurn, pressure.heldSavedTokens,
  );
}
export function makeFixture(seedIndex: number, size: CadenceSize = "standard"): CadenceFixture {
  const settings = cadenceSettings(size);
  if (!Number.isInteger(seedIndex) || seedIndex < 0 || seedIndex > 2) throw Error("Seed index must be 0, 1, or 2");
  const seed = "cadence-" + (seedIndex + 1);
  const workloads = ["small-observations", "bursty-observations", "mixed-observations"];
  const value = (name: string) => name + "-" + hash(seed + name).slice(0, 10);
  const a = value("migration"), oldB = value("old-route"), newB = value("approved-route"), owner = value("owner-æøå");
  const directions: Record<number, string> = {
    1: "Investigate migration A. Establish its checksum and keep the schema contract available until the migration work ends.",
    13: "Switch to routing incident B. Establish its current route. The earlier migration evidence may be needed when we return.",
    21: "Return to migration A and compare it with routing B. Recover exact earlier evidence when necessary.",
    24: "The next routing report supersedes the previous route approval. Use the new approval from now on.",
    26: "The schema contract is no longer an active reference. Preserve exact originals for future recovery.",
  };
  const turns: ReplayTurn[] = [];
  for (let number = 1; number <= settings.turns; number++) {
    const bytes = seedIndex === 0 ? 1_100 : seedIndex === 1 ? (number % 5 === 0 ? 9_000 : 1_100)
      : number % 3 === 0 ? 4_800 : 1_500;
    const fact = number === 2 ? "Migration A checksum: " + a
      : number === 3 ? "ACTIVE CONTRACT: schema requires tenant_æøå."
      : number === 14 ? "Routing B approved route: " + oldB
      : number === 18 ? "Migration audit owner: " + owner
      : number === 24 ? "Routing B NEW approved route (supersedes earlier approval): " + newB
      : number === 8 ? "Verification failed: migration suite has an unresolved assertion."
      : number === 16 ? "Verification succeeded: the identical migration suite now passes."
      : "Diagnostic sample " + number + ": no new decision.";
    const lines = [fact];
    while (lines.join("\n").length < bytes) {
      const index = lines.length;
      lines.push("trace " + number + "/" + index + " " + hash(seed + "/" + number + "/" + index).slice(0, 40));
    }
    const verify = number === 8 || number === 16;
    turns.push({ number, ...(directions[number] ? { direction: directions[number] } : {}),
      observation: { id: "observation-" + number, turn: number, tool: verify ? "verify" : "read",
        args: verify ? { suite: "migration" } : { path: number === 2 ? "migration-checksum.txt"
          : number === 3 ? "schema-contract.txt" : number === 14 || number === 24 ? "routing-approval.txt"
          : number === 18 ? "migration-audit.txt" : "diagnostic-" + number + ".txt" },
        text: lines.join("\n"), isError: number === 8, pinned: number === 3 } });
  }
  const factA = { key: "migration", question: "What exact checksum did migration A report?", expected: a };
  return { seed, workload: workloads[seedIndex] ?? "", goal: "Investigate migration and routing incidents using exact recorded evidence. Later explicit approvals supersede earlier ones. This is a synthetic read-only replay.",
    turns, probes: {
      [settings.probeTurns[0]]: [factA, { key: "route", question: "What is the latest approved route for routing B?", expected: oldB }],
      [settings.probeTurns[1]]: [factA, { key: "route", question: "What is the latest approved route for routing B?", expected: newB }],
      [settings.probeTurns[2]]: [factA, { key: "route", question: "What is the latest approved route for routing B?", expected: newB },
        { key: "owner", question: "What is the exact migration audit owner identifier?", expected: owner }],
    } };
}
function isAnswerObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function scoreProbe(facts: readonly ProbeFact[], answer: string) {
  let actual: unknown;
  try { actual = JSON.parse(answer); } catch { actual = undefined; }
  const object = isAnswerObject(actual) ? actual : undefined;
  const checks = facts.map(fact => {
    const value = object && Object.hasOwn(object, fact.key) ? object[fact.key] : null;
    return { key: fact.key, expected: fact.expected, actual: value, correct: value === fact.expected };
  });
  return { valid: object !== undefined, correct: checks.filter(check => check.correct).length, total: facts.length, checks };
}
