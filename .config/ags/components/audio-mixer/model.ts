import type { IconRef } from "@/services/app-icons";

export type AudioMixerTab = "playback" | "output" | "input";
export type BackendStatus = "loading" | "ready" | "unavailable" | "error";
export type RowKind = "stream" | "endpoint" | "device";

export interface AudioRow {
	id: string;
	name: string;
	icon: string;
	iconRef?: IconRef | null;
	kind: RowKind;
	tab: AudioMixerTab;
	object: any;
	streamObjects?: readonly AudioRow["object"][];
	volume?: number;
	muted?: boolean;
	isDefault?: boolean;
}

export interface AudioSnapshot {
	status: BackendStatus;
	message: string;
	rows: Record<AudioMixerTab, AudioRow[]>;
}

export interface AudioBackend {
	init(): void;
	setActive(active: boolean): void;
	refresh(): void;
	stop(): void;
	setVolume(row: AudioRow, volume: number): void;
	toggleMute(row: AudioRow): void;
	setDefault(row: AudioRow): void;
}

export const tabs: Array<{ id: AudioMixerTab; label: string; icon: string }> = [
	{ id: "playback", label: "Playback", icon: "\uE768" },
	{ id: "output", label: "Output", icon: "\uE995" },
	{ id: "input", label: "Input", icon: "\uE720" },
];

export const maxVolume = 150;
export const meterSegments = 12;
export const normalVolume = 100;
const normalVolumeSnapThreshold = 2;
// Curve the normal range, then keep the 100–150% amplification range linear.
const volumeSliderBezierStart = 0.35;
const volumeSliderBezierEnd = 0.65;
const volumeLevelIcons = [
	"\uE992",
	"\uE993",
	"\uE994",
	"\uE994",
	"\uE995",
	"\uE995",
];

export function emptyRows(): Record<AudioMixerTab, AudioRow[]> {
	return { playback: [], output: [], input: [] };
}

export function emptySnapshot(
	message: string,
	status: BackendStatus,
): AudioSnapshot {
	return { status, message, rows: emptyRows() };
}

export function audioRowObjects(row: AudioRow): readonly AudioRow["object"][] {
	return row.streamObjects ?? [row.object];
}

