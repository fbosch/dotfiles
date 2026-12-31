import { existsSync } from "node:fs";
import { saveConversationArtifact, saveMaskedTextArtifacts, type MaskedItem } from "./evidence-archive";
import { join } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type SessionBoundaryDraft,
  SettingsManager,
  type TurnEndEvent,
  type TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { beginClassifierTurn } from "../../lib/classifier";
import { buildIndex, withIndex } from "./artifact-index";
import { CLASSIFIER_DEFAULTS } from "./classifier-compaction";
import { isClassifierCheckpoint, registerClassifierCompaction } from "./classifier-hook";
import { isHybridCheckpoint } from "./hybrid-summary";
import {
  estimateTokens,
  type MaskingSettings,
  parseSettings,
  placeholder,
  selectMasks,
} from "./policy";
import { classifierFailure } from "./compaction-diagnostics";
import {
  assessmentKey,
  awaitWithAbort,
  classificationDue,
  collectRollingCandidates,
  commitReady,
  digestText,
  estimatedUtf8Tokens,
  planRollingJudgment,
  readPendingMasks,
  recentGrowthPerTurn,
  readRollingAssessments,
  rollingQueue,
  ROLLING_LIMITS,
  validateRollingDecisions,
  type RollingCandidate,
  type RollingClassifier,
  type RollingClassifierRequest,
  type RollingClassifierResponse,
} from "./masking-retention";
import { registerRecall, registerRecallPrefetch } from "./recall";
import { RecallIndex } from "./recall-index";
import { registerRecallActivation } from "./recall-activation";
import { registerImageContext } from "./image-retention";
import { registerArtifactRetention } from "./artifact-retention";

export const CUSTOM_TYPE = "context-masking";

function loadSettings(ctx: ExtensionContext): MaskingSettings {
  const settings = SettingsManager.create(ctx.cwd, getAgentDir(), {
    projectTrusted: ctx.isProjectTrusted(),
  });
  if (settings.drainErrors().length > 0) throw new Error("Invalid settings");
  return parseSettings(settings.getGlobalSettings());
}

interface Dependencies {
  settings: (ctx: ExtensionContext) => MaskingSettings;
  artifactRoot: () => string;
  classify?: (
    ctx: ExtensionContext,
    request: RollingClassifierRequest,
    signal: AbortSignal,
  ) => Promise<RollingClassifierResponse>;
  deadlineMs?: number;
}

type Judgment = ReturnType<typeof planRollingJudgment>;

function emptyAssessment() {
  return {
    failedAttempts: [] as RollingCandidate[],
    classifierFailures: [] as ReturnType<typeof classifierFailure>[],
    classifierDecisionCount: 0,
    decisions: new Map<string, boolean>(),
    usageRecords: [] as NonNullable<RollingClassifierResponse["usage"]>[],
    usageUnavailable: false,
    requestCount: 0,
    requestBytes: 0,
    classifierDurationMs: 0,
  };
}

type Assessment = ReturnType<typeof emptyAssessment>;
interface RollingJob {
  sessionId: string;
  leafId: string | null;
  prefixLength: number;
  digest: string;
  signal: AbortSignal;
  result?: Assessment;
}

interface RollingState {
  job?: RollingJob;
}

type Projection = TurnEndEvent["context"]["contextEntries"];

// Only append-only progress in the same conversation may reuse an earlier decision.
function prefixDigest(entries: Projection, length: number) {
  return digestText(JSON.stringify(entries.slice(0, length).map(e => [e.sourceEntry.id, e.messages])));
}

async function classifyRolling(
  ctx: ExtensionContext,
  batches: Judgment["batches"],
  classify: RollingClassifier,
  signal: AbortSignal,
): Promise<Assessment | undefined> {
  // Do not run even the classifier's synchronous request setup on the boundary.
  await new Promise<void>(resolve => setImmediate(resolve));
  if (signal.aborted) return undefined;
  const resultData = emptyAssessment();
  const { failedAttempts, classifierFailures, decisions, usageRecords } = resultData;
  const endTurn = beginClassifierTurn(ctx.modelRegistry.classify, signal);
  try {
    for (const batch of batches) {
      if (signal.aborted) return undefined;
      resultData.requestCount++;
      const recordFailure = (reason: Parameters<typeof classifierFailure>[0], error?: unknown) => {
        failedAttempts.push(...batch.candidates);
        classifierFailures.push(classifierFailure(reason, error, resultData.requestCount, batch.bytes, batch.candidates.length));
      };
      resultData.requestBytes += batch.bytes;
      const started = performance.now();
      try {
        const result = await awaitWithAbort(classify(batch.request, signal), signal);
        resultData.classifierDurationMs += performance.now() - started;
        if (signal.aborted) return undefined;
        if (result.usage) usageRecords.push(result.usage);
        else resultData.usageUnavailable = true;
        const batchDecisions = validateRollingDecisions(result, batch.candidates);
        if (!batchDecisions) {
          if (result.stopReason === "stop") recordFailure("invalid-verdict");
          else if (result.stopReason === "aborted") recordFailure("aborted");
          else recordFailure("provider-error", result.errorMessage);
          continue;
        }
        resultData.classifierDecisionCount += batchDecisions.size;
        for (const [sourceId, keep] of batchDecisions) decisions.set(sourceId, keep);
      } catch (error) {
        resultData.classifierDurationMs += performance.now() - started;
        if (signal.aborted) return undefined;
        resultData.usageUnavailable = true;
        recordFailure("exception", error);
      }
    }
  } finally {
    endTurn?.();
  }
  return resultData;
}

