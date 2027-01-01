#!/usr/bin/env -S ags run

// Evaluate before the application modules so their top-level work is timed.
import { bootTime, startupTiming } from "@/services/startup-timing";
import "ags/gtk4/app";
import {
	startComponentHost,
	type ComponentModule,
} from "@/services/component-host";
import { bundledCss } from "@/styles/bundled-css";
import { configureAgsTaskbarIdentity } from "@/services/taskbar-identity";
import GLib from "gi://GLib?version=2.0";

// A unique benchmark instance keeps fresh-process measurements isolated from the live shell.
const instanceName =
	GLib.getenv("AGS_MEMORY_BENCHMARK_INSTANCE") ?? "ags-bundled";

const componentTimes: string[] = [];
function recordStartupBenchmarkAgsReady(failures: number): void {
	try {
		if (instanceName !== "ags-bundled") return;
		const benchmarkSession = GLib.getenv("HYPR_STARTUP_BENCHMARK_SESSION");
		if (!benchmarkSession) return;
		const configuredStateHome = GLib.getenv("XDG_STATE_HOME");
		const stateHome = configuredStateHome || `${GLib.get_home_dir()}/.local/state`;
		if (!GLib.file_test(`${stateHome}/hypr-startup-benchmark/armed`, GLib.FileTest.EXISTS)) return;

		const uptime = bootTime();
		if (!uptime) return;
		const timestamp = uptime.padEnd(uptime.indexOf(".") + 10, "0");
		const recorder = `${GLib.get_home_dir()}/.config/hypr/benchmarks/startup-recorder.sh`;
		const marker = failures ? "ags-init-failed" : "ags-component-host-main-complete";
		const details = [
			`start=${GLib.getenv("HYPR_AGS_START") ?? ""}`,
			`artifact-start=${GLib.getenv("HYPR_AGS_ARTIFACT_START") ?? ""}`,
			`artifact-end=${GLib.getenv("HYPR_AGS_ARTIFACT_END") ?? ""}`,
			...["LOCK_WAIT", "LOCK_HELD", "BUN_START", "BUN_END", "HOST_EXEC"].map(
				key => `boundary.${key.toLowerCase().replace("_", "-")}=${GLib.getenv("HYPR_AGS_" + key) ?? ""}`,
			),
			...(startupTiming?.details ?? []),
			...componentTimes,
		];
		GLib.spawn_command_line_async(
			[recorder, "mark", benchmarkSession, marker, timestamp, ...details]
				.map((arg) => GLib.shell_quote(arg))
				.join(" "),
		);
	} catch (error) {
		console.error("[ags-bundled] Startup benchmark recorder failed:", error);
	}
}

declare global {
	var ConfirmDialog: ComponentModule;
	var VolumeIndicator: ComponentModule;
	var KeyboardSwitcher: ComponentModule;
	var StartMenu: ComponentModule;
	var WindowSwitcher: ComponentModule;
	var DesktopClock: ComponentModule;
	var CalendarWidget: ComponentModule;
	var AudioMixerWidget: ComponentModule;
	var PipSnapPreview: ComponentModule;
}

import "@/components/confirm-dialog/index.tsx";
import "@/components/volume-indicator/index.tsx";
import "@/components/keyboard-switcher/index.tsx";
import "@/components/start-menu/index.tsx";
import "@/components/window-switcher/index.tsx";
import "@/components/desktop-clock";
import "@/components/calendar/index.tsx";
import "@/components/audio-mixer/index.tsx";
import "@/components/pip-snap-preview.tsx";

startupTiming?.mark("bundle-evaluation");
configureAgsTaskbarIdentity();

startComponentHost({
	instanceName,
	css: bundledCss,
	onReady: recordStartupBenchmarkAgsReady,
	onInitialized: startupTiming
		? (name, elapsedUs) => componentTimes.push(`component.${name}=${elapsedUs}`)
		: undefined,
	components: [
		() => globalThis.ConfirmDialog,
		() => globalThis.VolumeIndicator,
		() => globalThis.KeyboardSwitcher,
		() => globalThis.StartMenu,
		() => globalThis.WindowSwitcher,
		() => globalThis.DesktopClock,
		() => globalThis.CalendarWidget,
		() => globalThis.AudioMixerWidget,
		() => globalThis.PipSnapPreview,
	],
	taskbarVisibilityComponents: [
		"start-menu",
		"calendar-widget",
		"audio-mixer-widget",
	],
});
