import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cacheWallpaperAssignments, swaybgLayout } from "../utils/wallpaper-cache.ts";
import { buildHyprpaperConfig, parseWallpaperAssignments } from "../utils/hyprpaper-config.ts";

for (const monitors of [["__all__"], ["DP-2"], ["DP-2", "HDMI-A-2"]]) {
	test(`cached assignments survive source removal: ${monitors.join(", ")}`, async (t) => {
		const root = await mkdtemp(join(tmpdir(), "wallpaper-cache-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const source = join(root, "wallpaper.jpg");
		const cache = join(root, "cache");
		await writeFile(source, "image contents");
		const assignments = new Map(monitors.map((monitor) => [monitor, { path: source, fillMode: "contain" as const }]));
		const cached = await cacheWallpaperAssignments(assignments, cache);
		await rm(source);
		const persisted = parseWallpaperAssignments(buildHyprpaperConfig("", cached, "block"));
		for (const monitor of monitors) {
			const assignment = persisted.get(monitor)!;
			assert.equal(assignment.fillMode, "contain");
			assert.equal(await readFile(assignment.path, "utf8"), "image contents");
			assert.equal(assignments.get(monitor)!.path, source);
		}
		assert.equal((await readdir(cache)).length, 1);
		assert.deepEqual(await cacheWallpaperAssignments(cached, cache), cached);
	});
}

test("changed sources get new paths without replacing previously applied images", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "wallpaper-cache-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "wallpaper.png");
	const assignments = new Map([["DP-2", { path: source, fillMode: "fill" as const }]]);
	await writeFile(source, "first crop");
	const first = await cacheWallpaperAssignments(assignments, join(root, "cache"));
	await writeFile(source, "second crop");
	const second = await cacheWallpaperAssignments(assignments, join(root, "cache"));
	assert.notEqual(first.get("DP-2")!.path, second.get("DP-2")!.path);
	assert.equal(await readFile(first.get("DP-2")!.path, "utf8"), "first crop");
	assert.equal(await readFile(second.get("DP-2")!.path, "utf8"), "second crop");
});

test("unavailable sources reject instead of producing unusable assignments", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "wallpaper-cache-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await assert.rejects(cacheWallpaperAssignments(new Map([["DP-2", {
		path: join(root, "missing.jpg"), fillMode: "cover",
	}]]), join(root, "cache")), { code: "ENOENT" });
});

test("opaque PNGs share a lossless, reusable BMP across monitors and saved collections", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "wallpaper-cache-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "wallpaper [1].PNG");
	const cache = join(root, "images");
	const png = execFileSync("magick", ["-size", "127x73", "gradient:red-blue", "PNG24:-"]);
	await writeFile(source, png);
	const assignments = new Map([
		["DP-2", { path: source, fillMode: "fill" as const }],
		["HDMI-A-2", { path: source, fillMode: "contain" as const }],
	]);
	const first = await cacheWallpaperAssignments(assignments, cache);
	const bmp = first.get("DP-2")!.path;
	assert.match(bmp, /\.bmp$/);
	assert.equal(first.get("HDMI-A-2")!.path, bmp);
	assert.equal(first.get("HDMI-A-2")!.fillMode, "contain");
	assert.deepEqual(await readFile(source), png);
	const pixels = (input: Buffer) => execFileSync("magick", ["-", "-depth", "8", "rgb:-"], { input });
	assert.deepEqual(pixels(await readFile(bmp)), pixels(png));
	const before = await stat(bmp);
	assert.deepEqual(await cacheWallpaperAssignments(assignments, cache), first);
	assert.equal((await stat(bmp)).ino, before.ino);
	await rm(source);
	assert.deepEqual(await cacheWallpaperAssignments(first, cache), first);
	await writeFile(bmp, "truncated");
	await writeFile(source, png);
	await cacheWallpaperAssignments(assignments, cache);
	assert.deepEqual(pixels(await readFile(bmp)), pixels(png));
});

test("alpha, 16-bit and unconvertible PNGs keep their original bytes", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "wallpaper-cache-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "wallpaper.png");
	const assignments = new Map([["__all__", { path: source, fillMode: "cover" as const }]]);
	for (const image of [
		execFileSync("magick", ["-size", "16x16", "gradient:red-none", "PNG32:-"]),
		execFileSync("magick", ["-size", "16x16", "gradient:red-blue", "PNG48:-"]),
		execFileSync("magick", ["-size", "16x16", "gradient:red-blue", "PNG24:-"]).subarray(0, 40),
	]) {
		await writeFile(source, image);
		const path = (await cacheWallpaperAssignments(assignments, join(root, "cache"))).get("__all__")!.path;
		assert.match(path, /\.png$/);
		assert.deepEqual(await readFile(path), image);
	}
});

test("swaybg prepares physical output sizes without changing saved assignments", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "wallpaper-cache-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "gray.png");
	await writeFile(source, execFileSync("magick", ["-size", "128x72", "gradient:black-white",
		"-depth", "8", "-define", "png:color-type=0", "PNG:-"]));
	const layout = await cacheWallpaperAssignments(
		new Map([["__all__", { path: source, fillMode: "fill" as const }]]), join(root, "images"));
	const outputs = [
		{ name: "DP-2", width: 90, height: 45, transform: 0 },
		{ name: "HDMI-A-2", width: 60, height: 31, transform: 3 },
	];
	assert.deepEqual(await swaybgLayout(layout, outputs, false), layout);
	const prepared = await swaybgLayout(layout, outputs, true);
	assert.equal(layout.size, 1);
	assert.deepEqual(prepared.get("__all__"), layout.get("__all__"));
	for (const [name, width, height] of [["DP-2", 90, 45], ["HDMI-A-2", 31, 60]] as const) {
		const bmp = await readFile(prepared.get(name)!.path);
		assert.equal(bmp.readUInt32LE(18), width);
		assert.equal(bmp.readUInt32LE(22), height);
	}
	assert.deepEqual(await swaybgLayout(layout, outputs, false), prepared);
	const path = prepared.get("HDMI-A-2")!.path;
	await writeFile(path, "broken");
	assert.equal((await swaybgLayout(layout, outputs, false)).get("HDMI-A-2"), undefined);
	await swaybgLayout(layout, outputs, true);
	assert.equal((await readFile(path)).readUInt32LE(18), 31);
});

test("swaybg separates fill modes, preserves tiling and falls back on a size change", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "wallpaper-cache-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "wallpaper.jpg");
	await writeFile(source, execFileSync("magick", ["-size", "90x45", "xc:red", "jpg:-"]));
	const outputs = [{ name: "DP", width: 32, height: 32, transform: 0 }];
	for (const fillMode of ["cover", "contain", "tile"] as const) {
		const layout = await cacheWallpaperAssignments(new Map([["DP", { path: source, fillMode }]]), root);
		const path = (await swaybgLayout(layout, outputs, true)).get("DP")!.path;
		if (fillMode === "tile") {
			assert.equal(path, layout.get("DP")!.path);
			continue;
		}
		const top = execFileSync("magick", [path, "-crop", "1x1+0+0", "-depth", "8", "rgb:-"]);
		assert.equal(top[0] > 200, fillMode === "cover");
		assert.deepEqual(await swaybgLayout(layout, [{ ...outputs[0], width: 40 }], false), layout);
	}
});
