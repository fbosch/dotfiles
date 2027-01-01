import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { restore } from "./utils/wallpaper-session.ts";

function uptimeMicros() {
	return Math.round(
		Number.parseFloat(readFileSync("/proc/uptime", "utf8")) * 1e6,
	);
}

function benchmark() {
	const started = uptimeMicros();
	return () => {
		try {
			const {
				XDG_RUNTIME_DIR,
				HYPRLAND_INSTANCE_SIGNATURE: id,
				XDG_STATE_HOME,
			} = process.env;
			if (!XDG_RUNTIME_DIR || !id || !/^[\w-]+$/.test(id)) return process.env;
			const root = join(
				XDG_STATE_HOME || join(homedir(), ".local/state"),
				"hypr-startup-benchmark",
			);
			if (readFileSync(join(root, "armed"), "utf8").trim() !== "desktop")
				return process.env;
			const campaign = readFileSync(join(root, "current"), "utf8").trim();
			if (!/^[\w.-]+$/.test(campaign) || campaign.startsWith("."))
				return process.env;
			const probe = join(root, "campaigns", campaign, "swaybg-timing.so");
			if (!existsSync(probe)) return process.env;
			const trace = join(XDG_RUNTIME_DIR, "hypr", id, "swaybg-timing");
			writeFileSync(
				trace,
				`launcher ${started} 0\nexec ${uptimeMicros()} 0\n`,
				{
					flag: "wx",
					mode: 0o600,
				},
			);
			// Only the renderer inherits the probe, not Bun, hyprctl or the user manager.
			return {
				...process.env,
				SWAYBG_STARTUP_TRACE: trace,
				LD_PRELOAD: [probe, process.env.LD_PRELOAD].filter(Boolean).join(":"),
			};
		} catch {
			// Missing or stale recorder state must never block wallpaper startup.
			return process.env;
		}
	};
}

restore(
	process.argv.includes("--restart"),
	process.argv.includes("--benchmark") ? benchmark() : undefined,
).catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
});
