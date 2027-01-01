import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	readSession,
	selectRenderer,
	swaybgArgs,
	commandFor,
} from "../utils/wallpaper-session.ts";

test("automatic keeps an installed active renderer, then prefers swaybg", () => {
	assert.equal(
		selectRenderer("auto", ["swaybg", "hyprpaper"], ["hyprpaper"]),
		"hyprpaper",
	);
	assert.equal(selectRenderer("auto", ["hyprpaper", "swaybg"], []), "swaybg");
	assert.equal(selectRenderer("auto", ["hyprpaper"], ["swaybg"]), "hyprpaper");
	assert.throws(() => selectRenderer("auto", [], []), /Install/);
});

test("explicit choice overrides the active renderer and never silently falls back", () => {
	assert.equal(
		selectRenderer("swaybg", ["swaybg", "hyprpaper"], ["hyprpaper"]),
		"swaybg",
	);
	assert.throws(
		() => selectRenderer("hyprpaper", ["swaybg"], ["swaybg"]),
		/Install hyprpaper/,
	);
	assert.throws(
		() => selectRenderer("swaybg", ["hyprpaper"], []),
		/Install swaybg/,
	);
});

test("swaybg preserves arguments and applies the wildcard before per-output overrides", () => {
	const args = swaybgArgs(
		new Map([
			["DP-1", { path: "/a $b.png", fillMode: "contain" }],
			["__all__", { path: "/b.png", fillMode: "cover" }],
			["DP-2", { path: "/c.png", fillMode: "tile" }],
			["DP-3", { path: "/d.bmp", fillMode: "fill" }],
		]),
	);
	assert.deepEqual(args, [
		"-o",
		"*",
		"-i",
		"/b.png",
		"-m",
		"fill",
		"-o",
		"DP-1",
		"-i",
		"/a $b.png",
		"-m",
		"fit",
		"-o",
		"DP-2",
		"-i",
		"/c.png",
		"-m",
		"tile",
		"-o",
		"DP-3",
		"-i",
		"/d.bmp",
		"-m",
		"stretch",
	]);
});

test("existing Hyprpaper config seeds the first login; the saved layout then takes precedence", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "wallpaper-session-"));
	t.after(() => rm(root, { force: true, recursive: true }));
	const configPath = join(root, "legacy.conf");
	await writeFile(configPath, "wallpaper = DP-1,/old.png\n");
	const initial = await readSession(configPath, join(root, "layout.json"));
	assert.equal(initial.renderer, "auto");
	assert.equal(initial.assignments.get("DP-1")?.path, "/old.png");
	const statePath = join(root, "layout.json");
	const image = join(root, "span.bmp");
	await writeFile(image, "image");
	await writeFile(
		statePath,
		JSON.stringify({
			renderer: "swaybg",
			configPath,
			assignments: [{ monitor: "DP-2", path: image, fillMode: "fill" }],
		}),
	);
	const saved = await readSession(configPath, statePath);
	assert.equal(saved.renderer, "swaybg");
	assert.deepEqual(
		[...saved.assignments],
		[["DP-2", { path: image, fillMode: "fill" }]],
	);
	const oldPath = process.env.PATH;
	try {
		process.env.PATH = root;
		await assert.rejects(commandFor(saved, []), /Install swaybg/);
		await writeFile(join(root, "swaybg"), "#!/bin/sh\n", { mode: 0o700 });
		assert.deepEqual((await commandFor(saved, [])).args, [
			"-o",
			"DP-2",
			"-i",
			image,
			"-m",
			"stretch",
		]);
	} finally {
		process.env.PATH = oldPath;
	}
});
