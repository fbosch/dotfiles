import { createHash } from "node:crypto";
import { join } from "node:path";
import type {
  ClassifierAnswer,
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
  ImageContent,
  JsonValue,
  Usage,
} from "@earendil-works/pi-ai";
import { getAgentDir, type ModelRegistry, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isMatching, match, P } from "ts-pattern";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getClassifierSanitizer, warmClassifierSanitizer } from "./classifier-sanitizer";
import { AttemptTiming, InFlightClassifications } from "./classifier-schedule";
import { type ClassifierTrace, startTrace } from "./classifier-timing";
import { readJsonConfig } from "./extension-config";
import { redactSecretValues } from "./secret-redaction";

export const OPENROUTER_PROVIDER_ID = "openrouter" as const;
export const VERCEL_GATEWAY_PROVIDER_ID = "vercel-ai-gateway" as const;
export const DEFAULT_CLASSIFIER_TIMEOUT_MS = 2_400;
export const INTERACTIVE_CLASSIFIER_TIMEOUT_MS = 10_000;
export interface ClassifierRegistry {
  findOfType(
    type: "classifier",
    provider: string,
    id: string,
  ): ClassifierModel<ClassifierApi> | undefined;
  classify(
    model: ClassifierModel<ClassifierApi>,
    input: ClassifierRequestContext,
    options?: Parameters<ModelRegistry["classify"]>[2],
  ): Promise<ClassifierResult>;
}
export type ClassifierFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type ClassifierProviderId = string;
export interface ClassifierRequestContext extends ClassifierContext {
  images?: ImageContent[];
}
export type ClassifierFailure = {
  readonly ok: false;
  readonly provider?: ClassifierProviderId;
  readonly stage: "config" | "auth" | "request" | "body";
  readonly reason:
    | "invalid-config"
    | "disabled"
    | "invalid-input"
    | "model-unavailable"
    | "auth-failure"
    | "timeout"
    | "caller-cancellation"
    | "request-failure"
    | "http-status"
    | "invalid-response";
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  readonly usage?: Usage;
};
export type ClassifierRequestResult =
  | {
      readonly ok: true;
      readonly value: { answers: Record<string, ClassifierAnswer> };
      readonly usage?: Usage;
    }
  | ClassifierFailure;
export interface ClassifierSettingsContext {
  readonly cwd: string;
  isProjectTrusted(): boolean;
}

export interface ClassifierOptions {
  fetch?: ClassifierFetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  onFetchAttempt?: () => void;
  onTrace?: (trace: ClassifierTrace) => void;
  /** Only the advisory batch constructs all questions from fixed rules and catalog metadata. */
  advisoryScope?: AdvisoryScope;
  settingsContext?: ClassifierSettingsContext;
}

const DEFAULT_IMAGE_PROVIDERS = [
  { provider: OPENROUTER_PROVIDER_ID, model: "typesafe/jev-1.16" },
  { provider: OPENROUTER_PROVIDER_ID, model: "typesafe/jev-1.14" },
  { provider: OPENROUTER_PROVIDER_ID, model: "openai/gpt-6-luna-decisions" },
] as const;
const DEFAULT_PROVIDERS = [
  ...DEFAULT_IMAGE_PROVIDERS,
  { provider: OPENROUTER_PROVIDER_ID, model: "microsoft/microsoft-decision-1" },
] as const;
type Preference = { provider: ClassifierProviderId; model: string };
type ClassifierInputType = "text" | "image";
const RecordPattern = P.record(P.string, P.unknown);

function parsePreferences(entries: unknown): Preference[] | undefined {
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 8) return undefined;
  const preferences: Preference[] = [];
  for (const entry of entries) {
    if (!isMatching({ provider: P.string, model: P.string }, entry)) return undefined;
    if (
      !entry.provider.trim() ||
      entry.provider !== entry.provider.trim() ||
      !entry.model.trim() ||
      entry.model !== entry.model.trim() ||
      preferences.some(
        ({ provider, model }) => provider === entry.provider && model === entry.model,
      )
    )
      return undefined;
    preferences.push({ provider: entry.provider, model: entry.model });
  }
  return preferences;
}

