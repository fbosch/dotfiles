import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	chmod,
	lstat,
	mkdir,
	open,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import type { Monitor } from "../types";
import type { WallpaperConfig } from "./hyprpaper-config";
import { getEffectiveDimensions } from "./span-wallpaper.ts";

const run = promisify(execFile);

function bitmapBytes(width: number, height: number) {
	return 54 + Math.ceil((width * 3) / 4) * 4 * height;
}

// BMP3 cannot retain alpha, animation, higher bit depths or embedded profiles.
// Bound the uncompressed cache entry to 64 MiB even for very small input files.
function bitmapDimensions(png: Buffer) {
	if (
		png.length < 33 ||
		png.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
		png.toString("latin1", 12, 16) !== "IHDR" ||
		png[24] !== 8 ||
		(png[25] !== 2 && png[25] !== 0)
	)
		return;

	const width = png.readUInt32BE(16);
	const height = png.readUInt32BE(20);
	const bytes = bitmapBytes(width, height);
	if (!width || !height || bytes > 64 * 1024 * 1024) return;

	for (let i = 8; i + 12 <= png.length; i += 12 + png.readUInt32BE(i)) {
		const chunk = png.toString("latin1", i + 4, i + 8);
		if (chunk === "acTL" || chunk === "tRNS" || chunk === "iCCP") return;
		if (chunk === "IDAT") return { width, height, bytes };
	}
}

async function validBitmap(
	path: string,
	width: number,
	height: number,
	bytes: number,
) {
	const info = await lstat(path).catch(() => undefined);
	if (!info?.isFile() || info.size !== bytes) return false;
	const file = await open(path, "r");
	try {
		const header = Buffer.alloc(54);
		await file.read(header, 0, header.length, 0);
		return (
			header.toString("latin1", 0, 2) === "BM" &&
			header.readUInt32LE(10) === 54 &&
			header.readUInt32LE(18) === width &&
			header.readUInt32LE(22) === height &&
			header.readUInt16LE(28) === 24 &&
			header.readUInt32LE(30) === 0
		);
	} finally {
		await file.close();
	}
}

async function cacheBitmap(source: string, png: Buffer): Promise<string> {
	const dimensions = bitmapDimensions(png);
	if (!dimensions) return source;
	return bitmapVariant(
		source,
		`${source}.bmp`,
		dimensions,
		[`PNG:${basename(source)}`],
		true,
	);
}

async function bitmapVariant(
	source: string,
	output: string,
	{ width, height, bytes }: { width: number; height: number; bytes: number },
	input: string[],
	generate: boolean,
) {
	const temporary = `.${randomUUID()}.bmp`;
	const cwd = dirname(source);
	try {
		if (await validBitmap(output, width, height, bytes)) return output;
		if (!generate) return source;
		// Pass only generated names to ImageMagick, never user-supplied path syntax.
		await run("magick", [...input, "-strip", `BMP3:${temporary}`], {
			cwd,
			timeout: 10000,
		});
		const candidate = join(cwd, temporary);
		if (!(await validBitmap(candidate, width, height, bytes))) return source;
		await chmod(candidate, 0o600);
		await rename(candidate, output);
		return output;
	} catch {
		// The source remains usable when conversion isn't available.
		return source;
	} finally {
		await rm(join(cwd, temporary), { force: true }).catch(() => {});
	}
}

type Output = Pick<Monitor, "name" | "width" | "height" | "transform">;

// Only Vicinae's content-addressed, opaque images are eligible. The persisted
// assignments stay at source resolution for other renderers and future displays.
export async function swaybgLayout(
	assignments: Map<string, WallpaperConfig>,
	monitors: Output[],
	generate: boolean,
) {
	const layout = new Map(assignments);
	for (const monitor of monitors) {
		const image = assignments.get(monitor.name) ?? assignments.get("__all__");
		if (!image || image.fillMode === "tile") continue;
		const file = basename(image.path);
		if (!/^[a-f0-9]{64}\.(png(?:\.bmp)?|jpe?g)$/.test(file)) continue;
		if (generate && file.endsWith(".png")) {
			const png = await readFile(image.path).catch(() => undefined);
			if (!png || !bitmapDimensions(png)) continue;
		}

		const { width, height } = getEffectiveDimensions(monitor);
		const bytes = bitmapBytes(width, height);
		if (
			!Number.isSafeInteger(width) ||
			!Number.isSafeInteger(height) ||
			width < 1 ||
			height < 1 ||
			bytes > 64 * 1024 * 1024
		)
			continue;

		const size = `${width}x${height}`;
		const output = `${image.path}.${size}.${image.fillMode}.bmp`;
		const input = [
			file,
			"-auto-orient",
			"-colorspace",
			"sRGB",
			"-type",
			"TrueColor",
			"-resize",
		];
		if (image.fillMode === "fill") {
			input.push(`${size}!`);
		} else {
			input.push(
				image.fillMode === "cover" ? `${size}^` : size,
				"-gravity",
				"center",
				"-background",
				"black",
				"-extent",
				size,
			);
		}
		const path = await bitmapVariant(
			image.path,
			output,
			{ width, height, bytes },
			input,
			generate,
		);
		if (path !== image.path) layout.set(monitor.name, { ...image, path });
	}
	return layout;
}

async function cacheImage(source: string, directory: string) {
	// Collections can refer to an existing derivative. Reuse its original PNG
	// to repair a missing or truncated BMP without hashing the large bitmap.
	if (
		dirname(source) === directory &&
		/^[a-f0-9]{64}\.png\.bmp$/.test(basename(source))
	) {
		const original = source.slice(0, -4);
		const png = await readFile(original).catch(() => undefined);
		if (png) return cacheBitmap(original, png);
		if ((await lstat(source)).isFile()) return source;
		throw new Error("Missing cached wallpaper");
	}
	const contents = await readFile(source);
	const hash = createHash("sha256").update(contents).digest("hex");
	const extension = extname(source).toLowerCase();
	const path = join(directory, `${hash}${extension}`);
	if (source !== path) {
		const temporary = join(directory, `.${randomUUID()}.tmp`);
		try {
			await writeFile(temporary, contents, { flag: "wx", mode: 0o600 });
			await rename(temporary, path);
		} finally {
			await rm(temporary, { force: true });
		}
	}
	return extension === ".png" ? cacheBitmap(path, contents) : path;
}

export async function cacheWallpaperAssignments(
	assignments: Map<string, WallpaperConfig>,
	cacheDirectory = join(
		homedir(),
		".cache",
		"vicinae",
		"local-wallpaper",
		"images",
	),
): Promise<Map<string, WallpaperConfig>> {
	await mkdir(cacheDirectory, { recursive: true, mode: 0o700 });
	const cached = new Map<string, WallpaperConfig>();
	const paths = new Map<string, string>();
	for (const [monitor, assignment] of assignments) {
		let path = paths.get(assignment.path);
		if (path === undefined) {
			path = await cacheImage(assignment.path, cacheDirectory);
			paths.set(assignment.path, path);
		}
		cached.set(monitor, { ...assignment, path });
	}
	return cached;
}
