import { join } from "node:path";
import {
  compact,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { isMatching, P } from "ts-pattern";
import {
  ARCHIVE_ONLY_SUMMARY,
  CLASSIFIER_DEFAULTS,
  type CompactionInput,
  type ClassifierSettings,
  classifyCompaction,
} from "./classifier-compaction";

import { continueManualCompaction, smallerPrefix } from "./compaction-prefix";
import { ManualCompactionBudget } from "./manual-compaction-budget";
import { ClassifierDecisionCache } from "./classifier-cache";
import { HYBRID_CHECKPOINT, prepareHybridSummary, restoreCheckpointFiles } from "./hybrid-summary";
import { sumUsage } from "./classifier-compaction";
import { imageReferences } from "./image-retention";
import {
  checkpointImages,
  IMAGE_ARCHIVE,
  type MaskedItem,
  readImageArtifact,
  saveConversationArtifact,
} from "./evidence-archive";
import { assessmentKey, digestText, readPendingMasks } from "./masking-retention";
import { codemodeCallSummary } from "./codemode-calls";
import { placeholder } from "./policy";
export const CLASSIFIER_CHECKPOINT = "context-masking-classifier-compaction";

type Preparation = SessionBeforeCompactEvent["preparation"];

/**
 * Replaces held rolling masks in the messages a native summary will read, as if they had been
 * committed. Only the summarized span changes; held masks in the kept tail stay pending.
 */
export async function applyHeldMasks(
  preparation: Preparation,
  branch: SessionBeforeCompactEvent["branchEntries"],
  artifactRoot: string,
  sessionId: string,
): Promise<{ preparation: Preparation; items: MaskedItem[] }> {
  const held = readPendingMasks(branch);
  if (!held.size) return { preparation, items: [] };
  // A repeated tool-call ID cannot identify its source entry, so those results stay as they are.
  const entryByCall = new Map<string, string | undefined>();
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
    const callId = entry.message.toolCallId;
    entryByCall.set(callId, entryByCall.has(callId) ? undefined : entry.id);
  }
  const items: MaskedItem[] = [];
  const mask = async (messages: Preparation["messagesToSummarize"]) => {
    const masked: Preparation["messagesToSummarize"] = [];
    for (const message of messages) {
      if (message.role !== "toolResult" || !message.content.every((block) => block.type === "text")) {
        masked.push(message);
        continue;
      }
      const entryId = entryByCall.get(message.toolCallId);
      const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
      if (!entryId || !held.has(assessmentKey(entryId, digestText(text)))) {
        masked.push(message);
        continue;
      }
      try {
        const artifact = await saveConversationArtifact(artifactRoot, sessionId, text);
        items.push({ entryId, archiveId: artifact.entryId, toolName: message.toolName, path: artifact.path });
        masked.push({
          ...message,
          content: [{ type: "text", text: placeholder({ entryId, toolName: message.toolName, text, calls: codemodeCallSummary(message) }, artifact.path) }],
        });
      } catch {
        // An unarchived original stays visible rather than becoming unrecoverable.
        masked.push(message);
      }
    }
    return masked;
  };
  return {
    preparation: {
      ...preparation,
      messagesToSummarize: await mask(preparation.messagesToSummarize),
      turnPrefixMessages: await mask(preparation.turnPrefixMessages),
    },
    items,
  };
}

export function isClassifierCheckpoint(details: unknown): boolean {
  return isMatching(
    { type: CLASSIFIER_CHECKPOINT, version: 1, artifactIndex: "embedded" },
    details,
  );
}

