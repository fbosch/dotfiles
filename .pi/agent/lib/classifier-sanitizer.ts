// Public-address exemptions and inline suppression must not bypass redaction.
async function createClassifierSanitizer() {
  const { createSanitizer } = await import("@link-foundation/sensitive-data-sanitizer");
  return createSanitizer({ publicKnowledge: false, inlineAllow: false });
}
let sanitizer: ReturnType<typeof createClassifierSanitizer> | undefined;

export function getClassifierSanitizer() {
  sanitizer ??= createClassifierSanitizer().catch(error => {
    // A failed speculative import must not permanently disable later requests.
    sanitizer = undefined;
    throw error;
  });
  return sanitizer;
}

export async function warmClassifierSanitizer() {
  if (sanitizer) return;
  const detector = await getClassifierSanitizer();
  // Detection rules load on the first scan, not when constructing the detector.
  await detector.sanitize("Check the requested workflow and its prerequisites.");
}
