import { applyLayout, readSession } from "../../../local-wallpaper/src/utils/wallpaper-session";

export async function applyWallpaper(wallpaperPath: string, configPath: string) {
	const session = await readSession(configPath);
	await applyLayout(
		new Map([["__all__", { path: wallpaperPath, fillMode: "cover" }]]),
		configPath,
		session.renderer,
	);
}
