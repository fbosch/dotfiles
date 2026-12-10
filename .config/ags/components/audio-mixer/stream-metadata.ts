import Gdk from "gi://Gdk?version=4.0";
import Gio from "gi://Gio?version=2.0";
import GLib from "gi://GLib?version=2.0";
import Gtk from "gi://Gtk?version=4.0";
import { resolveAppIcon, type IconRef } from "@/services/app-icons";
import { queryHyprlandJson } from "@/services/hyprland-ipc";
import { perf } from "@/services/performance-monitor";
import { getNumber, getText } from "./model";

interface HyprlandClient {
	class?: string;
	initialClass?: string;
	title?: string;
	initialTitle?: string;
	pid?: number;
}
const dynamicCacheTtlMs = 2000;
const inspectionCacheTtlMs = 30 * 1000;
let iconTheme: Gtk.IconTheme | null = null;
let hyprClients: { timestampMs: number; clients: HyprlandClient[] } | null =
	null;
const inspections = new Map<
	number,
	{ timestampMs: number; properties: Record<string, string> | null }
>();
const now = () => GLib.get_monotonic_time() / 1000;

function inspect(id: number): Record<string, string> | null {
	const cached = inspections.get(id);
	const nowMs = now();
	if (cached && nowMs - cached.timestampMs < inspectionCacheTtlMs)
		return cached.properties;
	for (const [cachedId, entry] of inspections)
		if (nowMs - entry.timestampMs >= inspectionCacheTtlMs)
			inspections.delete(cachedId);
	const mark = perf.start("audio-mixer-widget", "wpctlInspect");
	let ok = true;
	let error: string | undefined;
	try {
		const [, stdout] = GLib.spawn_command_line_sync(`wpctl inspect ${id}`);
		if (!stdout) return null;
		const properties: Record<string, string> = {};
		for (const line of new TextDecoder().decode(stdout).split("\n")) {
			const match = line.match(/^\s*\*?\s*([a-zA-Z0-9_.-]+)\s*=\s*"(.*)"\s*$/);
			if (match) properties[match[1]] = match[2];
		}
		const result = Object.keys(properties).length ? properties : null;
		inspections.set(id, { timestampMs: nowMs, properties: result });
		return result;
	} catch (cause) {
		ok = false;
		error = String(cause);
		inspections.set(id, { timestampMs: nowMs, properties: null });
		return null;
	} finally {
		mark.end(ok, error);
	}
}

function propertiesFor(object: unknown): Record<string, string> | null {
	for (const key of ["id", "node_id", "bound_id"]) {
		const id = getNumber(object, [key]);
		if (id === undefined) continue;
		const properties = inspect(Math.round(id));
		if (properties) return properties;
	}
	return null;
}

function clients(): HyprlandClient[] {
	if (hyprClients && now() - hyprClients.timestampMs < dynamicCacheTtlMs)
		return hyprClients.clients;
	const socket = queryHyprlandJson<HyprlandClient[]>("j/clients", {
		component: "audio-mixer-widget",
		metric: "hyprSocketClients",
	});
	if (socket) {
		hyprClients = { timestampMs: now(), clients: socket };
		return socket;
	}
	const mark = perf.start("audio-mixer-widget", "hyprctlClients");
	let ok = true;
	let error: string | undefined;
	try {
		const [, stdout] = GLib.spawn_command_line_sync("hyprctl clients -j");
		if (!stdout) return [];
		const result = JSON.parse(
			new TextDecoder().decode(stdout),
		) as HyprlandClient[];
		hyprClients = { timestampMs: now(), clients: result };
		return result;
	} catch (cause) {
		ok = false;
		error = String(cause);
		console.error("Failed to read Hyprland clients for audio mixer:", cause);
		return hyprClients?.clients ?? [];
	} finally {
		mark.end(ok, error);
	}
}

function ancestors(pid: number): Set<number> {
	const result = new Set<number>();
	let current: number | null = pid;
	for (let depth = 0; current !== null && depth < 32; depth += 1) {
		if (result.has(current)) break;
		result.add(current);
		try {
			const contents: Uint8Array | null = Gio.File.new_for_path(
				`/proc/${current}/stat`,
			).load_contents(null)[1];
			const text = contents ? new TextDecoder().decode(contents) : "";
			const end = text.lastIndexOf(")");
			const parent: number = Number(
				end < 0 ? Number.NaN : text.slice(end + 2).split(" ")[1],
			);
			current =
				Number.isFinite(parent) && parent > 0 ? Math.round(parent) : null;
		} catch {
			current = null;
		}
	}
	return result;
}

export function resolveStreamMetadata(object: unknown): {
	icon: IconRef | null;
	name?: string;
	appKey?: string;
} {
	// A similarly named stream can belong to a different app; inspect only known IDs.
	const node = propertiesFor(object);
	const clientId = getNumber(node, ["client.id"]);
	const owner = clientId === undefined ? null : inspect(Math.round(clientId));
	const appProperty = (keys: string[]) =>
		getText(object, keys) ?? getText(node, keys) ?? getText(owner, keys);
	const pid =
		getNumber(object, [
			"application.process.id",
			"application_process_id",
			"process_id",
			"pid",
		]) ??
		getNumber(node, ["application.process.id"]) ??
		getNumber(owner, ["application.process.id"]);
	const appId = appProperty([
		"application.id",
		"pipewire.access.portal.app_id",
		"application_id",
		"app_id",
	]);
	const appName = appProperty(["application.name", "application_name", "app_name"]);
	const binary = appProperty([
		"application.process.binary",
		"application_process_binary",
		"binary",
	]);
	let client: HyprlandClient | null = null;
	if (pid !== undefined) {
		const allClients = clients();
		client = allClients.find((candidate) => candidate.pid === pid) ?? null;
		if (!client) {
			const ancestorPids = ancestors(pid);
			client =
				allClients.find(
					(candidate) =>
						candidate.pid !== undefined && ancestorPids.has(candidate.pid),
				) ?? null;
		}
	}
	const mark = perf.start("audio-mixer-widget", "resolveAudioIcon");
	let ok = true;
	let error: string | undefined;
	try {
		if (!iconTheme) {
			const display = Gdk.Display.get_default();
			iconTheme = display ? Gtk.IconTheme.get_for_display(display) : null;
		}
		const windowClass = client?.initialClass?.trim() || client?.class?.trim();
		const appKey = appId
			? `id:${appId}`
			: binary
				? `binary:${JSON.stringify([binary, appName])}`
				: windowClass ? `class:${windowClass}` : undefined;
		const candidates = Array.from(
			new Set(
				[
					appId,
					appName,
					binary,
					client?.initialClass,
					client?.class,
					client?.title,
					client?.initialTitle,
					node?.["node.name"],
					node?.["media.name"],
					getText(object, ["name", "media_name", "description"]),
					getText(object, ["media.name", "node.name"]),
				].filter((value): value is string => Boolean(value?.trim())),
			),
		);
		return {
			icon: resolveAppIcon({
				candidates,
				directIcon: getText(object, [
					"icon_name",
					"icon",
					"application_icon_name",
				]),
				iconTheme,
			}),
			name: appName ?? client?.title?.trim(),
			appKey,
		};
	} catch (cause) {
		ok = false;
		error = String(cause);
		throw cause;
	} finally {
		mark.end(ok, error);
	}
}
