import type { ClassifierAnswer, ClassifierContext, Usage } from "@earendil-works/pi-ai";
import {
  type BeforeAgentStartEvent,
  type ExtensionAPI,
  type ExtensionContext,
  parseSkillBlock,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  type ClassifierFailure,
  type ClassifierFetch,
  type ClassifierRegistry,
  requestClassifier,
} from "../../lib/classifier";
import { type EvaluateAdvisory, isAcknowledgement, withinAdvisoryBudget } from "../shared/prompt-advisory";
import { advisoryRequester } from "../shared/advisory-batch";
import { fullSkillCatalog } from "../shared/skill-prompt";
import { shortlist } from "./ranking";
import { configuredSkillVisibility } from "../shared/skill-visibility";
import {
  admitSkillAdvisories,
  MAX_SKILL_ADVISORY_CHARS,
  readSkillAdvisoryState,
  SKILL_ADVISORY_MESSAGE,
  SKILL_RECOMMENDATIONS_ENTRY,
  type SkillAdvisoryRecord,
  skillAdvisoryStatus,
} from "./advisory-state";
import {
  configuredSkillSelection,
  DEFAULT_SKILL_SELECTION_CONFIG,
  type SkillSelectionConfig,
} from "./selection-config";

export type { SkillSelectionConfig } from "./selection-config";
export { DEFAULT_SKILL_SELECTION_CONFIG, resolveSkillSelectionConfig } from "./selection-config";

const MAX_CATALOG_SKILLS = 96;
const MAX_REQUEST_CHARS = 12_000;
const MAX_DESCRIPTION_CHARS = 400;
const SKILL_RECOMMENDATIONS_START = "<skill_recommendations>";
const NO_MATCH_QUESTION = "none_relevant";

export interface SkillCandidate {
  readonly name: string;
  readonly description: string;
}

export interface SkillRecommendation {
  readonly name: string;
  readonly score: number;
}

export interface SkillSelectionUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface SkillSelectionResult {
  readonly recommendations: readonly SkillRecommendation[];
  readonly scores: ReadonlyMap<string, number>;
  readonly noMatchScore: number;
  readonly usage?: SkillSelectionUsage;
}

export type SkillSelectionFailure =
  | {
      readonly kind: "classifier-failure";
      readonly provider?: ClassifierFailure["provider"];
      readonly stage: ClassifierFailure["stage"];
      readonly reason: ClassifierFailure["reason"];
      readonly httpStatus?: number;
      readonly retryAfterMs?: number;
      readonly usage?: Usage;
    }
  | {
      readonly kind: "invalid-evaluation-response";
      readonly stage: "evaluation";
      readonly reason: "invalid-evaluation-response";
    };

export type SkillSelectionAttempt =
  | { readonly ok: true; readonly value: SkillSelectionResult }
  | { readonly ok: false; readonly failure: SkillSelectionFailure };

export interface SkillSelectionRequestOptions {
  readonly modelRegistry: ClassifierRegistry;
  readonly request?: typeof requestClassifier;
  readonly fetch?: ClassifierFetch;
  readonly signal?: AbortSignal;
  readonly onFetchAttempt?: () => void;
}