export function resolveClassifierPreferences(
  settings: unknown,
  inputType: ClassifierInputType = "text",
): Preference[] | undefined {
  if (settings !== undefined && !isMatching(RecordPattern, settings)) return undefined;
  const classifier = settings?.classifier;
  if (classifier !== undefined && !isMatching(RecordPattern, classifier)) return undefined;
  const providers = parsePreferences(
    classifier?.providers === undefined ? DEFAULT_PROVIDERS : classifier.providers,
  );
  const imageProviders = parsePreferences(
    classifier?.imageProviders === undefined ? DEFAULT_IMAGE_PROVIDERS : classifier.imageProviders,
  );
  if (!providers || !imageProviders) return undefined;
  return inputType === "image" ? imageProviders : providers;
}

export function loadClassifierPreferences(
  agentDirectory = getAgentDir(),
): Preference[] | undefined {
  try {
    return resolveClassifierPreferences(readJsonConfig(join(agentDirectory, "settings.json")));
  } catch {
    return undefined;
  }
}

function readClassifierEnabled(settings: unknown): boolean | undefined {
  if (settings === undefined) return true;
  if (!isMatching(RecordPattern, settings)) return undefined;
  if (!Object.hasOwn(settings, "classifier")) return true;
  if (!isMatching(RecordPattern, settings.classifier)) return undefined;
  if (!Object.hasOwn(settings.classifier, "enabled")) return true;
  return typeof settings.classifier.enabled === "boolean" ? settings.classifier.enabled : undefined;
}

export function resolveClassifierEnabled(
  globalSettings: unknown,
  projectSettings: unknown,
): boolean | undefined {
  const globalEnabled = readClassifierEnabled(globalSettings);
  if (globalEnabled === undefined || globalEnabled === false) return globalEnabled;
  return readClassifierEnabled(projectSettings);
}

type LoadedClassifierSettings = {
  readonly enabled: boolean;
  readonly globalSettings: unknown;
};

function loadClassifierSettings(
  context: ClassifierSettingsContext | undefined,
  agentDirectory: string | undefined,
): LoadedClassifierSettings | undefined {
  try {
    const settings = SettingsManager.create(
      context?.cwd ?? process.cwd(),
      agentDirectory ?? getAgentDir(),
      {
        projectTrusted: context?.isProjectTrusted() ?? false,
      },
    );
    const globalSettings = settings.getGlobalSettings();
    const projectSettings = settings.getProjectSettings();
    if (settings.drainErrors().length > 0) return undefined;
    const enabled = resolveClassifierEnabled(globalSettings, projectSettings);
    if (enabled && !resolveClassifierPreferences(globalSettings)) return undefined;
    return enabled === undefined ? undefined : { enabled, globalSettings };
  } catch {
    return undefined;
  }
}

/** Only prepare local detectors when this session may use the classifier. */
export async function prepareClassifier(context: ClassifierSettingsContext, agentDirectory?: string) {
  if (!loadClassifierSettings(context, agentDirectory)?.enabled) return;
  await warmClassifierSanitizer();
}
const registryContexts = new WeakMap<ClassifierRegistry, ClassifierSettingsContext>();
type Dispatch = (model: ClassifierModel<ClassifierApi>, options: Parameters<ModelRegistry["classify"]>[2]) => Promise<ClassifierResult>;
const prepareDispatch = Symbol.for("dotfiles:pi-classifier-prepare-dispatch");

// Pi loads extensions separately. Put the scope opener on the gate, not in shared global state.
const openTurn = Symbol.for("dotfiles:pi-classifier-redaction-turn");
type TurnClassifier = ClassifierRegistry["classify"] & {
  [openTurn]?: (signal: AbortSignal) => () => void;
  [prepareDispatch]?: (input: ClassifierRequestContext, signal: AbortSignal, scan: ScanOptions) => Promise<Dispatch>;
};

export function beginClassifierTurn(classify: TurnClassifier | undefined, signal: AbortSignal) {
  return classify?.[openTurn]?.(signal);
}