export function groupPlaybackRows(
	streams: ReadonlyArray<{ row: AudioRow; appKey?: string }>,
): AudioRow[] {
	const groups = new Map<string, AudioRow[]>();
	const rows: AudioRow[] = [];
	for (const { row, appKey } of streams) {
		if (!appKey) {
			rows.push(row);
			continue;
		}
		const id = `app:${appKey}`;
		const members = groups.get(id);
		if (members) members.push(row);
		else groups.set(id, [row]);
	}
	for (const [id, members] of groups) {
		const [first] = members;
		const volumes = members.flatMap(({ volume }) =>
			volume === undefined ? [] : [volume],
		);
		rows.push({
			...first,
			id,
			streamObjects: members.map(({ object }) => object),
			// Show the loudest configured stream until the app slider sets a shared level.
			volume: volumes.length ? Math.max(...volumes) : undefined,
			muted: members.some(({ muted }) => muted !== undefined)
				? members.every(({ muted }) => muted === true)
				: undefined,
		});
	}
	return rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function setAudioRowVolume(row: AudioRow, volume: number): void {
	row.volume = clamp(snapToNormalVolume(volume));
	const backendVolume = row.volume / 100;
	for (const object of audioRowObjects(row)) {
		if (typeof object?.set_volume === "function") object.set_volume(backendVolume);
		else object.volume = backendVolume;
	}
}

export function toggleAudioRowMute(row: AudioRow): void {
	const objects = audioRowObjects(row);
	const muted = !(row.muted ?? objects.every(
		(object) => getBoolean(object, ["mute", "muted"]) === true,
	));
	row.muted = muted;
	for (const object of objects) {
		if (typeof object?.set_mute === "function") object.set_mute(muted);
		else if (typeof object?.set_muted === "function") object.set_muted(muted);
		else object.mute = muted;
	}
}

function audioPresentationKey(
	snapshot: AudioSnapshot,
	tab: AudioMixerTab,
): string {
	return JSON.stringify({
		status: snapshot.status,
		message: snapshot.message,
		rows: snapshot.rows[tab].map(
			({ id, name, icon, iconRef, kind, volume, muted, isDefault }) => ({
				id,
				name,
				icon,
				iconRef,
				kind,
				volume,
				muted,
				isDefault,
			}),
		),
	});
}

function haveSameAudioObjects(
	current: AudioRow[],
	next: AudioRow[],
): boolean {
	return (
		current.length === next.length &&
		current.every((row, index) => {
			const candidate = next[index];
			if (row.id !== candidate?.id) return false;
			const members = audioRowObjects(row);
			const nextMembers = audioRowObjects(candidate);
			return members.length === nextMembers.length &&
				members.every((object, memberIndex) => object === nextMembers[memberIndex]);
		})
	);
}

export function reconcileAudioSnapshot(
	current: AudioSnapshot,
	next: AudioSnapshot,
	tab: AudioMixerTab,
): AudioSnapshot {
	const currentRows = current.rows[tab];
	const nextRows = next.rows[tab];
	if (
		audioPresentationKey(current, tab) !== audioPresentationKey(next, tab) ||
		haveSameAudioObjects(currentRows, nextRows) === false
	)
		return next;
	return {
		...next,
		rows: { ...next.rows, [tab]: currentRows },
	};
}

export function clamp(value: number, max = maxVolume): number {
	return Math.max(0, Math.min(max, Math.round(value)));
}

export function clampFloat(value: number, max = maxVolume): number {
	return Math.max(0, Math.min(max, value));
}

export function snapToNormalVolume(value: number): number {
	return Math.abs(value - normalVolume) <= normalVolumeSnapThreshold
		? normalVolume
		: value;
}

function cubicBezierValue(position: number): number {
	const remaining = 1 - position;
	return (
		3 * remaining * remaining * position * volumeSliderBezierStart +
		3 * remaining * position * position * volumeSliderBezierEnd +
		position * position * position
	);
}

function sliderCurveValue(position: number, max: number): number {
	const normalPosition = Math.min(1, normalVolume / max);
	if (normalPosition === 1) return cubicBezierValue(position);
	if (position <= normalPosition)
		return cubicBezierValue(position / normalPosition) * normalPosition;

	const upperPosition = (position - normalPosition) / (1 - normalPosition);
	return normalPosition + upperPosition * (1 - normalPosition);
}

export function volumeToSliderPosition(
	volume: number,
	max = maxVolume,
): number {
	const normalPosition = Math.min(1, normalVolume / max);
	const target = clampFloat(volume, max) / max;
	if (target === 0 || target >= normalPosition) return target;

	const lowerTarget = target / normalPosition;
	let low = 0;
	let high = 1;
	// A general Bézier curve has no simple inverse, so solve its monotonic range numerically.
	for (let iteration = 0; iteration < 24; iteration += 1) {
		const midpoint = (low + high) / 2;
		if (cubicBezierValue(midpoint) < lowerTarget) low = midpoint;
		else high = midpoint;
	}
	return ((low + high) / 2) * normalPosition;
}

export function sliderPositionToVolume(
	position: number,
	max = maxVolume,
): number {
	const normalized = Math.max(0, Math.min(1, position));
	return sliderCurveValue(normalized, max) * max;
}

function asArray<T>(value: unknown): T[] {
	if (!value) return [];
	if (Array.isArray(value)) return value as T[];
	try {
		const list = value as {
			get_n_items?: () => number;
			get_item?: (index: number) => T;
			length?: unknown;
		};
		if (
			typeof list.get_n_items === "function" &&
			typeof list.get_item === "function"
		)
			return Array.from({ length: list.get_n_items() }, (_, index) =>
				list.get_item?.(index),
			).filter((item): item is T => item !== undefined);
		const length = Number(list.length ?? 0);
		if (Number.isFinite(length) && length > 0)
			return Array.from(
				{ length },
				(_, index) => (value as Record<number, T>)[index],
			);
	} catch {
		// GIR containers do not all expose a compatible list API.
	}
	return [];
}

export function getText(object: any, keys: string[]): string | undefined {
	for (const key of keys)
		try {
			const getter = object?.[`get_${key}`];
			const value =
				typeof getter === "function"
					? getter.call(object)
					: (object?.[key] ?? object?.get_property?.(key));
			if (typeof value === "string" && value.trim()) return value.trim();
		} catch {
			/* Probe optional GIR fields. */
		}
	return undefined;
}

export function getBoolean(object: any, keys: string[]): boolean | undefined {
	for (const key of keys)
		try {
			const getter = object?.[`get_${key}`];
			const value =
				typeof getter === "function" ? getter.call(object) : object?.[key];
			if (typeof value === "boolean") return value;
		} catch {
			/* Probe optional GIR fields. */
		}
	return undefined;
}

export function getNumber(object: any, keys: string[]): number | undefined {
	for (const key of keys)
		try {
			const getter = object?.[`get_${key}`];
			const value =
				typeof getter === "function"
					? getter.call(object)
					: (object?.[key] ?? object?.get_property?.(key));
			const number =
				typeof value === "number"
					? value
					: typeof value === "string" && value.trim()
						? Number(value)
						: Number.NaN;
			if (Number.isFinite(number)) return number;
		} catch {
			/* Probe optional GIR fields. */
		}
	return undefined;
}

export function getList<T>(object: any, keys: string[]): T[] {
	for (const key of keys)
		try {
			const getter = object?.[`get_${key}`];
			const list = asArray<T>(
				typeof getter === "function" ? getter.call(object) : object?.[key],
			);
			if (list.length) return list;
		} catch {
			/* Probe optional GIR lists. */
		}
	return [];
}

export function objectId(object: any, fallback: string): string {
	const numeric = getNumber(object, ["serial", "id"]);
	return numeric === undefined
		? (getText(object, ["serial", "id", "name", "description"]) ?? fallback)
		: String(Math.round(numeric));
}

export function sameAudioObject(a: any, b: any): boolean {
	if (!a || !b) return false;
	return (
		a === b || (objectId(a, "") !== "" && objectId(a, "") === objectId(b, ""))
	);
}

export function displayName(object: any, fallback: string): string {
	return (
		getText(object, [
			"description",
			"name",
			"nick",
			"media_name",
			"application_name",
		]) ?? fallback
	);
}

export function readVolume(object: any): number | undefined {
	const volume = getNumber(object, ["volume"]);
	return volume === undefined
		? undefined
		: clamp(volume <= 2 ? volume * 100 : volume);
}

export function volumeLevelIcon(
	volume: number | undefined,
	muted: boolean | undefined,
): string {
	if (muted) return "\uE74F";
	const level = Math.max(0, Math.min(100, volume ?? 0));
	return volumeLevelIcons[
		Math.min(
			volumeLevelIcons.length - 1,
			Math.floor((level / 101) * volumeLevelIcons.length),
		)
	];
}