export function parseClassifierSettings(global: unknown): ClassifierSettings {
  if (global === undefined) return { ...CLASSIFIER_DEFAULTS };
  if (!isMatching(P.record(P.string, P.unknown), global)) throw new Error("Invalid settings");
  const value = global.contextClassifierCompaction;
  if (value === undefined) return { ...CLASSIFIER_DEFAULTS };
  if (
    !isMatching(
      {
        enabled: P.optional(P.boolean),
        mode: P.optional(P.union("extractive", "hybrid")),
        maxSummaryInputBytes: P.optional(P.number.int().gte(1_000).lte(100_000)),
        provider: P.optional(P.string.minLength(1)),
        model: P.optional(P.string.minLength(1)),
        includeContent: P.optional(P.boolean),
        maxRequestBytes: P.optional(P.number.int().gte(1_000).lte(28_000)),
        maxConcurrentAssessments: P.optional(P.number.int().gte(1).lte(4)),
        maxArtifactBytes: P.optional(P.number.int().gte(1).lte(128_000)),
        maxTotalArtifactBytes: P.optional(P.number.int().gte(1).lte(2_000_000)),
        maxArtifacts: P.optional(P.number.int().gte(1).lte(80)),
        maxOutputBytes: P.optional(P.number.int().gte(1).lte(100_000)),
        threshold: P.optional(P.number.gte(0).lte(1)),
        minFreedRatio: P.optional(P.number.gte(0).lt(1)),
      },
      value,
    ) ||
    Object.keys(value).some((key) => !Object.hasOwn(CLASSIFIER_DEFAULTS, key))
  )
    throw new Error("Invalid contextClassifierCompaction settings");
  const settings = { ...CLASSIFIER_DEFAULTS };
  for (const [key, setting] of Object.entries(value))
    if (setting !== undefined) Object.assign(settings, { [key]: setting });
  return settings;
}

type GlobalSettings = ReturnType<SettingsManager["getGlobalSettings"]>;
interface Dependencies {
  settings: (ctx: ExtensionContext) => ClassifierSettings;
  artifactRoot: () => string;
  globalSettings?: (ctx: ExtensionContext) => unknown;
  compact?: typeof compact;
  manualClassifierDeadline?: () => AbortSignal;
}

function loadGlobalSettings(ctx: ExtensionContext): GlobalSettings {
  const settings = SettingsManager.create(ctx.cwd, getAgentDir(), {
    projectTrusted: ctx.isProjectTrusted(),
  });
  if (settings.drainErrors().length) throw new Error("Invalid settings");
  return settings.getGlobalSettings();
}