export function installClassifierGate(
  registry: ClassifierRegistry,
  context: ClassifierSettingsContext,
  agentDirectory = getAgentDir(),
): () => void {
  registryContexts.set(registry, context);
  const original = registry.classify;
  const turns = new WeakMap<AbortSignal, Map<string, string>>();
  // Gate the native boundary too: codemode can call classify without the shared requester.
  function blocked(model: ClassifierModel<ClassifierApi>): ClassifierResult | undefined {
    const settings = loadClassifierSettings(registryContexts.get(registry), agentDirectory);
    if (settings?.enabled) return;
    return {
      api: model.api, provider: model.provider, model: model.id, answers: {}, stopReason: "error",
      errorMessage: settings ? "Classifier disabled by settings" : "Invalid classifier settings",
      timestamp: Date.now(),
    };
  }
  const dispatch: ClassifierRegistry["classify"] = async (model, input, options) => {
    const denial = blocked(model);
    if (denial) return denial;
    return classifyWithInput(original.bind(registry), model, input, options);
  };
  const guarded: TurnClassifier = async (model, input, options) => {
    const denial = blocked(model);
    if (denial) return denial;
    const signal = options?.signal;
    const sanitized = await redactClassifierInput(input, signal, signal && turns.get(signal));
    return classifyWithInput(original.bind(registry), model, sanitized, options);
  };
  // Pi may load the requester and gate in separate module instances. Keep the
  // sanitized snapshot private to this operation and recheck policy on every send.
  guarded[prepareDispatch] = async (input, signal, scan) => {
    const sanitized = await redactClassifierInput(input, signal, undefined, scan);
    return (model, options) => dispatch(model, sanitized, options);
  };
  guarded[openTurn] = (signal) => {
    const cache = new Map<string, string>();
    turns.set(signal, cache);
    return () => {
      turns.delete(signal);
      cache.clear();
    };
  };
  registry.classify = guarded;

  return () => {
    if (registry.classify === guarded) registry.classify = original;
    registryContexts.delete(registry);

  };
}

export const MAX_CLASSIFIER_STATE_BYTES = 64_000;
export const ClassifierImages = Type.Array(
  Type.Object(
    {
      type: Type.Literal("image"),
      data: Type.String({
        minLength: 4,
        maxLength: 5 * 1024 * 1024,
        pattern: "^[A-Za-z0-9+/]+={0,2}$",
      }),
      mimeType: Type.Union([
        Type.Literal("image/png"),
        Type.Literal("image/jpeg"),
        Type.Literal("image/webp"),
      ]),
    },
    { additionalProperties: false },
  ),
  { maxItems: 4 },
);

const ClassifierInput = Type.Object(
  {
    state: Type.Record(Type.String(), Type.Unknown()),
    images: Type.Optional(ClassifierImages),
    questions: Type.Record(
      Type.String(),
      Type.Union([
        Type.Object(
          {
            type: Type.Literal("bool"),
            instructions: Type.String(),
            criteria: Type.Object(
              { true: Type.String(), false: Type.String() },
              { additionalProperties: false },
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            type: Type.Literal("choice"),
            instructions: Type.String(),
            criteria: Type.Record(Type.String(), Type.String(), {
              minProperties: 2,
              maxProperties: 255,
            }),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            type: Type.Literal("score"),
            instructions: Type.String(),
            criteria: Type.Array(Type.String(), { minItems: 2, maxItems: 10 }),
          },
          { additionalProperties: false },
        ),
      ]),
      { minProperties: 1 },
    ),
  },
  { additionalProperties: false },
);

export function assertClassifierJson(
  value: unknown,
  ancestors = new Set<object>(),
): asserts value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object" || value === null || ancestors.has(value))
    throw new Error("Invalid Classifier JSON");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (const child of value) assertClassifierJson(child, ancestors);
    } else if (
      Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null
    ) {
      for (const child of Object.values(value)) assertClassifierJson(child, ancestors);
    } else throw new Error("Invalid Classifier JSON");
  } finally {
    ancestors.delete(value);
  }
}
export function assertClassifierInput(value: unknown): asserts value is ClassifierRequestContext {
  assertClassifierJson(value);
  if (!Value.Check(ClassifierInput, value)) throw new Error("Invalid classifier input");
  if (value.images?.some(({ data }) => data.length % 4 !== 0))
    throw new Error("Invalid classifier image encoding");
  // Image payloads have separate bounds so screenshots do not exhaust the JSON-state budget.
  if (
    Buffer.byteLength(JSON.stringify({ state: value.state, questions: value.questions }), "utf8") >
    MAX_CLASSIFIER_STATE_BYTES
  )
    throw new Error("Classifier state and questions exceed 64 KB");
}

