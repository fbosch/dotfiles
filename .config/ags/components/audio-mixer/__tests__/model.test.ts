import { describe, expect, test } from "bun:test";
import {
	audioRowObjects,
	groupPlaybackRows,
	setAudioRowVolume,
	toggleAudioRowMute,
	reconcileAudioSnapshot,
	meterSegments,
	snapToNormalVolume,
	sliderPositionToVolume,
	type AudioSnapshot,
	volumeToSliderPosition,
} from "../model";

function snapshot(volume = 50): AudioSnapshot {
	return {
		status: "ready",
		message: "",
		rows: {
			playback: [
				{
					id: "stream:1",
					name: "Player",
					icon: "",
					kind: "stream",
					tab: "playback",
					object: {},
					volume,
				},
			],
			output: [],
			input: [],
		},
	};
}

describe("volume slider mapping", () => {
	test("curves the normal range and keeps amplification linear", () => {
		const points = [
			[0.25, 37.79296875],
			[0.5, 74.53125],
			[8 / meterSegments, 100],
			[0.75, 112.5],
		] as const;

		for (const [position, volume] of points) {
			expect(sliderPositionToVolume(position)).toBeCloseTo(volume, 6);
			expect(volumeToSliderPosition(volume)).toBeCloseTo(position, 6);
		}
	});

	test("snaps adjustments within two percentage points of normal volume", () => {
		expect(snapToNormalVolume(98)).toBe(100);
		expect(snapToNormalVolume(102)).toBe(100);
		expect(snapToNormalVolume(97.99)).toBe(97.99);
		expect(snapToNormalVolume(102.01)).toBe(102.01);
	});

	test("keeps the slider endpoints stable", () => {
		expect(sliderPositionToVolume(0)).toBe(0);
		expect(sliderPositionToVolume(1)).toBe(150);
		expect(volumeToSliderPosition(0)).toBe(0);
		expect(volumeToSliderPosition(150)).toBe(1);
	});
});

describe("reconcileAudioSnapshot", () => {
	test("preserves active row wrappers when GTK rows can be reused", () => {
		const current = snapshot();
		const next = snapshot();
		next.rows.playback[0].object = current.rows.playback[0].object;
		const reconciled = reconcileAudioSnapshot(current, next, "playback");
		expect(reconciled.rows.playback).toBe(current.rows.playback);
	});

	test("accepts changed presentation state", () => {
		const current = snapshot();
		const next = snapshot(75);
		next.rows.playback[0].object = current.rows.playback[0].object;
		const reconciled = reconcileAudioSnapshot(current, next, "playback");
		expect(reconciled.rows.playback).toBe(next.rows.playback);
	});
});

function playback(id: string, volume: number, muted = false) {
	return {
		...snapshot(volume).rows.playback[0],
		id: `stream:${id}`,
		name: "Floorp",
		object: { volume: volume / 100, mute: muted },
		muted,
	};
}

describe("app playback groups", () => {
	test("groups by app identity rather than the displayed name", () => {
		const first = playback("1", 52);
		const second = playback("2", 58, true);
		const otherApp = playback("3", 30);
		const unidentified = playback("4", 45);
		const rows = groupPlaybackRows([
			{ row: first, appKey: "id:one" },
			{ row: second, appKey: "id:one" },
			{ row: otherApp, appKey: "id:two" },
			{ row: unidentified },
		]);

		expect(rows.map(({ id }) => id)).toEqual(["app:id:one", "app:id:two", "stream:4"]);
		expect(rows[0].volume).toBe(58);
		expect(rows[0].muted).toBe(false);
		expect(audioRowObjects(rows[0])).toEqual([first.object, second.object]);
	});

	test("sets a shared volume and mutes or unmutes every member", () => {
		const first = playback("1", 52);
		const second = playback("2", 58, true);
		const [app] = groupPlaybackRows([
			{ row: first, appKey: "id:one" },
			{ row: second, appKey: "id:one" },
		]);
		setAudioRowVolume(app, 98);
		expect(app.volume).toBe(100);
		expect([first.object.volume, second.object.volume]).toEqual([1, 1]);

		toggleAudioRowMute(app);
		expect([first.object.mute, second.object.mute]).toEqual([true, true]);
		const [refreshed] = groupPlaybackRows([
			{ row: { ...first, muted: first.object.mute }, appKey: "id:one" },
			{ row: { ...second, muted: second.object.mute }, appKey: "id:one" },
		]);
		expect(refreshed.muted).toBe(true);
		toggleAudioRowMute(refreshed);
		expect([first.object.mute, second.object.mute]).toEqual([false, false]);
	});

	test("replaces a group wrapper when stream membership changes without changing presentation", () => {
		const first = playback("1", 52);
		const second = playback("2", 52);
		const current = snapshot();
		current.rows.playback = groupPlaybackRows([{ row: first, appKey: "id:one" }]);
		const next = snapshot();
		next.rows.playback = groupPlaybackRows([
			{ row: first, appKey: "id:one" },
			{ row: second, appKey: "id:one" },
		]);

		const reconciled = reconcileAudioSnapshot(current, next, "playback");
		expect(reconciled.rows.playback).toBe(next.rows.playback);
		expect(audioRowObjects(reconciled.rows.playback[0])).toHaveLength(2);
	});
});