export function registerClassifierCompaction(
  pi: Pick<ExtensionAPI, "on" | "appendEntry">,
  dependencies: Dependencies = {
    settings: (ctx) => parseClassifierSettings(loadGlobalSettings(ctx)),
    artifactRoot: () => join(getAgentDir(), "cache", "context-masking"),
  },
) {
  class SummaryTokenCap extends Error {}
  let cache = new ClassifierDecisionCache();
  let cacheSessionId: string | undefined;
  const fallback = async (
    event: SessionBeforeCompactEvent,
    ctx: ExtensionContext,
    preparation = event.preparation,
    allowSmallerPrefix = true,
  ): Promise<SessionBeforeCompactResult> => {
    if (event.signal.aborted) return { cancel: true };
    try {
      const global = (dependencies.globalSettings ?? loadGlobalSettings)(ctx);
      if (
        !isMatching(
          {
            compactionModel: {
              model: P.string.minLength(1),
              thinkingLevel: P.optional(
                P.union("off", "minimal", "low", "medium", "high", "xhigh", "max"),
              ),
            },
          },
          global,
        )
      )
        throw new Error("Invalid compactionModel settings");
      const { model: modelId, thinkingLevel } = global.compactionModel;
      const separator = modelId.indexOf("/");
      if (separator <= 0 || separator === modelId.length - 1)
        throw new Error("compactionModel.model must be provider/model");
      const model = ctx.modelRegistry.find(
        modelId.slice(0, separator),
        modelId.slice(separator + 1),
      );
      if (!model) throw new Error(`Compaction model unavailable: ${modelId}`);
      // enabled controls the standalone compactor; fallback still uses its model and thinking level.
      const held = await applyHeldMasks(
        preparation,
        event.branchEntries,
        dependencies.artifactRoot(),
        ctx.sessionManager.getSessionId(),
      );
      if (held.items.length) pi.appendEntry("context-masking", { items: held.items, masked: held.items.length });
      const compaction = await (dependencies.compact ?? compact)(
        restoreCheckpointFiles(held.preparation, event.branchEntries),
        model,
        undefined,
        undefined,
        event.customInstructions,
        event.signal,
        thinkingLevel,
        (selected, context, options) => ctx.modelRegistry.streamSimple(selected, context, options),
      );
      return event.signal.aborted ? { cancel: true } : { compaction };
    } catch (error) {
      // The SDK rejects length stops as plain errors, including split-turn summaries.
      if (allowSmallerPrefix && !event.signal.aborted && error instanceof Error &&
          /^(Summarization|Turn prefix summarization) failed: generation hit the token cap and the summary is incomplete$/.test(error.message))
        throw new SummaryTokenCap(error.message);
      if (!event.signal.aborted && ctx.hasUI)
        ctx.ui.notify(
          `Classifier compaction fallback failed: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      // Do not retry an invalid fallback with the active conversation model.
      return { cancel: true };
    }
  };
  const attempt = async (event: SessionBeforeCompactEvent, ctx: ExtensionContext, manual?: ManualCompactionBudget) => {
    const imageInput = [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages].some(message =>
      "content" in message && Array.isArray(message.content) && message.content.some(block => block.type === "image")) || checkpointImages(event.branchEntries).some(image => image.action !== "omit");
    let settings: ClassifierSettings;
    try {
      settings = dependencies.settings(ctx);
    } catch {
      if (ctx.hasUI)
        ctx.ui.notify(
          "Invalid classifier compaction settings; using normal compaction.",
          "warning",
        );
      return imageInput ? { cancel: true } : fallback(event, ctx);
    }
    if (!settings.enabled) return undefined;
    if (event.signal.aborted) return { cancel: true };
    const model = manual?.archiveOnly ? undefined : ctx.modelRegistry.getModelOfType("classifier", settings.provider, settings.model);
    if (!model && !manual?.archiveOnly) {
      if (ctx.hasUI)
        ctx.ui.notify("Classifier model unavailable; using normal compaction.", "warning");
      return imageInput ? { cancel: true } : fallback(event, ctx);
    }
    const sessionId = ctx.sessionManager.getSessionId();
    if (sessionId !== cacheSessionId) { cache = new ClassifierDecisionCache(); cacheSessionId = sessionId; }
    const previousSummary = event.preparation.previousSummary;
    const input: CompactionInput = {
      messages: [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages],
      branch: event.branchEntries,
      sessionId,
      // Earlier checkpoints stay in local recall; only the new span goes back to the classifier.
      ...(!manual && { previousImages: checkpointImages(event.branchEntries), ...(previousSummary ? { previousSummary } : {}) }),
      ...(event.customInstructions ? { instructions: event.customInstructions } : {}),
    };
    const artifactRoot = dependencies.artifactRoot();
    const run = (archiveOnly: boolean) => classifyCompaction(input, settings, {
      artifactRoot,
      cache,
      archiveOnly,
      deferReduction: !!manual,
      classify: (request, signal) => {
        if (!model) throw new Error("Classifier unavailable");
        const send = (requestSignal?: AbortSignal) =>
          ctx.modelRegistry.classify(model, request, requestSignal ? { signal: requestSignal } : {});
        return manual ? manual.classify(send, signal ?? event.signal) : send(signal);
      },
    }, event.signal);
    let archiveOnly = manual?.archiveOnly ?? false;
    let result = await run(archiveOnly);
    if (event.signal.aborted) return { cancel: true };
    if (manual && !archiveOnly && (result.contentFilterBlocked || (manual.archiveOnly && result.kind === "fallback"))) {
      manual.stopClassifier();
      archiveOnly = true;
      const assessment = result;
      result = {
        ...(await run(true)),
        requestBytes: assessment.requestBytes,
        classifierMs: assessment.classifierMs,
        usage: assessment.usage,
        usageComplete: assessment.usageComplete,
        ...(assessment.contentFilterBlocked && { contentFilterBlocked: true }),
      };
    }
    if (event.signal.aborted) return { cancel: true };
    if (archiveOnly && result.kind === "fallback") {
      if (ctx.hasUI) ctx.ui.notify("Could not archive the conversation. Compaction was cancelled.", "error");
      return { cancel: true };
    }
    if (manual && result.kind === "retained" && previousSummary && previousSummary !== ARCHIVE_ONLY_SUMMARY) {
      try {
        const archive = await saveConversationArtifact(artifactRoot, sessionId, previousSummary);
        result.savedItems = [...(result.savedItems ?? []), { ...archive, toolName: "compaction:prior-checkpoint", text: previousSummary }];
      } catch {
        if (ctx.hasUI) ctx.ui.notify("Could not archive the previous checkpoint. Compaction was cancelled.", "error");
        return { cancel: true };
      }
    }
    if (result.reason === "image-processor-unavailable") {
      if (!event.signal.aborted && ctx.hasUI) ctx.ui.notify(`Compaction cancelled: ${result.failureDetail ?? "Sharp is unavailable"}.`, "error");
      return { cancel: true };
    }
    if (result.images?.length) pi.appendEntry(IMAGE_ARCHIVE, { version: 1, images: result.images });
    if (result.savedItems?.length) pi.appendEntry("context-masking", { items: result.savedItems });
    if ((result.reason.startsWith("conversation-archive") && result.reason !== "conversation-archive-limit") || result.reason === "conversation-count-limit") {
      const message = result.reason === "conversation-count-limit"
        ? "Compaction cancelled: the conversation unit limit was exceeded."
        : "Compaction cancelled: conversation text could not be archived.";
      if (ctx.hasUI) ctx.ui.notify(message, "error");
      return { cancel: true };
    }
    if (!event.signal.aborted && result.skippedImages?.length && ctx.hasUI) {
      const count = result.skippedImages.length;
      const sources = result.skippedImages.slice(0, 8).map(image => `${JSON.stringify(image.entryId)}:${image.blockIndex}`).join(", ");
      ctx.ui.notify(`Skipped ${count} image${count === 1 ? "" : "s"} that could not be archived (entry:block: ${sources}${count > 8 ? ", …" : ""}).`, "warning");
    }
    if (result.images?.length) {
      try {
        for (const image of result.images) await readImageArtifact(dependencies.artifactRoot(), sessionId, image);
      } catch {
        if (ctx.hasUI) ctx.ui.notify("Compaction cancelled: an archived image is unavailable.", "error");
        return { cancel: true };
      }
    }
    const imageFallback = async (preparation = event.preparation) => {
      const native = await fallback(event, ctx, preparation);
      if (!native?.compaction || !result.images?.length) return native;
      const details: unknown = native.compaction.details ?? {};
      if (!isMatching(P.record(P.string, P.unknown), details)) return { cancel: true };
      const images = result.images.map(image => ({ ...image, action: "inline" as const, forced: true }));
      return { compaction: { ...native.compaction,
        summary: native.compaction.summary + "\n\n" + imageReferences(images),
        details: { ...details, images },
      } };
    };
    let selectedPreparation: SessionBeforeCompactEvent["preparation"] | undefined;
    if (!archiveOnly && settings.mode === "hybrid" && result.kind === "retained") {
      const selected = { ...event.preparation, messagesToSummarize: [{ role: "user" as const, content: result.text, timestamp: 0 }], turnPrefixMessages: [] };
      delete selected.previousSummary;
      selectedPreparation = prepareHybridSummary(selected, [], settings.maxSummaryInputBytes);
    }
    if (!archiveOnly && settings.mode === "hybrid" && result.kind === "retained" && !selectedPreparation) {
      result.kind = "fallback"; result.reason = "summary-input-limit";
    }
    const audit = {
      type: CLASSIFIER_CHECKPOINT,
      version: 1,
      mode: settings.mode === "hybrid" ? "hybrid" : settings.includeContent ? "content-aware" : "metadata-only",
      model: `${settings.provider}/${settings.model}`,
      outcome: result.kind,
      reason: result.reason,
      ...(result.failureDetail ? { failureDetail: result.failureDetail } : {}),
      contentFilterBlocked: result.contentFilterBlocked ?? false,
      contentFilterReferences: result.contentFilterReferences ?? 0,
      requests: result.requestBytes.length,
      requestBytes: result.requestBytes,
      imageRequestLimit: result.imageRequestLimit,
      skippedImageCount: result.skippedImages?.length ?? 0,
      artifactBytes: result.artifactBytes,
      artifactsRead: result.artifactsRead,
      checkpointBytes: result.checkpointBytes,
      checkpointUnpackedBytes: result.checkpointUnpackedBytes,
      checkpointInlineBytes: result.checkpointInlineBytes,
      assessmentRequests: result.assessmentRequests ?? 0,
      reconciliationRequests: result.reconciliationRequests ?? 0,
      reconciliationIncomplete: result.reconciliationIncomplete ?? false,
      revisionNominations: result.revisionNominations ?? [],
      revisionPromotions: result.revisionPromotions ?? 0,
      budgetDemotions: result.budgetDemotions ?? 0,
      archiveWindows: result.archiveWindows ?? 0,
      expandedReferences: result.expandedReferences ?? 0,
      expandedWindows: result.expandedWindows ?? 0,
      classifierMs: result.classifierMs,
      cacheHits: result.cacheHits,
      usageComplete: result.usageComplete,
      decisions: result.decisions.map(({ id, entryId, action, forced, budgetDemoted, startLine, endLine }) => ({
        id, startLine, endLine,
        entryId,
        action,
        forced,
        budgetDemoted: budgetDemoted ?? false,
      })),
      usage: result.usage,
    };
    // Failed attempts cannot attach usage to Pi's default summary. Preserve their accounting
    // separately without storing classifier packets or tool-output contents in telemetry.
    if (result.requestBytes.length || result.cacheHits || result.imageRequestLimit || result.reason === "checkpoint-expansion-failed") pi.appendEntry(CLASSIFIER_CHECKPOINT, audit);
    if (result.reason === "aborted") return { cancel: true };
    if (result.contentFilterBlocked && result.kind === "fallback") {
      if (ctx.hasUI) ctx.ui.notify("Compaction cancelled after a classifier content-filter block.", "error");
      return { cancel: true };
    }
    if (result.kind === "fallback") {
      if (ctx.hasUI) ctx.ui.notify(`Classifier compaction fell back: ${result.failureDetail ?? result.reason}.`, "warning");
      return imageFallback();
    }
    if (!archiveOnly && result.contentFilterBlocked && ctx.hasUI)
      ctx.ui.notify("Classifier content filter blocked assessment; continuing with archive references.", "warning");
    if (settings.mode === "hybrid" && selectedPreparation) {
      const native = await fallback(event, ctx, selectedPreparation, !result.contentFilterBlocked);
      if (!native?.compaction) return native;
      const nativeDetails = native.compaction.details;
      if (!isMatching({ readFiles: P.array(P.string), modifiedFiles: P.array(P.string) }, nativeDetails))
        return { cancel: true };
      const usage = result.usage ? sumUsage(native.compaction.usage, result.usage) : native.compaction.usage;
      return { compaction: {
        ...native.compaction,
        summary: native.compaction.summary + (result.referenceSummary ? "\n\n" + result.referenceSummary : "") + (result.imageSummary ? "\n\n" + result.imageSummary : "") + "\n\nSaved tool evidence is available through recall; discover it with tool_search.",
        ...(usage ? { usage } : {}),
        details: { ...nativeDetails, ...audit, type: HYBRID_CHECKPOINT,
          artifactIndex: "external", ...(result.images ? { images: result.images } : {}), usageComplete: audit.usageComplete && !!native.compaction.usage },
      } };
    }
    const readFiles = new Set(event.preparation.fileOps.read);
    const modifiedFiles = new Set([
      ...event.preparation.fileOps.written,
      ...event.preparation.fileOps.edited,
    ]);
    for (let i = event.branchEntries.length - 1; i >= 0; i--) {
      const entry = event.branchEntries[i];
      if (entry?.type !== "compaction") continue;
      if (
        isClassifierCheckpoint(entry.details) &&
        isMatching(
          {
            readFiles: P.array(P.string),
            modifiedFiles: P.array(P.string),
          },
          entry.details,
        )
      ) {
        for (const path of entry.details.readFiles) readFiles.add(path);
        for (const path of entry.details.modifiedFiles) modifiedFiles.add(path);
      }
      break;
    }
    return {
      compaction: {
        summary: result.text,
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        ...(result.usage ? { usage: result.usage } : {}),
        details: {
          ...audit,
          artifactIndex: "embedded",
          ...(result.images ? { images: result.images } : {}),
          readFiles: [...readFiles].filter((path) => !modifiedFiles.has(path)),
          modifiedFiles: [...modifiedFiles],
        },
      },
    };
  };
  const compactPass = async (event: SessionBeforeCompactEvent, ctx: ExtensionContext, manual?: ManualCompactionBudget) => {
    const bounded = smallerPrefix(event);
    let selected = bounded ? { ...event, preparation: bounded } : event;
    for (let pass = 0; ; pass++) {
      try {
        return await attempt(selected, ctx, manual);
      } catch (error) {
        if (!(error instanceof SummaryTokenCap)) throw error;
        if (event.signal.aborted) return { cancel: true };
        const smaller = pass === 0 ? smallerPrefix(selected, true) : undefined;
        if (!smaller) {
          if (ctx.hasUI) ctx.ui.notify("Compaction stopped at the summary token limit. No checkpoint was saved.", "error");
          return { cancel: true };
        }
        if (ctx.hasUI) ctx.ui.notify("Summary hit the token limit. Retrying with a smaller portion of the conversation.", "warning");
        selected = { ...event, preparation: smaller };
      }
    }
  };

  pi.on("session_before_compact", async (event, ctx) => {
    const manual = event.reason === "manual" ? new ManualCompactionBudget(dependencies.manualClassifierDeadline?.()) : undefined;
    let remaining = event;
    let usage: NonNullable<SessionBeforeCompactResult["compaction"]>["usage"];
    for (;;) {
      if (event.signal.aborted) return { cancel: true };
      const result = await compactPass(remaining, ctx, manual);
      if (event.signal.aborted) return { cancel: true };
      const checkpoint = result?.compaction;
      if (!checkpoint) return remaining === event ? result : { cancel: true };
      if (checkpoint.firstKeptEntryId === event.preparation.firstKeptEntryId || event.reason !== "manual") {
        if (checkpoint.firstKeptEntryId !== event.preparation.firstKeptEntryId && ctx.hasUI)
          ctx.ui.notify("Checkpoint covers only the oldest messages. Newer messages stay in context.", "info");
        if (manual?.archiveOnly && checkpoint.summary === ARCHIVE_ONLY_SUMMARY && ctx.hasUI)
          ctx.ui.notify("Used local archives instead of a classifier summary. Use recall for older details.", "info");
        if (!usage) return result;
        return { compaction: { ...checkpoint, usage: checkpoint.usage ? sumUsage(usage, checkpoint.usage) : usage } };
      }
      if (checkpoint.usage) usage = sumUsage(usage, checkpoint.usage);
      remaining = continueManualCompaction(remaining, checkpoint, ctx.sessionManager.getBranch());
    }
  });
}