interface AdvisoryScope { readonly kind: "advisory" }
interface ScanOptions {
  scope: AdvisoryScope | undefined;
  trace: ClassifierTrace | undefined;
}

// Scope tokens cross Pi's extension module boundaries; only the detector owner
// can populate the cache. Neither original nor redacted strings persist here.
const questionDigests = new WeakMap<AdvisoryScope, Set<string>>();
const MAX_QUESTION_DIGESTS = 512;

// Walk values only: question IDs and choice labels are protocol keys.
function mapStrings(value: JsonValue, apply: (text: string) => string): JsonValue {
  if (typeof value === "string") return apply(value);
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const next = value.map(item => mapStrings(item, apply));
    return next.every((item, index) => item === value[index]) ? value : next;
  }
  const entries = Object.entries(value);
  const next = entries.map(([key, child]) => [key, mapStrings(child, apply)] as const);
  return next.every(([, child], i) => child === entries[i]?.[1]) ? value : Object.fromEntries(next);
}

async function redactClassifierInput(
  input: ClassifierRequestContext,
  signal?: AbortSignal,
  seen = new Map<string, string>(),
  scan?: ScanOptions,
): Promise<ClassifierRequestContext> {
  assertClassifierInput(input);
  const text = redactSecretValues({ state: input.state, questions: input.questions });
  assertClassifierJson(text.questions);
  const detector = getClassifierSanitizer();
  let known: Set<string> | undefined;
  if (scan?.scope) {
    known = questionDigests.get(scan.scope) ?? new Set<string>();
    questionDigests.set(scan.scope, known);
  }
  const metrics = scan?.trace;
  const pending = new Map<string, string | undefined>();
  const collect = (value: string, catalog: boolean) => {
    if (seen.has(value) || pending.has(value)) return value;
    // Hash exact UTF-16 code units so lone surrogates cannot collide with U+FFFD.
    const digest = catalog && known ? createHash("sha256").update(value, "utf16le").digest("hex") : undefined;
    if (digest && known?.has(digest)) {
      if (metrics) metrics.staticCacheHits++;
      seen.set(value, value);
    } else {
      pending.set(value, digest);
    }
    return value;
  };
  signal?.throwIfAborted();
  mapStrings(text.state, value => collect(value, false));
  mapStrings(text.questions, value => collect(value, true));
  const values = [...pending.keys()];
  if (metrics) metrics.stringsScanned = values.length;
  const results = values.length
    ? await detector.sanitizeBatch(values, signal, metrics?.sanitizerWorker)
    : [];
  signal?.throwIfAborted();
  if (results.length !== values.length) throw new Error("Incomplete redaction batch");
  const additions = new Set<string>();
  for (const [i, value] of values.entries()) {
    const safe = results[i];
    if (typeof safe !== "string") throw new Error("Invalid redaction result");
    const digest = pending.get(value);
    if (digest && safe === value) additions.add(digest);
    seen.set(value, safe);
  }
  const lookup = (value: string) => {
    const safe = seen.get(value);
    if (safe === undefined) throw new Error("Missing redaction result");
    return safe;
  };
  const output = {
    ...input,
    state: mapStrings(text.state, lookup),
    questions: mapStrings(text.questions, lookup),
  };
  signal?.throwIfAborted();
  assertClassifierInput(output);
  const unchanged = output.state === input.state && output.questions === input.questions;
  // Publish only after a complete, uncancelled pass. State always runs first
  // with no cross-request reuse, even if it equals a previous question.
  if (known) {
    for (const digest of additions) {
      if (known.size >= MAX_QUESTION_DIGESTS) {
        const oldest = known.values().next().value;
        if (oldest) known.delete(oldest);
      }
      known.add(digest);
    }
  }
  return unchanged ? input : output;
}
async function classifyWithInput(
  classify: ClassifierRegistry["classify"],
  model: ClassifierModel<ClassifierApi>,
  input: ClassifierRequestContext,
  options?: Parameters<ModelRegistry["classify"]>[2],
): Promise<ClassifierResult> {
  const images = input.images;
  if (
    !images?.length ||
    model.provider !== OPENROUTER_PROVIDER_ID ||
    model.api !== "typesafe-system-one"
  )
    return classify(model, input, options);
  try {
    assertClassifierInput(input);
    if (!model.input.includes("image")) throw new Error("Unsupported classifier input");
  } catch {
    return {
      api: model.api,
      provider: model.provider,
      model: model.id,
      answers: {},
      stopReason: "error",
      errorMessage: "Invalid classifier image input",
      timestamp: Date.now(),
    };
  }
  const transport = options?.fetch ?? globalThis.fetch;
  // shortcut: bridge OpenRouter images until Pi's System One adapter supports them natively.
  const fetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const endpoint = new URL(
        typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
      );
      if (
        !endpoint.pathname.endsWith("/v1/systemone") ||
        endpoint.search ||
        init?.method !== "POST" ||
        typeof init.body !== "string"
      )
        throw new Error("Unexpected classifier image transport");
      const payload: unknown = JSON.parse(init.body);
      if (
        !isMatching({ model: model.id, state: RecordPattern, questions: RecordPattern }, payload) ||
        JSON.stringify(payload.state) !== JSON.stringify(input.state)
      )
        throw new Error("Unexpected classifier image payload");
      endpoint.pathname = `${endpoint.pathname.slice(0, -"/v1/systemone".length)}/alpha/decisions`;
      return transport(endpoint, {
        ...init,
        body: JSON.stringify({
          ...payload,
          state: [
            JSON.stringify(payload.state),
            ...images.map(({ data, mimeType }) => ({
              type: "image_url",
              image_url: { url: `data:${mimeType};base64,${data}` },
            })),
          ],
        }),
      });
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  return classify(model, { state: input.state, questions: input.questions }, { ...options, fetch });
}

