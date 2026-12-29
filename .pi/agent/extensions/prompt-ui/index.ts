import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { getSandboxLaunchMode } from "../../lib/sandbox-mode";
import { installFloatingDialogs } from "./floating-dialogs";
import {
  type FooterCustomization,
  HIDDEN_FOOTER_STATUS_KEYS,
  loadFooterCustomization,
  renderSandboxFooterStatus,
} from "./footer-config";
import {
  completionGlowStrength,
  COMPLETION_GLOW_DURATION_MS,
  gutterFade,
  WORKING_FRAME_INTERVAL_MS,
  WORKING_SWEEP_FRAMES,
} from "./working-gutter";
import { watchTerminalVisibility } from "./terminal-visibility";

const WORKING_FADE_MS = 400;
const INTERRUPT_HOLD_MS = 600;
const INTERRUPT_FADE_MS = 400;
const PROFILE_STATUS_KEY = "auth-profile";
const STARTUP_TIME_STATUS_KEY = "startup-time";

export default function promptUi(pi: ExtensionAPI, watchVisibility = watchTerminalVisibility): void {
  let isWorking = false;
  let workingPulseIndex = 0;
  let workingPulse = 0;
  let fadeInStartedAt = 0;
  let fadeInFrom = 0;
  let fadeStartedAt = 0;
  let fadeFrom = 0;
  let interruptStartedAt: number | undefined;
  let interruptPulse = 0;
  let runInterrupted = false;
  let completionEligible = false;
  let completionStartedAt: number | undefined;
  let completionPulse = 0;
  let workingPulseTimer: ReturnType<typeof setTimeout> | undefined;
  let lastActivity = 0;
  let windowVisible: boolean | undefined;
  let stopVisibility = () => {};
  const canAnimate = () => windowVisible ?? terminalFocused;
  let activeTui: TUI | undefined;
  let terminalFocused = true;
  let disposeFocusListener = () => {};
  let sessionGeneration = 0;
  let disposePromptEditor = () => {};
  let disposeAgentMentionCache = () => {};
  let invalidateContextUsage = () => {};
  let disposeMentionListener = () => {};
  let getBranch = (): string | null => null;
  let getProfileName = (): string | undefined => undefined;
  let getStatuses = (): readonly string[] => [];
  let getPrimaryStatus = (): string => "";
  let getFileChangesStatus = (): string => "";
  const state = {
    isWorking: () => isWorking,
    getWorkingPulse: () => workingPulse,
    getWorkingPosition: () => workingPulseIndex / WORKING_SWEEP_FRAMES,
    getInterruptPulse: () => interruptPulse,
    getCompletionPulse: () => completionPulse,
    onInterrupt: () => {
      if (!isWorking) return;
      runInterrupted = true;
      interruptStartedAt = performance.now();
      interruptPulse = 1;
      if (canAnimate()) activeTui?.requestRender();
    },
    getBranch: () => getBranch(),
    getProfileName: () => getProfileName(),
    getStatuses: () => getStatuses(),
  };

  const stopWorkingPulse = () => {
    if (workingPulseTimer === undefined) return;
    clearTimeout(workingPulseTimer);
    workingPulseTimer = undefined;
  };

  const updateWorkingPulse = (steps: number) => {
    const now = performance.now();
    if (isWorking) {
      workingPulseIndex = (workingPulseIndex + steps) % WORKING_SWEEP_FRAMES;
      workingPulse = 1 - (1 - fadeInFrom) * gutterFade(now - fadeInStartedAt, WORKING_FADE_MS);
    } else {
      workingPulse = fadeFrom * gutterFade(now - fadeStartedAt, WORKING_FADE_MS);
    }
    if (interruptStartedAt !== undefined) {
      interruptPulse = gutterFade(now - interruptStartedAt - INTERRUPT_HOLD_MS, INTERRUPT_FADE_MS);
      if (interruptPulse === 0) interruptStartedAt = undefined;
    }
    if (completionStartedAt !== undefined) {
      const elapsed = now - completionStartedAt;
      completionPulse = completionGlowStrength(elapsed);
      if (elapsed >= COMPLETION_GLOW_DURATION_MS) completionStartedAt = undefined;
    }
  };

  const startWorkingPulse = () => {
    if (
      !canAnimate() ||
      activeTui === undefined ||
      workingPulseTimer !== undefined ||
      (!isWorking && workingPulse === 0 && interruptPulse === 0 && completionStartedAt === undefined)
    ) {
      return;
    }
    // Skip alternate frames during quiet waits without slowing the 1.2-second sweep.
    const steps = isWorking && interruptStartedAt === undefined && performance.now() - lastActivity >= 2000 ? 2 : 1;
    workingPulseTimer = setTimeout(() => {
      workingPulseTimer = undefined;
      updateWorkingPulse(steps);
      // Only the gutter changed. Regular and unpatched Pi renderers need a normal frame.
      if (activeTui && "requestDockRender" in activeTui && typeof activeTui.requestDockRender === "function") {
        activeTui.requestDockRender();
      } else {
        activeTui?.requestRender();
      }
      if (!isWorking && workingPulse === 0 && interruptPulse === 0 && completionStartedAt === undefined) {
        endVisibilityWatch();
      } else {
        startWorkingPulse();
      }
    }, WORKING_FRAME_INTERVAL_MS * steps);
  };

  const syncVisibility = (wasVisible: boolean) => {
    if (wasVisible === canAnimate()) return;
    if (!canAnimate()) {
      stopWorkingPulse();
      if (!isWorking) endVisibilityWatch();
      return;
    }
    updateWorkingPulse(0);
    startWorkingPulse();
    activeTui?.requestRender();
  };

  const endVisibilityWatch = () => {
    // A hidden window may return without a focus event after the agent has settled.
    if (windowVisible === false && !isWorking) {
      workingPulse = interruptPulse = completionPulse = 0;
      fadeFrom = 0;
      interruptStartedAt = completionStartedAt = undefined;
      activeTui?.requestRender();
    }
    stopVisibility();
    stopVisibility = () => {};
    windowVisible = undefined;
  };

  const markActivity = () => { lastActivity = performance.now(); };

  pi.on("agent_start", () => {
    stopWorkingPulse();
    endVisibilityWatch();
    markActivity();
    isWorking = true;
    if (activeTui) {
      stopVisibility = watchVisibility(visible => {
        const wasVisible = canAnimate();
        windowVisible = visible;
        syncVisibility(wasVisible);
      });
    }
    if (workingPulse === 0) workingPulseIndex = 0;
    fadeInFrom = workingPulse;
    fadeInStartedAt = performance.now();
    interruptStartedAt = undefined;
    interruptPulse = 0;
    runInterrupted = false;
    completionEligible = false;
    completionStartedAt = undefined;
    completionPulse = 0;
    startWorkingPulse();
    if (canAnimate()) activeTui?.requestRender();
  });

  // agent_end can precede retries and boundary continuations; only final settlement shows completion.
  pi.on("agent_before_settle", (event) => {
    completionEligible = event.outcome === "completed";
  });

  pi.on("agent_settled", () => {
    // Boundary edits commit after message_end, so refresh again at final settlement.
    invalidateContextUsage();
    if (isWorking) {
      // Fade from the last displayed frame rather than snapping or restarting the pulse.
      fadeFrom = workingPulse;
      fadeStartedAt = performance.now();
      isWorking = false;
      if (completionEligible && !runInterrupted) {
        completionStartedAt = performance.now();
        completionPulse = 0;
      }
    }
    stopWorkingPulse();
    if (canAnimate()) {
      activeTui?.requestRender();
      startWorkingPulse();
    }
    if (workingPulseTimer === undefined) endVisibilityWatch();
  });

  // Custom compaction can finish after agent_settled; redraw the live usage counter then.
  pi.on("session_compact", () => {
    invalidateContextUsage();
    activeTui?.requestRender();
  });

  pi.on("message_start", () => invalidateContextUsage());
  pi.on("message_update", () => {
    markActivity();
    invalidateContextUsage();
  });
  pi.on("tool_execution_start", markActivity);
  pi.on("tool_execution_update", markActivity);
  pi.on("tool_execution_end", markActivity);
  pi.on("message_end", () => invalidateContextUsage());
  pi.on("session_tree", () => {
    invalidateContextUsage();
    activeTui?.requestRender();
  });
  pi.on("session_shutdown", () => {
    sessionGeneration += 1;
    stopWorkingPulse();
    endVisibilityWatch();
    disposeFocusListener();
    disposeFocusListener = () => {};
    isWorking = false;
    workingPulse = 0;
    interruptStartedAt = undefined;
    interruptPulse = 0;
    runInterrupted = false;
    completionEligible = false;
    completionStartedAt = undefined;
    completionPulse = 0;
    disposePromptEditor();
    disposePromptEditor = () => {};
    invalidateContextUsage = () => {};
    disposeMentionListener();
    disposeMentionListener = () => {};
    disposeAgentMentionCache();
    disposeAgentMentionCache = () => {};
    activeTui = undefined;
  });

  pi.on("session_start", async (_event, ctx) => {
    const generation = ++sessionGeneration;
    stopWorkingPulse();
    endVisibilityWatch();
    completionEligible = false;
    completionStartedAt = undefined;
    completionPulse = 0;
    disposeFocusListener();
    disposeFocusListener = () => {};
    disposePromptEditor();
    disposePromptEditor = () => {};
    invalidateContextUsage = () => {};
    disposeMentionListener();
    disposeMentionListener = () => {};
    disposeAgentMentionCache();
    disposeAgentMentionCache = () => {};
    activeTui = undefined;
    if (!ctx.hasUI) return;

    if (ctx.mode === "tui") {
      // Observe without consuming: Pi still needs focus reports for its own cleanup.
      disposeFocusListener = ctx.ui.onTerminalInput((data): undefined => {
        if (data !== "\u001b[I" && data !== "\u001b[O") return;
        const focused = data === "\u001b[I";
        const wasVisible = canAnimate();
        terminalFocused = focused;
        syncVisibility(wasVisible);
      });
    }

    disposeMentionListener = pi.events.on("dotfiles:mentions-changed", () => {
      activeTui?.invalidate();
      activeTui?.requestRender();
    });
    const { loadTypoCorrectionRules } = await import("../typo-abolish");
    const { AgentMentionCache } = await import("../mentions/agent-mentions");
    const agentMentionCache = new AgentMentionCache(
      ctx.cwd,
      getAgentDir(),
      ctx.isProjectTrusted?.() ?? false,
    );
    await agentMentionCache.start();
    if (generation !== sessionGeneration) {
      agentMentionCache.dispose();
      return;
    }
    disposeAgentMentionCache = () => agentMentionCache.dispose();
    const typoRules = loadTypoCorrectionRules();
    const {
      FILE_CHANGES_STATUS_KEY,
      MCP_STATUS_KEY,
      PromptEditor,
      renderFooterStatus,
      renderPromptHints,
    } = await import("./prompt-editor");
    if (generation !== sessionGeneration) return;

    let footerCustomization: FooterCustomization | undefined;
    try {
      footerCustomization = loadFooterCustomization(ctx);
    } catch (error) {
      ctx.ui.notify?.(
        `Could not load footer customization: ${error instanceof Error ? error.message : String(error)}`,
        "warning",
      );
    }

    installFloatingDialogs(ctx.ui);
    ctx.ui.setWorkingVisible(false);
    ctx.ui.setFooter((tui, theme, footerData) => {
      getBranch = () => footerData.getGitBranch();
      getProfileName = () => footerData.getExtensionStatuses().get(PROFILE_STATUS_KEY);
      getStatuses = () =>
        [...footerData.getExtensionStatuses().entries()]
          .filter(
            ([key]) =>
              HIDDEN_FOOTER_STATUS_KEYS.has(key) === false &&
              key !== PROFILE_STATUS_KEY &&
              key !== FILE_CHANGES_STATUS_KEY &&
              key !== MCP_STATUS_KEY &&
              key !== STARTUP_TIME_STATUS_KEY,
          )
          .map(([key, status]) => renderFooterStatus(theme, key, status));
      getPrimaryStatus = () => {
        const status = footerData.getExtensionStatuses().get(MCP_STATUS_KEY);
        return [
          status === undefined ? "" : renderFooterStatus(theme, MCP_STATUS_KEY, status),
          renderSandboxFooterStatus(theme, getSandboxLaunchMode()),
        ]
          .filter(Boolean)
          .join(" · ");
      };
      getFileChangesStatus = () => {
        const status = footerData.getExtensionStatuses().get(FILE_CHANGES_STATUS_KEY);
        return status === undefined
          ? ""
          : renderFooterStatus(theme, FILE_CHANGES_STATUS_KEY, status);
      };
      const unsubscribe = footerData.onBranchChange(() => tui.requestRender());

      return {
        render: (width) => [
          renderPromptHints(
            theme,
            state,
            ctx.cwd,
            width,
            getPrimaryStatus(),
            getFileChangesStatus(),
            footerCustomization,
          ),
        ],
        invalidate: () => tui.requestRender(),
        dispose: () => {
          unsubscribe();
          getBranch = () => null;
          getProfileName = () => undefined;
          getStatuses = () => [];
          getPrimaryStatus = () => "";
          getFileChangesStatus = () => "";
        },
      };
    });

    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor = new PromptEditor(
        tui,
        theme,
        keybindings,
        pi,
        ctx,
        state,
        typoRules,
        agentMentionCache,
      );
      disposePromptEditor = () => editor.dispose();
      invalidateContextUsage = () => editor.invalidateContextUsage();
      activeTui = tui;
      startWorkingPulse();
      return editor;
    });
  });
}