async function rollingBoundary(
  event: TurnEndEvent,
  ctx: ExtensionContext,
  settings: MaskingSettings,
  dependencies: Dependencies,
  state: RollingState,
  lifecycleSignal: AbortSignal,
  generationIsCurrent: () => boolean,
): Promise<TurnEndEventResult | undefined> {
  if (event.outcome !== "completed") return undefined;

  const sessionId = ctx.sessionManager.getSessionId();
  const leafId = ctx.sessionManager.getLeafId();
  const projection = event.context.contextEntries;
  // Earlier handlers’ drafts belong to the event preview, not the committed freshness baseline.
  const committedDigest = () => digestText(JSON.stringify(
    ctx.sessionManager.buildSessionProjection().entries.map((entry) => [entry.sourceEntry.id, entry.messages]),
  ));
  // The projection can only change across an await, so the baseline is taken just before the first one;
  // most boundaries return without awaiting and never pay for serializing the whole session.
  let projectionDigest: string | undefined;
  const beforeAwait = () => {
    projectionDigest ??= committedDigest();
  };
  const isFresh = (signal: AbortSignal) =>
    !signal.aborted &&
    generationIsCurrent() &&
    ctx.sessionManager.getSessionId() === sessionId &&
    ctx.sessionManager.getLeafId() === leafId &&
    (projectionDigest === undefined || committedDigest() === projectionDigest);

  if (!isFresh(lifecycleSignal) || ctx.signal?.aborted) return undefined;
  const branch = ctx.sessionManager.getBranch();
  const assessed = readRollingAssessments(branch);
  const pendingKeys = readPendingMasks(branch);
  // Assessed keys only filter the final list, so one pass serves both the backlog and pending decisions.
  const unassessed = collectRollingCandidates(projection, settings, assessed);
  const isPending = (candidate: RollingCandidate) =>
    pendingKeys.has(assessmentKey(candidate.sourceId, candidate.bodyDigest));
  const candidates = unassessed.filter((candidate) => !isPending(candidate));
  // Pending decisions still apply only while their result keeps the same body and stays outside the protected window.
  const pendingCandidates = unassessed.filter(isPending);
  const eligibleTokens = candidates.reduce((total, candidate) => total + candidate.estimatedTokens, 0);
  const usage = ctx.getContextUsage();
  const minimumBacklog = usage && usage.tokens !== null ? 1 : ROLLING_LIMITS.triggerTokens;
  const estimatedSavings = (items: readonly RollingCandidate[]) => items.reduce((total, candidate) =>
    total + candidate.estimatedTokens - estimatedUtf8Tokens(placeholder(
      { entryId: candidate.sourceId, toolName: candidate.toolName, text: candidate.text, calls: candidate.calls },
      join(dependencies.artifactRoot(), sessionId, `${candidate.bodyDigest}.txt`),
    )), 0);
  const heldSavings = estimatedSavings(pendingCandidates);
  // Don't spend a ready commit's deadline waiting for more classifier responses.
  const ready = commitReady(usage, heldSavings);
  const assess = !ready && eligibleTokens >= minimumBacklog &&
    classificationDue(usage, eligibleTokens, recentGrowthPerTurn(branch), heldSavings);
  const classifiable = assess ? rollingQueue(branch, candidates) : [];
  if (!ready && !classifiable.length) return undefined;
  const job = state.job;
  if (!ready && job && !job.result && !job.signal.aborted) return undefined;

  const timeout = AbortSignal.timeout(dependencies.deadlineMs ?? ROLLING_LIMITS.deadlineMs);
  const signals = [lifecycleSignal, timeout];
  if (ctx.signal) signals.push(ctx.signal);
  const signal = AbortSignal.any(signals);
  const { batches, superseded, oversizedOld, deferred } = planRollingJudgment(projection, classifiable);
  const deferredIds = new Set(deferred.map(candidate => candidate.sourceId));
  let assessment = emptyAssessment();
  if (job && !ready) {
    delete state.job;
    const visible = projection.filter(e => e.messages.length > 0);
    if (!job.result || job.signal.aborted || sessionId !== job.sessionId ||
        !branch.some(entry => entry.id === job.leafId) ||
        prefixDigest(visible, job.prefixLength) !== job.digest ||
        visible.slice(job.prefixLength).some(e => e.messages.some(m =>
          m.role === "user" || m.role === "compactionSummary" || m.role === "branchSummary"
        ))) return undefined;
    assessment = job.result;
  } else if (batches.length) {
    let classify: RollingClassifier | undefined;
    if (dependencies.classify) {
      const injected = dependencies.classify;
      classify = (request, requestSignal) => injected(ctx, request, requestSignal);
    } else {
      const model = ctx.modelRegistry.getModelOfType("classifier", CLASSIFIER_DEFAULTS.provider, CLASSIFIER_DEFAULTS.model);
      classify = model
        ? (request, requestSignal) =>
            ctx.modelRegistry.classify(model, request, { signal: requestSignal, maxRetries: 0 })
        : undefined;
    }
    if (classify) {
      // A final answer has no subsequent boundary in this run.
      if (!event.context.canContinue) return undefined;
      const visible = projection.filter(e => e.messages.length > 0);
      const next: RollingJob = {
        sessionId, leafId, signal, prefixLength: visible.length, digest: prefixDigest(visible, visible.length),
      };
      state.job = next;
      // Only a later boundary can edit the session or archive a result.
      void classifyRolling(ctx, batches, classify, signal).then(result => {
        if (state.job !== next) return;
        if (result && !signal.aborted) next.result = result;
        else delete state.job;
      }).catch(() => {
        if (state.job === next) delete state.job;
      });
      return undefined;
    }
    for (const batch of batches)
      for (const candidate of batch.candidates) deferredIds.add(candidate.sourceId);
  }
  const { failedAttempts, classifierFailures, classifierDecisionCount, decisions, usageRecords,
    usageUnavailable, requestCount, requestBytes, classifierDurationMs } = assessment;
  for (const candidate of [...superseded, ...oversizedOld]) decisions.set(candidate.sourceId, false);
  for (const id of decisions.keys()) deferredIds.delete(id);
  if (!isFresh(signal)) return undefined;

  const keptCandidates = candidates.filter((candidate) => decisions.get(candidate.sourceId) === true);
  const maskCandidates = candidates.filter((candidate) => decisions.get(candidate.sourceId) === false);
  const decidedMasks = [...pendingCandidates, ...maskCandidates];
  const commit = commitReady(usage, estimatedSavings(decidedMasks));
  const archived = new Map<string, { candidate: RollingCandidate; item: MaskedItem }>();
  for (const candidate of commit ? decidedMasks : []) {
    if (!isFresh(signal)) return undefined;
    beforeAwait();
    try {
      const artifact = await awaitWithAbort(
        saveConversationArtifact(
          dependencies.artifactRoot(),
          sessionId,
          candidate.text,
        ),
        signal,
      );
      if (!isFresh(signal)) return undefined;
      archived.set(candidate.sourceId, {
        candidate,
        item: { ...artifact, entryId: candidate.sourceId, archiveId: artifact.entryId, toolName: candidate.toolName },
      });
    } catch {
      if (!isFresh(signal)) return undefined;
      deferredIds.add(candidate.sourceId);
    }
  }

  const plannedMasks = [...archived.values()].map(({ candidate, item }) => {
    const replacement = placeholder(
      { entryId: candidate.sourceId, toolName: candidate.toolName, text: candidate.text, calls: candidate.calls },
      item.path,
    );
    const savedTokens = candidate.estimatedTokens - estimatedUtf8Tokens(replacement);
    return { candidate, item, replacement, savedTokens };
  });
  const estimatedSavedTokens = plannedMasks.reduce((total, item) => total + item.savedTokens, 0);
  const applyMasks = commit && estimatedSavedTokens >= ROLLING_LIMITS.minSavedTokens;

  const edits: SessionBoundaryDraft[] = applyMasks
    ? plannedMasks.map(({ candidate, replacement }) => ({
        type: "context_edit",
        targetId: candidate.sourceId,
        replacement: { content: [{ type: "text", text: replacement }] },
      }))
    : [];
  const catalogItems: MaskedItem[] = applyMasks
    ? plannedMasks.map(({ item }) => item)
    : [];
  const maskedIds = applyMasks
    ? new Set(plannedMasks.map(({ candidate }) => candidate.sourceId))
    : new Set<string>();
  const assessments = [
    ...keptCandidates,
    ...decidedMasks.filter((candidate) => maskedIds.has(candidate.sourceId)),
  ].map(({ sourceId, bodyDigest }) => ({ sourceId, bodyDigest }));
  const pendingMasks = decidedMasks.filter((candidate) =>
    !maskedIds.has(candidate.sourceId) && !deferredIds.has(candidate.sourceId)
  );
  const pendingIds = new Set(pendingMasks.map((candidate) => candidate.sourceId));
  const deferredCandidates = candidates.filter((candidate) => !pendingIds.has(candidate.sourceId) && (
    deferredIds.has(candidate.sourceId) || !assessments.some((item) =>
      item.sourceId === candidate.sourceId && item.bodyDigest === candidate.bodyDigest
    )
  ));
  const pendingTokens = deferredCandidates.reduce((total, candidate) => total + candidate.estimatedTokens, 0);
  const drafts: SessionBoundaryDraft[] = [...edits];
  if (catalogItems.length)
    drafts.push({
      type: "custom",
      customType: CUSTOM_TYPE,
      data: {
        items: catalogItems.map(({ entryId, archiveId, toolName, path }) => ({ entryId, archiveId, toolName, path })),
        masked: maskedIds.size,
        savedTokens: estimatedSavedTokens,
      },
    });
  drafts.push({
    type: "custom",
    customType: "context-masking-rolling",
    data: {
      version: 1,
      sourceLeafId: leafId,
      eligibleTokens,
      pendingTokens,
      assessedCount: assessments.length,
      keptCount: keptCandidates.length,
      maskedCount: maskedIds.size,
      supersededMaskedCount: superseded.filter((candidate) => maskedIds.has(candidate.sourceId)).length,
      oversizedMaskedCount: oversizedOld.filter((candidate) => maskedIds.has(candidate.sourceId)).length,
      deferredCount: deferredCandidates.length,
      estimatedSavedTokens: applyMasks ? estimatedSavedTokens : 0,
      pendingMaskCount: pendingMasks.length,
      pendingMaskTokens: estimatedSavings(pendingMasks),
      pendingMasks: pendingMasks.map(({ sourceId, bodyDigest }) => ({ sourceId, bodyDigest })),
      classifierDurationMs,
      requestCount,
      requestBytes,
      usage: requestCount > 0 && !usageUnavailable && usageRecords.length === requestCount
        ? { status: "available", requests: usageRecords }
        : { status: "unavailable" },
      classifierDecisionCount,
      classifierFailures,
      failedAttempts: failedAttempts.map(({ sourceId, bodyDigest }) => ({ sourceId, bodyDigest })),
      assessments,
    },
  });
  if (!isFresh(signal)) return undefined;
  return { entries: [...event.entries, ...drafts] };
}