const Probability = P.number.finite().between(0, 1);
const Answer = P.union(
  { type: "bool", probability: Probability },
  {
    type: "choice",
    choice: P.string,
    probabilities: P.record(P.string, Probability),
    confidence: Probability,
  },
  { type: "score", score: P.number.finite(), confidence: Probability },
);
export function normalizeClassifierAnswers(
  value: unknown,
  input: ClassifierContext,
): Record<string, ClassifierAnswer> {
  if (
    !isMatching({ answers: RecordPattern }, value) ||
    Object.keys(value.answers).length !== Object.keys(input.questions).length
  )
    throw new Error("Invalid Classifier answer set");
  const answers: Record<string, ClassifierAnswer> = Object.create(null);
  for (const [id, question] of Object.entries(input.questions)) {
    const answer = value.answers[id];
    if (
      !Object.hasOwn(value.answers, id) ||
      !isMatching(Answer, answer) ||
      answer.type !== question.type
    )
      throw new Error(`Invalid Classifier answer for ${id}`);
    answers[id] = match(answer)
      .returnType<ClassifierAnswer>()
      .with({ type: "bool" }, ({ probability }) => ({ type: "bool", probability }))
      .with({ type: "choice" }, ({ choice, probabilities, confidence }) => {
        const keys = Object.keys(question.criteria);
        const total = Object.values(probabilities).reduce(
          (sum, probability) => sum + probability,
          0,
        );
        if (
          !keys.includes(choice) ||
          Object.keys(probabilities).length !== keys.length ||
          keys.some((key) => !Object.hasOwn(probabilities, key)) ||
          Math.abs(total - 1) > 0.02 ||
          keys.some((key) => (probabilities[key] ?? 0) > (probabilities[choice] ?? 0))
        )
          throw new Error(`Invalid Classifier choice for ${id}`);
        return { type: "choice", choice, probabilities, confidence };
      })
      .with({ type: "score" }, ({ score, confidence }) => {
        if (question.type !== "score" || score < 0 || score > question.criteria.length - 1)
          throw new Error(`Invalid Classifier score for ${id}`);
        return { type: "score", score, confidence };
      })
      .exhaustive();
  }
  if (Buffer.byteLength(JSON.stringify(answers), "utf8") > 256_000)
    throw new Error("Oversized Classifier answers");
  return answers;
}

