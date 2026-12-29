import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import { join } from "node:path";
import { isMatching, P } from "ts-pattern";

const isClient = isMatching({
  pid: P.number, mapped: P.boolean, hidden: P.boolean, visible: P.boolean,
  monitor: P.number, workspace: { id: P.number }, pinned: P.boolean,
});
const isMonitor = isMatching({
  id: P.number, dpmsStatus: P.boolean, activeWorkspace: { id: P.number },
  specialWorkspace: P.optional({ id: P.optional(P.number) }),
});

export function windowVisible(pid: number, clients: unknown, monitors: unknown): boolean | undefined {
  if (!Array.isArray(clients) || !Array.isArray(monitors)) return undefined;
  const windows = clients.filter(isClient).filter(window => window.pid === pid);
  if (!windows.length) return undefined;
  const outputs = monitors.filter(isMonitor);
  return windows.some(window => {
    if (!window.mapped || window.hidden || !window.visible) return false;
    const output = outputs.find(monitor => monitor.id === window.monitor);
    if (!output) return true;
    return output.dpmsStatus && (window.pinned || window.workspace.id === output.activeWorkspace.id ||
      window.workspace.id === output.specialWorkspace?.id);
  });
}

// Coalesce workspace transitions; a title change alone never changes visibility.
const relevant = /^(?:workspacev2|focusedmon|movewindowv2|moveworkspacev2|activespecialv2|fullscreen|openwindow|closewindow|monitoraddedv2|monitorremoved|activewindowv2|pin|changegroupactive|configreloaded|dpms)>>/;

export function watchTerminalVisibility(update: (visible: boolean | undefined) => void): () => void {
  const { WEZTERM_UNIX_SOCKET, HYPRLAND_INSTANCE_SIGNATURE, XDG_RUNTIME_DIR } = process.env;
  const pid = Number(WEZTERM_UNIX_SOCKET?.match(/\/gui-sock-(\d+)$/)?.[1]);
  if (!pid || !XDG_RUNTIME_DIR || !HYPRLAND_INSTANCE_SIGNATURE) {
    if (WEZTERM_UNIX_SOCKET) update(true);
    return () => {};
  }

  // A stale mux environment or unavailable compositor must not freeze a visible prompt.
  update(true);
  const events = createConnection(join(XDG_RUNTIME_DIR, "hypr", HYPRLAND_INSTANCE_SIGNATURE, ".socket2.sock"));
  const controller = new AbortController();
  let pending: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  function refresh() {
    clearTimeout(pending);
    const current = ++generation;
    pending = setTimeout(() => {
      execFile("hyprctl", ["--batch", "j/clients ; j/monitors"],
        { timeout: 1000, signal: controller.signal }, (error, stdout) => {
          if (current !== generation || controller.signal.aborted) return;
          if (error) return update(true);
          try {
            const [clients, monitors] = stdout.trim().split(/\n\s*\n(?=\[)/);
            update(clients && monitors ? windowVisible(pid, JSON.parse(clients), JSON.parse(monitors)) ?? true : true);
          } catch {
            update(true);
          }
        });
    }, 75);
  }
  let partial = "";
  events.setEncoding("utf8");
  events.once("connect", refresh);
  events.on("data", chunk => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    if (lines.some(line => relevant.test(line))) refresh();
  });
  function dispose() {
    clearTimeout(pending);
    controller.abort();
    events.destroy();
  }
  events.on("error", () => events.destroy());
  events.once("close", () => {
    if (!controller.signal.aborted) {
      dispose();
      update(true);
    }
  });
  return dispose;
}
