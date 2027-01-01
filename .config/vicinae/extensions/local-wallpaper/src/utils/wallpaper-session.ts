import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	access,
	constants,
	mkdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { createConnection } from "node:net";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
	buildHyprpaperConfig,
	parseWallpaperAssignments,
	type WallpaperConfig,
} from "./hyprpaper-config.ts";
import { getConnectedMonitors } from "./monitors.ts";
import { cacheWallpaperAssignments, swaybgLayout } from "./wallpaper-cache.ts";

const run = promisify(execFile);
const statePath = join(
	process.env.XDG_STATE_HOME || join(homedir(), ".local/state"),
	"vicinae/local-wallpaper/layout.json",
);
const defaultConfig = join(homedir(), ".config/hypr/hyprpaper.conf");
const modes = { cover: "fill", contain: "fit", tile: "tile", fill: "stretch" };
type Renderer = "swaybg" | "hyprpaper";
export type Preference = Renderer | "auto";
export type Layout = Map<string, WallpaperConfig>;
type Session = {
	renderer: Preference;
	configPath: string;
	assignments: Layout;
};

export function selectRenderer(
	preference: Preference,
	available: Renderer[],
	running: Renderer[],
) {
	if (preference !== "auto") {
		if (available.includes(preference)) return preference;
		throw new Error(
			`Install ${preference} or choose Automatic in Wallpaper preferences.`,
		);
	}
	for (const name of ["swaybg", "hyprpaper"] as const) {
		if (available.includes(name) && running.includes(name)) return name;
	}
	if (available.includes("swaybg")) return "swaybg";
	if (available.includes("hyprpaper")) return "hyprpaper";
	throw new Error("Install swaybg or Hyprpaper to apply wallpapers.");
}

export function swaybgArgs(layout: Layout) {
	const args: string[] = [];
	// Set the default before more specific output rules.
	const ordered = new Map(layout);
	const fallback = ordered.get("__all__");
	if (fallback) {
		args.push("-o", "*", "-i", fallback.path, "-m", modes[fallback.fillMode]);
		ordered.delete("__all__");
	}
	for (const [monitor, image] of ordered) {
		args.push("-o", monitor, "-i", image.path, "-m", modes[image.fillMode]);
	}
	return args;
}

async function optionalFile(path: string) {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return undefined;
		throw error;
	}
}

async function atomicWrite(path: string, text: string) {
	await mkdir(dirname(path), { recursive: true });
	const temp = join(dirname(path), `.${randomUUID()}.tmp`);
	try {
		await writeFile(temp, text, { flag: "wx", mode: 0o600 });
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
}

export async function readSession(
	configPath = defaultConfig,
	file = statePath,
): Promise<Session> {
	const saved = await optionalFile(file);
	if (!saved) {
		configPath = configPath.replace(/^~\//, `${homedir()}/`);
		return {
			renderer: "auto",
			configPath,
			assignments: parseWallpaperAssignments(
				(await optionalFile(configPath)) ?? "",
			),
		};
	}
	const { renderer, configPath: path, assignments } = JSON.parse(saved);
	if (
		!["auto", "swaybg", "hyprpaper"].includes(renderer) ||
		typeof path !== "string" ||
		!Array.isArray(assignments)
	) {
		throw new Error("Invalid saved wallpaper layout.");
	}
	const layout: Layout = new Map();
	for (const entry of assignments) {
		if (
			!entry ||
			typeof entry.monitor !== "string" ||
			typeof entry.path !== "string" ||
			!Object.keys(modes).includes(entry.fillMode) ||
			/[\r\n]/.test(entry.monitor + entry.path)
		) {
			throw new Error("Invalid saved wallpaper assignment.");
		}
		layout.set(entry.monitor, { path: entry.path, fillMode: entry.fillMode });
	}
	return { renderer, configPath: path, assignments: layout };
}

async function executable(name: Renderer) {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir.startsWith("/")) continue;
		const path = join(dir, name);
		try {
			await access(path, constants.X_OK);
			if ((await stat(path)).isFile()) return path;
		} catch {
			// Not installed in this PATH entry.
		}
	}
}

export async function commandFor(
	session: Session,
	running: Renderer[],
	generate = false,
) {
	const names: Renderer[] = ["swaybg", "hyprpaper"];
	const paths = {
		swaybg: await executable("swaybg"),
		hyprpaper: await executable("hyprpaper"),
	};
	const name = selectRenderer(
		session.renderer,
		names.filter((n) => paths[n]),
		running,
	);
	const binary = paths[name];
	if (!binary) throw new Error(`Cannot locate ${name}.`);
	if (session.assignments.size === 0)
		throw new Error("Apply a wallpaper in Vicinae first.");
	for (const [monitor, image] of session.assignments) {
		if (/[\r\n]/.test(monitor + image.path))
			throw new Error("Invalid wallpaper path or monitor.");
		await access(image.path, constants.R_OK);
	}
	if (name === "swaybg") {
		const monitors = await getConnectedMonitors();
		const layout = await swaybgLayout(session.assignments, monitors, generate);
		const args = swaybgArgs(layout);
		if (!generate || !monitors.length) return { name, binary, args };
		const sizes: Record<string, number> = {};
		for (const { path } of layout.values()) {
			sizes[path] = (await stat(path)).size;
		}
		const startup = {
			monitors: monitors.map(({ name, width, height, transform, scale }) => ({
				name,
				width,
				height,
				transform,
				scale,
			})),
			args,
			sizes,
		};
		return { name, binary, args, startup };
	}

	const base =
		(await optionalFile(session.configPath)) ?? "splash = false\nipc = true\n";
	const { stdout } = await run(binary, ["--version"]);
	const match = stdout.match(/(\d+)\.(\d+)\./);
	const legacy = match && Number(match[1]) === 0 && Number(match[2]) < 8;
	const config = buildHyprpaperConfig(
		base,
		session.assignments,
		legacy ? "legacy" : "block",
	);
	if (config !== base) await atomicWrite(session.configPath, config);
	return { name, binary, args: ["-c", session.configPath] };
}