export function addClassifierUsage(
  total: Usage | undefined,
  next: Usage | undefined,
): Usage | undefined {
  if (!total) return next;
  if (!next) return total;
  return {
    input: total.input + next.input,
    output: total.output + next.output,
    cacheRead: total.cacheRead + next.cacheRead,
    cacheWrite: total.cacheWrite + next.cacheWrite,
    totalTokens: total.totalTokens + next.totalTokens,
    ...(total.cacheWrite1h === undefined && next.cacheWrite1h === undefined
      ? {}
      : { cacheWrite1h: (total.cacheWrite1h ?? 0) + (next.cacheWrite1h ?? 0) }),
    ...(total.reasoning === undefined && next.reasoning === undefined
      ? {}
      : { reasoning: (total.reasoning ?? 0) + (next.reasoning ?? 0) }),
    cost: {
      input: total.cost.input + next.cost.input,
      output: total.cost.output + next.cost.output,
      cacheRead: total.cost.cacheRead + next.cost.cacheRead,
      cacheWrite: total.cost.cacheWrite + next.cost.cacheWrite,
      total: total.cost.total + next.cost.total,
    },
  };
}

export function parseRetryAfter(value: string | null, nowMs = Date.now()): number | undefined {
  if (value === null) return undefined;
  const normalized = value.trim();
  if (/^\d+$/u.test(normalized))
    return Math.min(Number.MAX_SAFE_INTEGER, Number(normalized) * 1_000);
  if (/^[+-]?\d/u.test(normalized)) return undefined;
  const timestamp = Date.parse(normalized);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - nowMs) : undefined;
}

async function withinDeadline<T>(
  run: () => Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  return new Promise((resolve) => {
    const finish = (value: T | undefined) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => (signal.aborted ? undefined : run()))
      .then(finish, () => finish(undefined));
  });
}

