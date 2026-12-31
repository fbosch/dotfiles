# Classifier settings

To disable classifier requests everywhere, set `classifier.enabled` to `false` in `~/.pi/agent/settings.json`:

```json
{
  "classifier": {
    "enabled": false
  }
}
```

Use the same setting in `<project>/.pi/settings.json` to opt out for a trusted project. Project `true` cannot override global `false`. An omitted switch defaults to `true`; malformed settings prevent requests.

Run `/reload` once after installing this extension. The policy re-reads settings before each request, so later switch changes need no reload. It covers the shared requester and native `modelRegistry.classify()`, including codemode `models.classify()`. Existing integrations retain their fallback or error behavior when classification is disabled. Ordinary chat-model calls are unaffected.

Pi starts a reusable local worker to scan strings for sensitive data. Interactive startup warms it with a fixed sample if classification is enabled. Other sessions start it on demand. Warmup sends no provider request. A prompt submitted immediately can still pay part of the initialization cost.

Pi checks secret fields before sending the worker one batch of distinct uncached strings. The worker scans each string separately. Cancellation removes queued work and stops an active batch between strings. Pi discards incomplete results. If the worker fails, affected requests stop before provider dispatch and the next scan starts a replacement. Session shutdown stops the worker.

In `classifier.latest.trace.sanitizerWorker`, `messages` counts batches sent and `queueMs` measures time waiting for the worker. For completed batches, `detectorMs` measures elapsed time inside the worker's scan loop. `overheadMs` is the rest of the round trip, including worker startup, message transfer and scheduling. These durations are part of `sanitizeMs`, not additional time. A cancelled batch may lack a completed timing sample.

Check `worker.patch` for `applied`, `original` or `unknown`. At startup the worker compares the resolved package's `src/personal-evidence.js` hash with the reviewed manifest. It reports its runtime, thread ID, agent-relative entry path, package version and SHA-256 when available. `batch` counts scans on that worker, including warmup.

`inputChars` and `maxStringChars` count UTF-16 code units sent to the detector, not tokens or prompt contents. `cpuMs` measures CPU used by the worker thread during the scan, or is null when unsupported. A gap between `detectorMs` and `cpuMs` can include scheduling delays and asynchronous waits. It does not prove CPU contention.

## Input-aware routing

Text and image requests start with Jev 1.16 on OpenRouter. Both try Jev 1.14 and then Luna Decisions if needed. Only text requests can use Microsoft Decision 1.

```json
{
  "classifier": {
    "providers": [
      { "provider": "openrouter", "model": "typesafe/jev-1.16" },
      { "provider": "openrouter", "model": "typesafe/jev-1.14" },
      { "provider": "openrouter", "model": "openai/gpt-6-luna-decisions" },
      { "provider": "openrouter", "model": "microsoft/microsoft-decision-1" }
    ],
    "imageProviders": [
      { "provider": "openrouter", "model": "typesafe/jev-1.16" },
      { "provider": "openrouter", "model": "typesafe/jev-1.14" },
      { "provider": "openrouter", "model": "openai/gpt-6-luna-decisions" }
    ]
  }
}
```

Each list accepts up to eight registered classifier models in fallback order. The requester checks the current registry's input capabilities before calling a model. Image requests never fall back to text-only models or omit an image to obtain an answer. Missing models or credentials produce an unavailable-classifier error. Provider cooldowns apply across both routes.

Requests run sequentially within one deadline (2,400 ms by default), including redaction. With multiple eligible models, the preferred model gets half the remaining time. Each fallback uses a moving average of successful response times for that model and input type, starting at 700 ms. It reserves at least a third of the remaining time for later candidates. The last eligible model gets the rest. A slow chain may still run out of time.

Identical concurrent inputs share one operation within the same requester, registry, context, transport, route and timeout. A late subscriber inherits the original deadline. Cancelling one caller leaves the others running. Pi reports usage once and discards results on completion. Timing estimates and provider cooldowns stay in memory, scoped to the requester and registry.

Run `/advisory-status` and inspect `classifier.latest.trace` for the latest batched request. `preparationMs` includes settings, validation and model lookup. `sanitizeMs` covers the shared redaction pass. Each attempt reports the model, start offset, allowance, elapsed time, last phase, dispatch status, HTTP status when available, and outcome. `providerSetupMs` includes authentication and adapter work before fetch. `networkMs` measures fetch through response headers. `responseMs` includes body processing and answer validation.

For skill and routing advisories, `stringsScanned` counts calls to the local detector and `staticCacheHits` counts repeated question strings it could skip. The session keeps up to 512 fingerprints of unchanged instructions, criteria and catalog metadata. It retains no text in this cache. Changed or redacted values require another scan. Prompt and activity data are checked on each request. Starting a session or reloading clears the cache.

`eventLoopDelayMs` estimates the largest scheduling delay observed during the request using a 10 ms timer. It overlaps the other measurements. A zero value does not rule out a stall. `overrunMs` measures completion past the request budget. A timeout before fetch does not establish an authentication failure.

For a judgment about an image attached to the latest user message, set `includeAttachedImages: true` on `typesafe_question`. Attachments are not included automatically in unrelated text-only judgments. Earlier turns' images are not reused when the latest user message has no images.

Programmatic callers can instead pass `images` alongside `state` and `questions`:

```ts
{
  state: { task: "Check screenshot" },
  images: [{ type: "image", data: "<base64>", mimeType: "image/png" }],
  questions: {
    readable: {
      type: "bool",
      instructions: "Is the screenshot readable?",
      criteria: { true: "Readable", false: "Not readable" },
    },
  },
}
```

Image input is bounded to four PNG, JPEG, or WebP blocks, each at most 5 MiB base64-encoded. State and questions retain their separate 64 KB limit. Attached and explicit images share the same bounds. All supplied state and images are sent to the selected provider; do not include secrets or sensitive data.

Jev accepts PNG and JPEG, not WebP. See [Jev image limits](https://docs.typesafe.ai/images#limits). The requester passes the original images to each candidate. All defaults use OpenRouter, so switching models cannot recover from an OpenRouter outage or provider cooldown.

Pi's current System One adapter rejects image input. The OpenRouter bridge converts images to the [documented multimodal Decisions format](https://openrouter.ai/docs/guides/community/multimodal-decisions) while retaining native authentication, question mapping, answer parsing, and usage accounting. Unexpected transport or payload shapes fail before sending. Remove the bridge when Pi supports OpenRouter images natively.

The opt-in installed-SDK test takes `PI_CLASSIFIER_RUNTIME_MODULE`, the absolute path to the installed Pi coding-agent SDK's `dist/index.js`. It probes both native and tool-facing paths with mocked HTTP, without launching a nested Pi sandbox or sending a billed request.

## Local output previews

[Bash output previews](../tool-output/settings.md) use deterministic excerpts and local artifacts, not a classifier. They require trusted-project opt-in through `toolOutput.enabled` and do not use `classifier.enabled`.