export function registerContextMasking(
  pi: Pick<ExtensionAPI, "on">,
  dependencies: Dependencies = {
    settings: loadSettings,
    artifactRoot: () => join(getAgentDir(), "cache", "context-masking"),
  },
): void {
  // Keyed by the latest compaction: the hidden set only changes when a compaction lands.
  let cached: { compactionId: string; text: string | undefined } | undefined;
  const rolling: RollingState = {};
  let lifecycleGeneration = 0;
  let lifecycleController = new AbortController();
  const invalidateRolling = () => {
    delete rolling.job;
    lifecycleGeneration++;
    lifecycleController.abort();
    lifecycleController = new AbortController();
  };
  pi.on("session_start", invalidateRolling);
  pi.on("session_tree", invalidateRolling);
  pi.on("session_compact", invalidateRolling);
  pi.on("session_shutdown", invalidateRolling);
  pi.on("session_before_compact", invalidateRolling);
  pi.on("session_before_switch", invalidateRolling);
  pi.on("input", invalidateRolling);
  pi.on("before_agent_start", invalidateRolling);
  pi.on("agent_end", invalidateRolling);
  pi.on("context", (event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    let compactionId: string | undefined;
    let embeddedIndex = false;
    for (const entry of branch) {
      if (entry.type !== "compaction") continue;
      compactionId = entry.id;
      embeddedIndex = isClassifierCheckpoint(entry.details) || isHybridCheckpoint(entry.details);
    }
    // Classifier checkpoints already contain selected references; reindexing every artifact
    // would put intentionally omitted addresses back into active context.
    if (embeddedIndex) return undefined;
    if (compactionId === undefined) return undefined;
    let current = cached;
    if (current?.compactionId !== compactionId) {
      const visible = new Set(
        ctx.sessionManager
          .buildSessionProjection()
          .entries.filter((entry) => entry.messages.length > 0)
          .map((entry) => entry.sourceEntry.id),
      );
      current = { compactionId, text: buildIndex(branch, visible, existsSync) };
      cached = current;
    }
    if (current.text === undefined) return undefined;
    const messages = withIndex(event.messages, current.text);
    return messages === undefined ? undefined : { messages };
  });
  pi.on(
    "turn_end",
    async (event: TurnEndEvent, ctx: ExtensionContext): Promise<TurnEndEventResult | undefined> => {
      let settings: MaskingSettings;
      try {
        settings = dependencies.settings(ctx);
      } catch {
        invalidateRolling();
        return undefined;
      }
      if (!settings.enabled || !settings.rollingEnabled) {
        if (rolling.job) invalidateRolling();
        if (!settings.enabled) return undefined;
      } else {
        if (event.outcome !== "completed" || event.entries.some(entry => entry.type === "compaction") ||
            event.context.pendingMessages.length) {
          invalidateRolling();
          return undefined;
        }
        const generation = lifecycleGeneration;
        return rollingBoundary(
          event,
          ctx,
          settings,
          dependencies,
          rolling,
          lifecycleController.signal,
          () => lifecycleGeneration === generation,
        );
      }
      const usage = ctx.getContextUsage();
      if (usage?.tokens == null || usage.contextWindow <= 0) return undefined;
      if (usage.tokens < settings.triggerRatio * usage.contextWindow) return undefined;

      const candidates = selectMasks(event.context.contextEntries, settings);
      const written = await saveMaskedTextArtifacts(
        dependencies.artifactRoot(),
        ctx.sessionManager.getSessionId(),
        candidates,
      );
      const edits = written.map(({ candidate, path }) => ({
        candidate,
        text: placeholder(candidate, path),
      }));
      const freedTokens = estimateTokens(
        edits.reduce((sum, e) => sum + e.candidate.text.length - e.text.length, 0),
      );
      // A batch that frees little would still rewrite history and cost a cache rebuild.
      if (edits.length === 0 || freedTokens < settings.minFreedRatio * usage.tokens)
        return undefined;

      const drafts: SessionBoundaryDraft[] = edits.map(
        ({ candidate, text }): SessionBoundaryDraft => ({
          type: "context_edit",
          targetId: candidate.entryId,
          replacement: { content: [{ type: "text", text }] },
        }),
      );
      drafts.push({
        type: "custom",
        customType: CUSTOM_TYPE,
        data: {
          masked: edits.length,
          freedTokens,
          tokensBefore: usage.tokens,
          contextWindow: usage.contextWindow,
          items: written.map(({ candidate, path }) => ({
            entryId: candidate.entryId,
            toolName: candidate.toolName,
            path,
          })),
        },
      });
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Masked ${edits.length} old tool results (about ${Math.round(freedTokens / 1000)}k tokens).`,
          "info",
        );
      }
      // Boundary results replace earlier proposals, so keep entries other handlers proposed.
      return { entries: [...event.entries, ...drafts] };
    },
  );
}

export default function contextMasking(pi: ExtensionAPI): void {
  registerArtifactRetention(pi, {
    settings: loadSettings,
    artifactRoot: () => join(getAgentDir(), "cache", "context-masking"),
  });
  registerContextMasking(pi);
  registerClassifierCompaction(pi);
  registerImageContext(pi, () => join(getAgentDir(), "cache", "context-masking"));
  let index = new RecallIndex();
  // Detach old scans on branch changes; late completions can only populate the old index.
  const reset = () => { index = new RecallIndex(); };
  pi.on("session_start", reset);
  pi.on("session_tree", reset);
  pi.on("session_compact", reset);
  pi.on("session_shutdown", reset);
  const recall = { index: () => index };
  registerRecall(pi, undefined, recall);
  registerRecallActivation(pi);
  const recallStats = registerRecallPrefetch(pi, undefined, (ctx) => {
    try {
      const settings = loadSettings(ctx);
      return settings.enabled && settings.prefetchRecall;
    } catch {
      return false;
    }
  }, recall);
  pi.events.on("dotfiles:advisory-status", reply => {
    if (typeof reply === "function") reply(recallStats());
  });
}
