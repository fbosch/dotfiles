/** English and Danish function words that carry no search signal. */
export const STOP_WORDS = new Set(
  "a about all also any an and are as at be by can could did do does for from had has have how i if in into is it its just me my may might must of on or our should so some than that the their them then there these they this those to us was we were what when where which who whom whose why will would with you your exact earlier previous af alle anden at blev bliver de dem den denne der det dette dig dine du efter eller en er et flere for fra hun hvad hvem hver hvilken hvilket hvilke hvis hvor hvordan hvorfor hvornår ikke igen jeg kan kunne lidt man mange med meget men mig min mine mod må ned noget nogle nu når og også om os over på så samme sig sin sine skal skulle som til under var vi vil ville være været".split(
    " ",
  ),
);

export interface IdentifierLexeme {
  /** Lowercased camelCase and snake_case parts. */
  readonly parts: readonly string[];
  /** The parts joined, present only for multi-part identifiers. */
  readonly compound?: string;
}

const IDENTIFIER = /[\p{L}\p{N}]+(?:_[\p{L}\p{N}]+)*/gu;
// Digits stay attached (`topic7`, `jev14`): splitting them makes lone numbers match everywhere.
const CAMEL_BOUNDARY = /(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u;

/** Splits text into identifiers and their camelCase and snake_case parts. */
export function identifierLexemes(text: string): IdentifierLexeme[] {
  return (text.match(IDENTIFIER) ?? []).map((identifier) => {
    const parts = identifier.split("_").flatMap((part) => part.split(CAMEL_BOUNDARY));
    const lowered = parts.map((part) => part.toLowerCase()).filter(Boolean);
    return lowered.length > 1 ? { parts: lowered, compound: lowered.join("") } : { parts: lowered };
  });
}

// shortcut: suffix stripping for plain ASCII words only, not a full stemmer. Both queries and
// archives pass through it, so mismatched stems stay consistent; upgrade if the recall
// evaluation shows inflection misses that these rules cannot cover.
export function stem(word: string): string {
  if (word.length < 5 || !/^[a-z]+$/u.test(word)) return word;
  let base = word;
  if (base.endsWith("ies")) base = `${base.slice(0, -3)}y`;
  else if (base.endsWith("sses")) base = base.slice(0, -2);
  else if (base.endsWith("ing") && base.length >= 6) base = base.slice(0, -3);
  else if (base.endsWith("ed") && base.length >= 5) base = base.slice(0, -2);
  else if (base.endsWith("s") && !/(?:ss|us|is)$/u.test(base)) base = base.slice(0, -1);
  if (base.length > 3 && base.endsWith("e")) base = base.slice(0, -1);
  if (/([b-df-hj-np-tv-z])\1$/u.test(base) && !/(?:ll|ss|zz)$/u.test(base))
    base = base.slice(0, -1);
  return base;
}

/** Token bag for an archive passage: stemmed parts plus whole multi-part identifiers. */
export function lexicalTokens(text: string): string[] {
  return identifierLexemes(text).flatMap(({ parts, compound }) => [
    ...parts.map(stem),
    ...(compound === undefined ? [] : [compound]),
  ]);
}
