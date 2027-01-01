import { showToast, Toast } from "@vicinae/api";
import type { FillMode } from "../types";
import { getConnectedMonitors } from "./monitors";
import { createSpanWallpapers } from "./span-wallpaper";
import { applyLayout, readSession, type Preference, type Layout } from "./wallpaper-session";

export async function getCurrentWallpaperAssignments(configPath: string) {
	return (await readSession(configPath)).assignments;
}

export async function applyWallpaperCollection(
	configPath: string,
	renderer: Preference,
	entries: Array<{ monitor: string; path: string; fillMode: FillMode }>,
) {
	const layout: Layout = new Map();
	for (const { monitor, path, fillMode } of entries) layout.set(monitor, { path, fillMode });
	await applyLayout(layout, configPath, renderer);
}

/**
 * Sets a wallpaper as the current desktop background
 */
export async function setWallpaper(
	wallpaperPath: string,
	configPath: string,
	renderer: Preference,
	monitor?: string,
	fillMode: FillMode = "cover",
): Promise<void> {
	const monitorDisplay = monitor !== undefined ? ` on ${monitor}` : " on all monitors";

	const toast = await showToast({
		style: Toast.Style.Animated,
		title: "Setting wallpaper...",
		message: `${wallpaperPath}${monitorDisplay}`,
	});

	try {
		const assignments: Layout = new Map();
		if (monitor) {
			const current = await getCurrentWallpaperAssignments(configPath);
			const fallback = current.get("__all__");
			if (fallback) {
				const monitors = await getConnectedMonitors();
				if (!monitors.length) throw new Error("Could not read the connected monitors.");
				for (const output of monitors) assignments.set(output.name, fallback);
			}
			for (const [name, image] of current) {
				if (name !== "__all__") assignments.set(name, image);
			}
		}
		assignments.set(monitor ?? "__all__", { path: wallpaperPath, fillMode });
		await applyLayout(assignments, configPath, renderer);

		toast.style = Toast.Style.Success;
		toast.title = "Wallpaper applied";
		toast.message = `Set ${monitor ?? "all monitors"} to ${wallpaperPath}`;
		await toast.show();
	} catch (error) {
		toast.style = Toast.Style.Failure;
		toast.title = "Failed to set wallpaper";
		toast.message = error instanceof Error ? error.message : "Unknown error";
		await toast.show();
		throw error;
	}
}

export async function setSpanningWallpaper(
	wallpaperPath: string,
	configPath: string,
	renderer: Preference,
): Promise<void> {
	const toast = await showToast({
		style: Toast.Style.Animated,
		title: "Creating spanning wallpaper...",
	});

	try {
		const monitors = await getConnectedMonitors();
		const spanWallpapers = await createSpanWallpapers(wallpaperPath, monitors);
		const assignments = new Map<string, { path: string; fillMode: FillMode }>();
		for (const [monitor, path] of spanWallpapers) {
			assignments.set(monitor, { path, fillMode: "fill" });
		}

		await applyLayout(assignments, configPath, renderer);

		toast.style = Toast.Style.Success;
		toast.title = "Spanning wallpaper applied";
		toast.message = `Applied across ${monitors.length} monitors`;
		await toast.show();
	} catch (error) {
		toast.style = Toast.Style.Failure;
		toast.title = "Failed to span wallpaper";
		toast.message = error instanceof Error ? error.message : "Unknown error";
		await toast.show();
		throw error;
	}
}