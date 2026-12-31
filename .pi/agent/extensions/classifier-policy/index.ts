import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { installClassifierGate, prepareClassifier } from "../../lib/classifier";
import { closeClassifierSanitizer } from "../../lib/classifier-sanitizer";

export default function classifierPolicyExtension(pi: ExtensionAPI): void {
  let restore: (() => void) | undefined;
  let warmup: ReturnType<typeof setImmediate> | undefined;
  const bind = (_event: unknown, ctx: ExtensionContext) => {
    restore?.();
    restore = installClassifierGate(ctx.modelRegistry, ctx);
  };

  pi.on("session_start", (event, ctx) => {
    bind(event, ctx);
    if (warmup) clearImmediate(warmup);
    // Give interactive sessions a head start without awaiting the detector at
    // startup. Short-lived print and worker sessions keep the lazy path.
    if (ctx.mode === "tui") {
      warmup = setImmediate(() => {
        warmup = undefined;
        // Real requests still enforce the gate and fail closed on detector errors.
        void prepareClassifier(ctx).catch(() => {});
      });
    }
  });
  pi.on("before_agent_start", bind);
  pi.on("tool_call", bind);
  pi.on("session_shutdown", () => {
    if (warmup) clearImmediate(warmup);
    warmup = undefined;
    restore?.();
    restore = undefined;
    closeClassifierSanitizer();
  });
}
