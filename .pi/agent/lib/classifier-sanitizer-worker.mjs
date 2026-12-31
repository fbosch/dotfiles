import { parentPort } from "node:worker_threads";
import { createSanitizer } from "@link-foundation/sensitive-data-sanitizer";

// Public-address exemptions and inline suppression must not bypass redaction.
const detector = createSanitizer({ publicKnowledge: false, inlineAllow: false });
parentPort.on("message", async ({ id, value }) => {
  try {
    const { text } = await detector.sanitize(value);
    parentPort.postMessage({ id, text });
  } catch {
    // Detector errors may quote input. Never relay them to the host.
    parentPort.postMessage({ id, failed: true });
  }
});
