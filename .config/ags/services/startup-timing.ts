import GLib from "gi://GLib?version=2.0";

export function bootTime(): string | undefined {
  try {
    const [ok, data] = GLib.file_get_contents("/proc/uptime");
    if (ok) return /^\d+\.\d+/.exec(new TextDecoder().decode(data))?.[0];
  } catch {
    // Missing benchmark clocks must not prevent the desktop from starting.
  }
  return undefined;
}

declare global {
  var agsBootstrapTimings: string[] | undefined;
}

function startTiming() {
  const entry = bootTime();
  const details = entry ? [`boundary.gjs-entry=${entry}`] : [];
  details.push(...(globalThis.agsBootstrapTimings ?? []));
  let previous = GLib.get_monotonic_time();
  function mark(phase: string) {
    const now = GLib.get_monotonic_time();
    details.push(`launch.${phase}=${now - previous}`);
    previous = now;
  }
  return { details, mark };
}

export const startupTiming = GLib.getenv("HYPR_STARTUP_BENCHMARK_SESSION")
  ? startTiming()
  : undefined;
