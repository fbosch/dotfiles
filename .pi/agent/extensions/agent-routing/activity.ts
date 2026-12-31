import { normalize } from "node:path";
import { isMatching, P } from "ts-pattern";

const tracked = new Set(["read", "grep", "ffgrep", "find", "fffind", "ls", "websearch", "webfetch"]);
const terms = (value: string) => value.toLowerCase().match(/[\p{L}\d]{4,}/gu) ?? [];

// Correlate successful calls locally. Never include paths, tool input, arbitrary
// extension names, prior user messages, or result text in the classifier packet.
export function parentActivity(prompt: string, branch: readonly unknown[]) {
  const recentTools: string[] = [];
  const files = new Set<string>();
  const pending = new Map<string, unknown>();
  const record = (name: string, args: unknown) => {
    if (!tracked.has(name)) return;
    recentTools.push(name);
    if (name === "read" && isMatching({ path: P.string }, args)) files.add(normalize(args.path));
  };
  const window = branch.slice(-48);
  let start = window.length;
  while (start > 0 && !isMatching({ type: "compaction" }, window[start - 1])) start--;
  for (const entry of window.slice(start)) {
    if (!isMatching({ type: "message", message: { role: P.string } }, entry)) continue;
    const message = entry.message;
    if (isMatching({ role: "assistant", content: P.array() }, message)) {
      for (const item of message.content) {
        if (isMatching({ type: "toolCall", name: "read", id: P.string, arguments: P.nonNullable }, item))
          pending.set(item.id, item.arguments);
      }
    } else if (isMatching({ role: "toolResult", toolName: P.string, toolCallId: P.string, isError: false }, message)) {
      record(message.toolName, pending.get(message.toolCallId));
      if (!isMatching({ nestedCalls: { calls: P.array() } }, message)) continue;
      for (const call of message.nestedCalls.calls.slice(-32)) {
        if (isMatching({ name: P.string, status: "ok", arguments: P.nonNullable }, call))
          record(call.name, call.arguments);
      }
    }
  }
  const keywords = new Set(terms(prompt));
  const matchingFilesRead = [...files].filter(path =>
    terms(path.split("/").slice(-3).join("/")).some(term => keywords.has(term))).length;
  return { recentTools: recentTools.slice(-6), distinctFilesRead: files.size, matchingFilesRead };
}
