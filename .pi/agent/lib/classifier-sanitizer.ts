// Load the detector on first use, not during Pi startup. Classifier text is untrusted:
// public-address exemptions and inline suppression directives must not bypass redaction.
async function createClassifierSanitizer() {
  const { createSanitizer } = await import("@link-foundation/sensitive-data-sanitizer");
  return createSanitizer({ publicKnowledge: false, inlineAllow: false });
}
let sanitizer: ReturnType<typeof createClassifierSanitizer> | undefined;

export function getClassifierSanitizer() {
  sanitizer ??= createClassifierSanitizer();
  return sanitizer;
}
