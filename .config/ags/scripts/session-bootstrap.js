import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Gtk from "gi://Gtk?version=4.0";

// Only the pinned GTK runtime may initialize before the publisher releases us.
const benchmark = GLib.getenv("HYPR_STARTUP_BENCHMARK_SESSION");
function bootTime() {
  try {
    const [ok, data] = GLib.file_get_contents("/proc/uptime");
    if (ok) return new TextDecoder().decode(data).split(" ")[0];
  } catch {
    // Recorder failures must not block startup.
  }
}

const entry = benchmark && bootTime();
const started = benchmark ? GLib.get_monotonic_time() : 0;
Gtk.init();
const initialized = benchmark ? GLib.get_monotonic_time() : 0;
const [ok, signal] = GLib.file_get_contents("/dev/stdin");
if (ok && new TextDecoder().decode(signal) === "ready\n") {
  const generation = GLib.getenv("AGS_RUNTIME_ARTIFACT_GENERATION_DIR");
  if (benchmark) {
    const released = GLib.get_monotonic_time();
    globalThis.agsBootstrapTimings = [
      ...(entry ? [`boundary.bootstrap-entry=${entry}`] : []),
      `launch.bootstrap-gtk=${initialized - started}`,
      `launch.publication-wait=${released - initialized}`,
    ];
  }
  const bundle = Gio.File.new_for_path(generation).get_child("ags-bundled-executable");
  await import(bundle.get_uri());
}