export function createClassifierRequester(now: () => number = Date.now, agentDirectory?: string) {
  const states = new WeakMap<ClassifierRegistry, {
    cooldowns: Map<ClassifierProviderId, { until: number; failure: ClassifierFailure }>;
    timing: AttemptTiming;
    pending: InFlightClassifications;
  }>();
  return async function requestClassifier(
    registry: ClassifierRegistry,
    input: ClassifierRequestContext,
    options: ClassifierOptions = {},
  ): Promise<ClassifierRequestResult> {
    const entered = performance.now();
    let usage: Usage | undefined;
    const fail = (
      reason: ClassifierFailure["reason"],
      stage: ClassifierFailure["stage"],
      provider?: ClassifierProviderId,
      httpStatus?: number,
      retryAfterMs?: number,
    ): ClassifierFailure => ({
      ok: false,
      reason,
      stage,
      ...(provider ? { provider } : {}),
      ...(httpStatus === undefined ? {} : { httpStatus }),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(usage ? { usage } : {}),
    });
    if (options.signal?.aborted) return fail("caller-cancellation", "request");
    const context = options.settingsContext ?? registryContexts.get(registry);
    const settings = loadClassifierSettings(context, agentDirectory);
    if (!settings) return fail("invalid-config", "config");
    if (!settings.enabled) return fail("disabled", "config");
    try {
      assertClassifierInput(input);
    } catch {
      return fail("invalid-input", "config");
    }
    const requiresImages = (input.images?.length ?? 0) > 0;
    const preferences = resolveClassifierPreferences(
      settings.globalSettings,
      requiresImages ? "image" : "text",
    );
    if (!preferences) return fail("invalid-config", "config");
    const timeoutMs = options.timeoutMs ?? DEFAULT_CLASSIFIER_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fail("invalid-config", "config");
    let state = states.get(registry);
    if (!state) {
      state = { cooldowns: new Map(), timing: new AttemptTiming(), pending: new InFlightClassifications() };
      states.set(registry, state);
    }
    const { cooldowns, timing, pending } = state;
    return pending.run(registry, context, input, preferences, timeoutMs, options, async (signal, attemptStarted) => {
      const native: TurnClassifier = registry.classify;
      const classify = native.bind(registry);

      const trace = options.onTrace ? startTrace(timeoutMs, entered) : undefined;
      const deadline = entered + timeoutMs;
      const overall = new AbortController();
      const timer = setTimeout(() => overall.abort(), Math.max(1, Math.floor(deadline - performance.now())));
      const onAbort = () => overall.abort();
      signal.addEventListener("abort", onAbort, { once: true });
      let lastFailure: ClassifierFailure | undefined;
      let usefulFailure: ClassifierFailure | undefined;
      try {

        const candidates = preferences.flatMap((preference) => {
          const cooldown = cooldowns.get(preference.provider);
          if (cooldown && now() < cooldown.until) {
            trace?.data.skipped.push({ ...preference, reason: "cooldown" });
            lastFailure = { ...cooldown.failure, retryAfterMs: cooldown.until - now() };
            usefulFailure ??= lastFailure;
            return [];
          }
          cooldowns.delete(preference.provider);
          // Existing saved settings used the unprefixed latest alias; the native catalog prefixes it.
          const id =
            preference.provider === OPENROUTER_PROVIDER_ID &&
            preference.model === "typesafe/jev-latest"
              ? "~typesafe/jev-latest"
              : preference.model;
          const model = registry.findOfType("classifier", preference.provider, id);
          if (!model?.input.includes("text") || (requiresImages && !model.input.includes("image"))) {
            trace?.data.skipped.push({ ...preference, reason: "unavailable" });
            lastFailure = fail("model-unavailable", "config", preference.provider);
            return [];
          }
          const key = JSON.stringify([model.provider, model.id, requiresImages]);
          return [{ preference, model, key }];
        });
        const beforeScan = performance.now();
        if (trace) trace.data.preparationMs = Math.round(beforeScan - entered);
        if (!candidates.length) return usefulFailure ?? lastFailure ?? fail("model-unavailable", "config");
        if (beforeScan >= deadline) return fail("timeout", "request");
        // Sanitize once inside the overall deadline, before allocating model
        // time. A slow detector is not a failed authentication attempt.
        const dispatch = await withinDeadline<Dispatch>(async () => {
          const prepare = native[prepareDispatch];
          const scan = { scope: options.advisoryScope, trace: trace?.data };
          if (prepare) return prepare(input, overall.signal, scan);
          const sanitized = await redactClassifierInput(input, overall.signal, undefined, scan);
          return (model, requestOptions) => classifyWithInput(classify, model, sanitized, requestOptions);
        }, overall.signal);
        if (trace) trace.data.sanitizeMs = Math.round(performance.now() - beforeScan);
        if (!dispatch) return fail(signal.aborted ? "caller-cancellation" :
          overall.signal.aborted ? "timeout" : "invalid-input", "request");
        for (const [index, { preference, model, key }] of candidates.entries()) {
          const started = performance.now();
          const remaining = deadline - started;
          if (overall.signal.aborted || remaining <= 0)
            return fail(
              signal.aborted ? "caller-cancellation" : "timeout",
              "request",
              preference.provider,
            );
          // A previous attempt may have rate-limited another candidate on the same provider.
          const cooldown = cooldowns.get(preference.provider);
          if (cooldown && now() < cooldown.until) {
            trace?.data.skipped.push({ ...preference, reason: "cooldown" });
            lastFailure = { ...cooldown.failure, retryAfterMs: cooldown.until - now() };
            usefulFailure ??= lastFailure;
            continue;
          }
          const attempt = new AbortController();
          const onOverallAbort = () => attempt.abort();
          overall.signal.addEventListener("abort", onOverallAbort, { once: true });
          const eligible = candidates.slice(index)
            .filter(candidate => (cooldowns.get(candidate.preference.provider)?.until ?? -Infinity) <= now())
            .map(candidate => candidate.key);
          const allowance = timing.allowance(remaining, eligible, index === 0);
          const attemptTimer = allowance < remaining
            ? setTimeout(() => attempt.abort(), allowance) : undefined;
          const clock = trace?.begin(model.provider, model.id, started, allowance);
          let attemptedFetch = false;
          let httpStatus: number | undefined;
          let retryAfterMs: number | undefined;
          const transport = options.fetch ?? globalThis.fetch;
          // Observe only bounded status metadata; keep credentials and response parsing in Pi.
          const fetch = Object.assign(
            async (url: RequestInfo | URL, init?: RequestInit) => {
              // Synchronous work may delay timers. Never dispatch after the budget expires.
              if (performance.now() >= deadline) overall.abort();
              else if (performance.now() - started >= allowance) attempt.abort();
              attempt.signal.throwIfAborted();
              attemptStarted();
              attemptedFetch = true;
              clock?.dispatch();
              const response = await transport(url, init);
              clock?.mark("response");
              httpStatus = response.status;
              retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), now());
              return response;
            },
            { preconnect: globalThis.fetch.preconnect },
          );
          let result: ClassifierResult | undefined;
          try {
            // Our shared cooldown and fallback policy owns retries; avoid retrying the same primary first.
            const requestOptions = { signal: attempt.signal, maxRetries: 0, fetch };
            result = await withinDeadline(
              () => dispatch(model, requestOptions),
              attempt.signal,
            );
          } finally {

            if (attemptTimer !== undefined) clearTimeout(attemptTimer);
            overall.signal.removeEventListener("abort", onOverallAbort);
          }
          usage = addClassifierUsage(usage, result?.usage);
          if (attempt.signal.aborted || performance.now() >= deadline)
            lastFailure = fail(
              signal.aborted ? "caller-cancellation" : "timeout",
              httpStatus === undefined ? "request" : "body",
              preference.provider,
              httpStatus,
              retryAfterMs,
            );
          else if (httpStatus !== undefined && httpStatus >= 400)
            lastFailure = fail(
              "http-status",
              "request",
              preference.provider,
              httpStatus,
              retryAfterMs,
            );
          else if (result?.stopReason !== "stop")
            lastFailure = fail(
              attemptedFetch ? "request-failure" : "auth-failure",
              attemptedFetch ? "request" : "auth",
              preference.provider,
            );
          else {
            try {
              const answers = normalizeClassifierAnswers(result, input);
              timing.observe(key, performance.now() - started);
              clock?.finish("ok", httpStatus);
              return {
                ok: true,
                value: { answers },
                ...(usage ? { usage } : {}),
              };
            } catch {
              lastFailure = fail("invalid-response", "body", preference.provider);
            }
          }
          clock?.finish(lastFailure.reason, httpStatus);
          if (
            lastFailure.httpStatus === 429 &&
            lastFailure.retryAfterMs &&
            lastFailure.retryAfterMs > 0
          )
            cooldowns.set(preference.provider, {
              until: Math.min(Number.MAX_SAFE_INTEGER, now() + lastFailure.retryAfterMs),
              failure: {
                ok: false,
                stage: lastFailure.stage,
                reason: lastFailure.reason,
                provider: preference.provider,
                httpStatus: 429,
                retryAfterMs: lastFailure.retryAfterMs,
              },
            });
          if (overall.signal.aborted || signal.aborted) return lastFailure;
          if (lastFailure.stage !== "auth") usefulFailure ??= lastFailure;
        }
        const failure = lastFailure?.stage === "auth" ? (usefulFailure ?? lastFailure) : lastFailure;
        return failure
          ? { ...failure, ...(usage ? { usage } : {}) }
          : fail("model-unavailable", "config");
      } catch {
        return fail(
          signal.aborted
            ? "caller-cancellation"
            : overall.signal.aborted
              ? "timeout"
              : "request-failure",
          "request",
        );
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (trace) {
          trace.finish();
          try {
            options.onTrace?.(trace.data);
          } catch {
            // Diagnostics must not change the result of a billed classification.
          }
        }
      }
    });
  };
}

export const requestClassifier = createClassifierRequester();