// Only replace renderers owning a background in this Hyprland instance.
export async function activeRenderers() {
	const { stdout } = await run("hyprctl", ["-j", "layers"]);
	const layers: Record<
		string,
		{ levels: Record<string, { namespace: string; pid: number }[]> }
	> = JSON.parse(stdout);
	const owners = new Map<number, Renderer>();
	for (const output of Object.values(layers)) {
		for (const { namespace, pid } of output.levels["0"] ?? []) {
			if (!Number.isSafeInteger(pid) || pid <= 1) continue;
			const comm = (await optionalFile(`/proc/${pid}/comm`))?.trim();
			if (namespace === "hyprpaper" && comm === "hyprpaper")
				owners.set(pid, "hyprpaper");
			if (
				namespace === "wallpaper" &&
				(comm === "swaybg" || comm === ".swaybg-wrapped")
			)
				owners.set(pid, "swaybg");
		}
	}
	return owners;
}

// Subscribe before starting the renderer: systemd's exec acknowledgement alone
// doesn't mean it could decode the images or connect to this display.
async function replaceRenderer(
	command: Awaited<ReturnType<typeof commandFor>>,
	owners: Map<number, Renderer>,
) {
	const { binary, args, name } = command;
	const runtime = process.env.XDG_RUNTIME_DIR;
	const instance = process.env.HYPRLAND_INSTANCE_SIGNATURE;
	if (!runtime || !instance)
		throw new Error("Open Vicinae in a Hyprland session.");
	const events = createConnection(
		join(runtime, "hypr", instance, ".socket2.sock"),
	);
	const unit = `wallpaper-${randomUUID()}.service`;
	const ready = new Promise<void>((resolve, reject) => {
		let pending = "";
		events.setEncoding("utf8");
		events.on("error", reject);
		events.on("end", () => reject(new Error("Hyprland disconnected.")));
		events.on("data", (chunk) => {
			const lines = (pending + chunk).split("\n");
			pending = lines.pop() ?? "";
			const namespace = name === "swaybg" ? "wallpaper" : "hyprpaper";
			if (lines.includes(`openlayer>>${namespace}`)) resolve();
		});
	});
	const failure = new Error(
		`${name} did not display a wallpaper. Check the image format and connected monitors.`,
	);
	const timer = setTimeout(() => events.destroy(failure), 5000);
	try {
		await Promise.all([
			ready,
			run("systemd-run", [
				"--user",
				"--collect",
				"--quiet",
				"--service-type=exec",
				"--slice=session-graphical.slice",
				`--unit=${unit}`,
				"--property=PartOf=graphical-session.target",
				"--setenv=WAYLAND_DISPLAY",
				"--setenv=HYPRLAND_INSTANCE_SIGNATURE",
				"--setenv=XDG_RUNTIME_DIR",
				"--",
				binary,
				...args,
			]),
		]);
		const active = await activeRenderers();
		if (![...active].some(([pid, kind]) => kind === name && !owners.has(pid)))
			throw failure;
		for (const [pid, kind] of owners) {
			if (active.get(pid) === kind) process.kill(pid, "SIGTERM");
		}
	} catch (error) {
		await run("systemctl", ["--user", "stop", unit]).catch(() => undefined);
		throw error;
	} finally {
		clearTimeout(timer);
		events.destroy();
	}
}

export async function restore(
	restart: boolean,
	swaybgEnvironment?: () => NodeJS.ProcessEnv,
) {
	const session = await readSession();
	const owners = await activeRenderers();
	const command = await commandFor(session, [...owners.values()]);
	if (restart || owners.size) {
		await replaceRenderer(command, owners);
		return;
	}
	// Keep the renderer in the session scope created by Hyprland autostart.
	if (!process.execve)
		throw new Error("The wallpaper launcher requires Bun with execve support.");
	process.execve(
		command.binary,
		[command.binary, ...command.args],
		command.name === "swaybg" && swaybgEnvironment
			? swaybgEnvironment()
			: process.env,
	);
}

export async function applyLayout(
	assignments: Layout,
	configPath: string,
	renderer: Preference = "auto",
) {
	const owners = await activeRenderers();
	const session = {
		renderer,
		configPath: resolve(configPath.replace(/^~\//, `${homedir()}/`)),
		assignments: await cacheWallpaperAssignments(assignments),
	};
	const command = await commandFor(session, [...owners.values()], true);
	await replaceRenderer(command, owners);
	await saveSession(session, command);
}

// Commit the fast path with the canonical layout, never as a separate script.
export async function saveSession(
	session: Session,
	command: Awaited<ReturnType<typeof commandFor>>,
	file = statePath,
) {
	const json = JSON.stringify(
		{
			...session,
			swaybg: command.startup,
			assignments: Array.from(session.assignments, ([monitor, image]) => ({
				monitor,
				...image,
			})),
		},
		null,
		2,
	);
	await atomicWrite(file, `${json}\n`);
}
