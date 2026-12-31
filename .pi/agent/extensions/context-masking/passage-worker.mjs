import { parentPort } from "node:worker_threads";
import { lexicalTokens } from "../../lib/lexical.ts";
import { archiveTermKeys } from "./passage-keys.ts";
import { recallSegments } from "./recall-segments.ts";

// The worker has no session, database handle or archive paths. These imports
// are standalone modules since Pi's extension loader does not run in workers.
parentPort.on("message", ({ text, literal }) => {
  const segments = recallSegments(text, literal);
  if (segments.length > 4096) {
    parentPort.postMessage(null);
    return;
  }
  const termKey = archiveTermKeys();
  let length = 0;
  const passages = segments.map(segment => {
    const tokens = lexicalTokens(segment.text);
    length += tokens.length;
    return { line: segment.line, terms: [...new Set(tokens)].map(termKey).join(" ") };
  });
  parentPort.postMessage({ length, passages });
});