function compactDescription(description: string): string {
  const compacted = description.replace(/\s+/g, " ").trim();
  if (compacted.length <= MAX_DESCRIPTION_CHARS) return compacted;
  return `${compacted.slice(0, MAX_DESCRIPTION_CHARS - 1).trimEnd()}…`;
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeCandidates(candidates: readonly SkillCandidate[]): SkillCandidate[] {
  const normalized = [...candidates].sort((left, right) => compareNames(left.name, right.name));
  return normalized.some((candidate, index) => candidate.name === normalized[index - 1]?.name)
    ? []
    : normalized;
}

function skillCandidates(skills: readonly Skill[]): SkillCandidate[] {
  return normalizeCandidates(
    skills.map((skill) => ({
      name: skill.name,
      description: compactDescription(skill.description),
    })),
  );
}

function relevanceQuestion(candidate: SkillCandidate): ClassifierContext["questions"][string] {
  return {
    type: "bool",
    instructions: `Does the supplied request or current-activity snapshot contain concrete evidence that the specific workflow described by ${candidate.name} applies now? ${candidate.description}`,
    criteria: {
      true: "The described trigger or workflow applies to the requested action or evidenced remaining work, with its required context established.",
      false:
        "Only broad topic overlap, hypothetical future usefulness, or missing workflow prerequisites. A generic status check or continuation request is not evidence of a specialized workflow unless the supplied state identifies it. Completed tools alone do not establish intent to perform that workflow next.",
    },
  };
}

function createQuestions(
  candidates: readonly SkillCandidate[],
): Record<string, ClassifierContext["questions"][string]> {
  return {
    ...Object.fromEntries(
      candidates.map((candidate, index) => [`skill_${index}`, relevanceQuestion(candidate)]),
    ),
    [NO_MATCH_QUESTION]: {
      type: "bool",
      instructions:
        "Does the supplied request or current-activity snapshot lack concrete evidence for every listed skill's specific workflow?",
      criteria: {
        true: "No listed skill's described trigger or workflow applies now with its required context established; broad topic overlap or hypothetical usefulness is insufficient.",
        false:
          "At least one listed skill's described trigger or workflow applies to the requested action or evidenced remaining work, with its required context established.",
      },
    },
  };
}

export function createSkillSelectionRequest(
  prompt: string,
  candidates: readonly SkillCandidate[],
): ClassifierContext | undefined {
  const request = prompt.trim();
  const normalizedCandidates = normalizeCandidates(candidates);
  if (request.length === 0 || request.length > MAX_REQUEST_CHARS) return undefined;
  if (normalizedCandidates.length === 0 || normalizedCandidates.length > MAX_CATALOG_SKILLS) {
    return undefined;
  }

  return {
    state: {
      request,
      skills: normalizedCandidates.map((candidate, index) => ({
        id: `skill_${index}`,
        name: candidate.name,
        description: candidate.description,
      })),
    },
    questions: createQuestions(normalizedCandidates),
  };
}

function usageFromClassifier(usage: Usage | undefined): SkillSelectionUsage | undefined {
  if (usage === undefined) return undefined;
  return { inputTokens: usage.input, outputTokens: usage.output };
}

export function recommendSkillsFromScores(
  candidates: readonly SkillCandidate[],
  scores: ReadonlyMap<string, number>,
  noMatchScore: number,
  config: Pick<
    SkillSelectionConfig,
    "threshold" | "maxRecommendations"
  > = DEFAULT_SKILL_SELECTION_CONFIG,
): SkillRecommendation[] {
  if (noMatchScore >= config.threshold) return [];

  return candidates
    .map((candidate) => ({ name: candidate.name, score: scores.get(candidate.name) ?? 0 }))
    .filter(({ score }) => score >= config.threshold)
    .sort((left, right) => right.score - left.score || compareNames(left.name, right.name))
    .slice(0, config.maxRecommendations);
}

export function parseSkillSelectionResponse(
  answers: Record<string, ClassifierAnswer>,
  candidates: readonly SkillCandidate[],
  config: Pick<
    SkillSelectionConfig,
    "threshold" | "maxRecommendations"
  > = DEFAULT_SKILL_SELECTION_CONFIG,
): SkillSelectionResult | undefined {
  const expectedIds = [
    ...candidates.map((_candidate, index) => `skill_${index}`),
    NO_MATCH_QUESTION,
  ];
  const answerIds = Object.keys(answers);
  if (
    answerIds.length !== expectedIds.length ||
    answerIds.some((id) => expectedIds.includes(id) === false)
  ) {
    return undefined;
  }

  const scores = new Map<string, number>();
  for (const [index, candidate] of candidates.entries()) {
    const answer = answers[`skill_${index}`];
    if (answer?.type !== "bool") return undefined;
    const score = answer.probability;
    if (typeof score !== "number" || Number.isFinite(score) === false || score < 0 || score > 1) {
      return undefined;
    }
    scores.set(candidate.name, score);
  }

  const noMatchAnswer = answers[NO_MATCH_QUESTION];
  if (noMatchAnswer?.type !== "bool") return undefined;
  const noMatchScore = noMatchAnswer.probability;
  if (
    typeof noMatchScore !== "number" ||
    Number.isFinite(noMatchScore) === false ||
    noMatchScore < 0 ||
    noMatchScore > 1
  ) {
    return undefined;
  }

  const recommendations = recommendSkillsFromScores(candidates, scores, noMatchScore, config);

  return { recommendations, scores, noMatchScore };
}

export function parseSkillSelectionResponseDetailed(
  answers: Record<string, ClassifierAnswer>,
  candidates: readonly SkillCandidate[],
  config: Pick<
    SkillSelectionConfig,
    "threshold" | "maxRecommendations"
  > = DEFAULT_SKILL_SELECTION_CONFIG,
): SkillSelectionAttempt {
  const result = parseSkillSelectionResponse(answers, candidates, config);
  return result === undefined
    ? {
        ok: false,
        failure: {
          kind: "invalid-evaluation-response",
          stage: "evaluation",
          reason: "invalid-evaluation-response",
        },
      }
    : { ok: true, value: result };
}

export async function selectSkillsWithClassifierDetailed(
  prompt: string,
  candidates: readonly SkillCandidate[],
  config: Pick<SkillSelectionConfig, "threshold" | "maxRecommendations" | "timeoutMs">,
  options: SkillSelectionRequestOptions,
): Promise<SkillSelectionAttempt> {
  const normalizedCandidates = normalizeCandidates(candidates);
  const request = createSkillSelectionRequest(prompt, normalizedCandidates);
  if (request === undefined) {
    return {
      ok: false,
      failure: {
        kind: "invalid-evaluation-response",
        stage: "evaluation",
        reason: "invalid-evaluation-response",
      },
    };
  }

  const classifier = await (options.request ?? requestClassifier)(options.modelRegistry, request, {
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.onFetchAttempt === undefined ? {} : { onFetchAttempt: options.onFetchAttempt }),
    timeoutMs: config.timeoutMs,
  });
  if (!classifier.ok) {
    return {
      ok: false,
      failure: {
        kind: "classifier-failure",
        ...(classifier.provider === undefined ? {} : { provider: classifier.provider }),
        stage: classifier.stage,
        reason: classifier.reason,
        ...(classifier.httpStatus === undefined ? {} : { httpStatus: classifier.httpStatus }),
        ...(classifier.retryAfterMs === undefined ? {} : { retryAfterMs: classifier.retryAfterMs }),
        ...(classifier.usage === undefined ? {} : { usage: classifier.usage }),
      },
    };
  }

  const result = parseSkillSelectionResponse(
    classifier.value.answers,
    normalizedCandidates,
    config,
  );
  if (result === undefined) {
    return {
      ok: false,
      failure: {
        kind: "invalid-evaluation-response",
        stage: "evaluation",
        reason: "invalid-evaluation-response",
      },
    };
  }
  const usage = usageFromClassifier(classifier.usage);
  return { ok: true, value: usage === undefined ? result : { ...result, usage } };
}

