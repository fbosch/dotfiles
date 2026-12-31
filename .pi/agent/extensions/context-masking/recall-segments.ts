export const RECALL_FILE_BYTES = 128 * 1024;

export interface RecallSegment {
  text: string;
  /** One-based line in the saved file, kept for citations. */
  line: number;
}
const SEGMENT_CHARS = 600;
const SEGMENT_OVERLAP = 100;
const MAX_DECODE_DEPTH = 3;
const JSON_ESCAPES: Record<string, string> = { n: "\n", r: "", t: "\t", '"': '"', "\\": "\\", "/": "/" };

function decodeJsonEscapes(value: string): string {
  return value.replace(/\\(?:u([0-9a-fA-F]{4})|([\s\S]))/gu, (sequence: string, hex?: string, char?: string) =>
    hex !== undefined ? String.fromCharCode(Number.parseInt(hex, 16)) : (JSON_ESCAPES[char ?? ""] ?? sequence));
}

function chunkSegment(value: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < value.length) {
    let end = Math.min(value.length, start + SEGMENT_CHARS);
    const space = value.lastIndexOf(" ", end);
    if (end < value.length && space > start + SEGMENT_CHARS / 2) end = space;
    chunks.push(value.slice(start, end));
    if (end === value.length) break;
    // Overlap chunks so a fact split at a boundary still appears whole in one of them.
    const next = value.indexOf(" ", end - SEGMENT_OVERLAP);
    start = next > start && next < end ? next + 1 : end - SEGMENT_OVERLAP;
  }
  return chunks;
}

// Encoded JSON lines decode at any length; short code lines containing "\n" literals stay intact.
const ENCODED_JSON_LINE = /^\s*[[{]"/u;

function expandSegment(value: string, depth: number): string[] {
  if (
    depth < MAX_DECODE_DEPTH &&
    /\\[nr]/u.test(value) &&
    (value.length > SEGMENT_CHARS || ENCODED_JSON_LINE.test(value))
  )
    return decodeJsonEscapes(value).split("\n").flatMap((part) => expandSegment(part, depth + 1));
  if (value.length <= SEGMENT_CHARS) return [value];
  return chunkSegment(value);
}

// Codemode and MCP results are often saved as one JSON line with escaped newlines; search
// decoded, bounded segments while citing the saved file's own line numbers.
export function recallSegments(text: string, literalCalls = false): RecallSegment[] {
  return text.split("\n").flatMap((line, index) =>
    // Original call catalogues are serialized arguments, not JSON-encoded stdout.
    (literalCalls ? [line] : expandSegment(line, 0)).map((segment) => ({ text: segment, line: index + 1 })));
}

