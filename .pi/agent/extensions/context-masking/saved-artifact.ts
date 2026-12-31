import { constants, type BigIntStats } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { MaskedItem } from "./evidence-archive";

const safeName = (value: string) => value.replace(/[^A-Za-z0-9_-]/gu, "_");

export class SavedArtifactSnapshotChanged extends Error {
  constructor(readonly bytesRead: number) {
    super("Saved artifact snapshot changed");
  }
}

export function fileStamp(stat: BigIntStats) {
  if (typeof stat.mtimeNs !== "bigint" || typeof stat.ctimeNs !== "bigint") return undefined;
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** Reads a correctly named regular file directly within a cache session directory. */
export async function readSavedArtifact(
  root: string,
  record: Pick<MaskedItem, "path" | "entryId" | "text" | "archiveId">,
  bytes: number,
  captureStamp = false,
) {
  const { path, entryId } = record;
  const archiveId = record.archiveId;
  if (archiveId !== undefined && (typeof archiveId !== "string" || !/^[a-f0-9]{64}$/u.test(archiveId)))
    throw new Error("Invalid saved-result archive ID");
  const fileId = archiveId ?? entryId;
  const canonicalRoot = await realpath(root);
  // Archive writers return canonical paths; callers may retain a platform alias such
  // as macOS /var or /tmp. Both spellings must identify the same cache root.
  const addressRoot = resolve(path).startsWith(`${canonicalRoot}${sep}`) ? canonicalRoot : resolve(root);
  const rel = relative(addressRoot, resolve(path));
  const parts = rel.split(sep);
  if (
    isAbsolute(rel) ||
    parts.length !== 2 ||
    !/^[A-Za-z0-9_-]+$/u.test(parts[0] ?? "") ||
    basename(path) !== `${safeName(fileId)}.txt`
  )
    throw new Error("Invalid saved-result path");
  const dir = await realpath(dirname(path));
  // Reject symlinked session directories as well as symlinked files.
  if (dir !== join(canonicalRoot, parts[0] ?? ""))
    throw new Error("Invalid saved-result directory");
  const file = await open(
    join(dir, basename(path)),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = captureStamp ? await file.stat({ bigint: true }) : undefined;
    const stat = before ?? await file.stat();
    if (!stat.isFile()) throw new Error("Saved result is not a regular file");
    const size = Number(stat.size);
    const buffer = Buffer.alloc(Math.min(size, bytes));
    let length = 0;
    while (length < buffer.length) {
      const next = await file.read(buffer, length, buffer.length - length, length);
      if (next.bytesRead === 0) break;
      length += next.bytesRead;
    }
    const partial = size > length;
    const text = new TextDecoder().decode(buffer.subarray(0, length), { stream: partial });
    // Bounded reads are trusted only when their decoded prefix still matches the saved snapshot.
    if (
      record.text !== undefined &&
      (partial ? !record.text.startsWith(text) : record.text !== text)
    )
      throw new SavedArtifactSnapshotChanged(length);
    // Bind metadata to the opened descriptor, not a possibly replaced pathname.
    // A racing write or short read must never seed a reusable negative result.
    if (before && length === buffer.length) {
      const stamp = fileStamp(before);
      if (stamp && stamp === fileStamp(await file.stat({ bigint: true })))
        return { text, bytes: length, totalBytes: size, partial, stamp };
    }
    return { text, bytes: length, totalBytes: size, partial };
  } finally {
    await file.close();
  }
}