export async function selectSkillsWithClassifier(
  prompt: string,
  candidates: readonly SkillCandidate[],
  config: Pick<SkillSelectionConfig, "threshold" | "maxRecommendations" | "timeoutMs">,
  options: SkillSelectionRequestOptions,
): Promise<SkillSelectionResult | undefined> {
  const attempt = await selectSkillsWithClassifierDetailed(prompt, candidates, config, options);
  return attempt.ok ? attempt.value : undefined;
}

function isExplicitSkillInvocation(prompt: string): boolean {
  const trimmed = prompt.trim();
  return trimmed.startsWith("/skill:") || parseSkillBlock(trimmed) !== null;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function formatSkillRecommendations(records: readonly SkillAdvisoryRecord[]): string {
  if (records.length === 0) return "";

  const lines = records.map(
    ({ name, path, description }) =>
      `  <skill name="${escapeXml(name)}" location="${escapeXml(path)}" description="${escapeXml(description)}" />`,
  );
  return [
    "These are advisory recommendations, not skill loads or new mandatory rules.",
    ...lines,
    "Read the listed SKILL.md before following a skill. Keep the complete skill catalog and all existing instructions authoritative.",
  ].join("\n");
}

function recommendationRecords(
  recommendations: readonly SkillRecommendation[],
  candidates: readonly SkillCandidate[],
  skills: readonly Skill[],
): SkillAdvisoryRecord[] {
  const descriptions = new Map(candidates.map(({ name, description }) => [name, description]));
  const paths = new Map(skills.map((skill) => [skill.name, skill.filePath]));
  return recommendations.flatMap(({ name }) => {
    const path = paths.get(name);
    const description = descriptions.get(name);
    return path === undefined || description === undefined ? [] : [{ name, path, description }];
  });
}

function candidateAdvisories(
  candidates: readonly SkillCandidate[],
  skills: readonly Skill[],
): SkillAdvisoryRecord[] {
  const paths = new Map(skills.map((skill) => [skill.name, skill.filePath]));
  return candidates.flatMap(({ name, description }) => {
    const path = paths.get(name);
    return path === undefined ? [] : [{ name, path, description }];
  });
}

export interface SkillSelectionStatus {
  readonly enabled: boolean;
  readonly eventCount: number;
  readonly state: "idle" | "skipped" | "evaluating" | "completed" | "failed" | "cancelled";
  readonly reason?: string;
  readonly candidateCount?: number;
  readonly recommended?: string[];
  readonly elapsedMs?: number;
  readonly fetchAttempted: boolean;
  readonly failureProvider?: ClassifierFailure["provider"];
  readonly failureStage?: ClassifierFailure["stage"] | "evaluation";
  readonly httpStatus?: number;
}

interface SkillSelectionExtensionDependencies {
  selectSkillsDetailed?: typeof selectSkillsWithClassifierDetailed;
  getConfig?: (context: ExtensionContext) => SkillSelectionConfig;
  getVisibility?: typeof configuredSkillVisibility;
  fetch?: ClassifierFetch;
  now?: () => number;
}

export function createSkillSelectionExtension(
  dependencies: SkillSelectionExtensionDependencies = {},
): (pi: ExtensionAPI) => EvaluateAdvisory {
  const selectSkillsDetailed =
    dependencies.selectSkillsDetailed ?? selectSkillsWithClassifierDetailed;
  const getConfig = dependencies.getConfig ?? configuredSkillSelection;
  const getVisibility = dependencies.getVisibility ?? configuredSkillVisibility;
  const now = dependencies.now ?? Date.now;
  let status: SkillSelectionStatus = {
    enabled: false,
    eventCount: 0,
    state: "idle",
    fetchAttempted: false,
  };

  return (pi) => {
    let request: AbortController | undefined;
    const reset = () => {
      request?.abort();
      request = undefined;
    };
    pi.on("session_start", () => {
      reset();
      status = { enabled: false, state: "idle", eventCount: 0, fetchAttempted: false };
    });
    pi.on("session_tree", reset);
    const unsubscribe = pi.events.on("dotfiles:skill-selection-status", data => {
      if (data && typeof data === "object") Object.assign(data, { selection: status });
    });
    pi.on("session_shutdown", event => {
      reset();
      if (event.reason === "reload") unsubscribe();
    });
    pi.registerEntryRenderer<{ skills: string[] }>(
      SKILL_RECOMMENDATIONS_ENTRY,
      (entry, _options, theme) => {
        if (
          !entry.data ||
          !Array.isArray(entry.data.skills) ||
          entry.data.skills.some((name) => typeof name !== "string")
        )
          return;
        return new Text(
          theme.fg("dim", `Recommended skills: ${entry.data.skills.join(", ")}`),
          0,
          0,
        );
      },
    );
    pi.registerCommand("classifier-status", {
      description: "Show the latest advisory skill-selection lifecycle status",
      handler: async (_args, context) => {
        const advisory = readSkillAdvisoryState(context.sessionManager, [], context.cwd);
        context.ui.notify(
          JSON.stringify({
            ...status,
            advisory: skillAdvisoryStatus(advisory),
          }),
          "info",
        );
      },
    });

    return async (event: BeforeAgentStartEvent, context, runSignal = context.signal) => {
      reset();
      const eventCount = status.eventCount + 1;
      const skip = (reason: string, enabled = status.enabled) => {
        status = { enabled, eventCount, state: "skipped", reason, fetchAttempted: false };
        return undefined;
      };

      // Custom-message starts have no user goal for skill selection.
      if ("messageType" in event && event.messageType === "custom") return skip("custom-message");
      if (event.images !== undefined && event.images.length > 0) return skip("images");
      if (isAcknowledgement(event.prompt)) return skip("acknowledgement");
      const startedAt = now();
      if (isExplicitSkillInvocation(event.prompt)) return skip("explicit-skill");
      if (event.systemPrompt.includes(SKILL_RECOMMENDATIONS_START)) {
        return skip("recommendation-marker");
      }

      const skills = fullSkillCatalog(pi.events, event.systemPromptOptions);
      let config: SkillSelectionConfig;
      let eligibleSkills: readonly Skill[];
      try {
        config = getConfig(context);
        if (!config.enabled) return skip("disabled", false);
        eligibleSkills = getVisibility(context, skills, event.systemPrompt).recommendableSkills;
      } catch {
        return skip("config-error", false);
      }

      const allCandidates = skillCandidates(eligibleSkills);
      if (allCandidates.length === 0) return skip("no-candidates", true);
      if (allCandidates.length > MAX_CATALOG_SKILLS) return skip("too-many-candidates", true);

      let branchState: ReturnType<typeof readSkillAdvisoryState>;
      try {
        branchState = readSkillAdvisoryState(context.sessionManager, skills, context.cwd);
      } catch {
        return skip("session-state-error", true);
      }
      if (branchState.usedCharacters >= MAX_SKILL_ADVISORY_CHARS) {
        return skip("advisory-budget-exhausted", true);
      }
      const unread = allCandidates.filter(
        (candidate) =>
          !branchState.offered.has(candidate.name) && !branchState.read.has(candidate.name),
      );
      const candidates = shortlist(event.prompt, unread);
      if (candidates.length === 0) return skip("no-unread-candidates", true);
      const possible = admitSkillAdvisories(
        candidateAdvisories(candidates, skills),
        branchState,
        formatSkillRecommendations,
      );
      if (possible.records.length === 0) return skip("advisory-budget-exhausted", true);
      const controller = new AbortController();
      request = controller;
      // Session replacement or a newer request must invalidate even classifiers that ignore abort.
      const isCurrent = () => request === controller;

      let fetchAttempted = false;
      status = {
        enabled: true,
        eventCount,
        state: "evaluating",
        candidateCount: candidates.length,
        fetchAttempted,
      };
      try {
        const remaining = config.timeoutMs - (now() - startedAt);
        const attempt = await withinAdvisoryBudget(remaining, signal =>
          selectSkillsDetailed(event.prompt, candidates, { ...config, timeoutMs: remaining }, {
            modelRegistry: context.modelRegistry,
            request: advisoryRequester(pi.events, event.systemPromptOptions, "skills"),
            ...(dependencies.fetch === undefined ? {} : { fetch: dependencies.fetch }),
            signal: AbortSignal.any(runSignal
              ? [signal, runSignal, controller.signal]
              : [signal, controller.signal]),
            onFetchAttempt: () => {
              if (!isCurrent()) return;
              fetchAttempted = true;
              status = { ...status, fetchAttempted: true };
            },
          }),
        );
        if (!isCurrent()) return;
        const elapsedMs = Math.max(0, now() - startedAt);
        if (runSignal?.aborted) {
          status = {
            enabled: true,
            eventCount,
            state: "cancelled",
            reason: "caller-cancellation",
            candidateCount: candidates.length,
            elapsedMs,
            fetchAttempted,
          };
          return;
        }
        if (!attempt) {
          status = { ...status, state: "failed", reason: "timeout", elapsedMs };
          return;
        }
        if (!attempt.ok) {
          status = {
            enabled: true,
            eventCount,
            state: attempt.failure.reason === "caller-cancellation" ? "cancelled" : "failed",
            reason: attempt.failure.reason,
            candidateCount: candidates.length,
            elapsedMs,
            fetchAttempted,
            ...(attempt.failure.kind === "classifier-failure" &&
            attempt.failure.provider !== undefined
              ? { failureProvider: attempt.failure.provider }
              : {}),
            failureStage: attempt.failure.stage,
            ...(attempt.failure.kind === "classifier-failure" &&
            attempt.failure.httpStatus !== undefined
              ? { httpStatus: attempt.failure.httpStatus }
              : {}),
          };
          return;
        }

        const result = attempt.value;
        const latestState = result.recommendations.length === 0
          ? branchState
          : readSkillAdvisoryState(context.sessionManager, skills, context.cwd);
        const records = recommendationRecords(result.recommendations, candidates, skills);
        const admission = admitSkillAdvisories(records, latestState, formatSkillRecommendations);
        const reason =
          admission.records.length > 0
            ? "recommendations"
            : admission.skippedForBudget > 0
              ? "advisory-budget-exhausted"
              : result.recommendations.length === 0
                ? "no-match"
                : "already-offered";
        status = {
          enabled: true,
          eventCount,
          state: "completed",
          recommended: admission.records.map(({ name }) => name),
          reason,
          candidateCount: candidates.length,
          elapsedMs,
          fetchAttempted,
        };
        if (admission.records.length === 0) return;

        const names = admission.records.map(({ name }) => name);
        return {
          chat: { type: "custom", customType: SKILL_RECOMMENDATIONS_ENTRY, data: { skills: names } },
          message: {
            customType: SKILL_ADVISORY_MESSAGE,
            content: admission.content,
            display: false,
            details: { skills: admission.records },
          },
        };
      } catch {
        if (!isCurrent()) return;
        status = {
          enabled: true,
          eventCount,
          state: "failed",
          reason: "unexpected-error",
          candidateCount: candidates.length,
          elapsedMs: Math.max(0, now() - startedAt),
          fetchAttempted,
        };
        // Advisory selection must never change the default skill behavior when Classifier is unavailable.
        return;
      } finally {
        if (isCurrent()) request = undefined;
      }
    };
  };
}
