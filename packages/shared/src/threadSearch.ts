// A typed straight apostrophe or double quote finds a curly one: iOS keyboards type "’" and "“”".
const FOLDABLE_CHARACTER = /[ς‘’“”]/;
const foldCharacters = (text: string) =>
  FOLDABLE_CHARACTER.test(text)
    ? text.replace(/ς/g, "σ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    : text;

// Lowercasing İ adds a combining dot, the only case change that alters length. Fold it to i to keep source offsets.
export const foldThreadSearchCase = (text: string) =>
  foldCharacters(text.replaceAll("İ", "i").toLowerCase());

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// İ can also be stored as I and a combining dot, which a plain i finds too.
const foldedPattern = (text: string) => escapeRegExp(text).replace(/i(?!\u0307)/g, "i\\u0307?");
// U+0130, U+212A, and curly quotes are the only non-ASCII code points that fold to ASCII under foldThreadSearchCase.
const directAsciiPattern = (text: string) =>
  escapeRegExp(text)
    .replace(/i/g, "(?:i\\u0307?|\\u0130)")
    .replace(/k/g, "[k\\u212a]")
    .replace(/'/g, "['\\u2018\\u2019]")
    .replace(/"/g, '["\\u201c\\u201d]');
// A decomposed match must end on a whole character: ᄒ+ᅡ (하) is also how ᄒ+ᅡ+ᆫ (한) starts.
const WHOLE_CHARACTER_END = "(?![\\p{M}\\u1160-\\u11FF\\uD7B0-\\uD7FF])";
// A mark continues only into marks, a final jamo into marks or finals, a vowel jamo into vowels or finals too.
const wholeCharacterEndFor = (text: string) =>
  /[\u1160-\u11A7\uD7B0-\uD7CA]$/u.test(text)
    ? WHOLE_CHARACTER_END
    : /[\u11A8-\u11FF\uD7CB-\uD7FF]$/u.test(text)
      ? "(?![\\p{M}\\u11A8-\\u11FF\\uD7CB-\\uD7FF])"
      : /\p{M}$/u.test(text)
        ? "(?!\\p{M})"
        : "";
// Unicode NFC keeps these composition exclusions decomposed, so match both spellings.
const NFC_EXCLUSION_CHARS =
  "\u0344" +
  "\u0958\u0959\u095a\u095b\u095c\u095d\u095e\u095f" +
  "\u09dc\u09dd\u09df" +
  "\u0a33\u0a36\u0a59\u0a5a\u0a5b\u0a5e" +
  "\u0b5c\u0b5d" +
  "\u0f43\u0f4d\u0f52\u0f57\u0f5c\u0f69\u0f73\u0f75\u0f76\u0f78\u0f81\u0f93\u0f9d\u0fa2\u0fa7\u0fac\u0fb9" +
  "\u2adc" +
  "\ufb1d\ufb1f\ufb2a\ufb2b\ufb2c\ufb2d\ufb2e\ufb2f\ufb30\ufb31\ufb32\ufb33\ufb34\ufb35\ufb36\ufb38\ufb39\ufb3a\ufb3b\ufb3c\ufb3e\ufb40\ufb41\ufb43\ufb44\ufb46\ufb47\ufb48\ufb49\ufb4a\ufb4b\ufb4c\ufb4d\ufb4e" +
  "\u{1d15e}\u{1d15f}\u{1d160}\u{1d161}\u{1d162}\u{1d163}\u{1d164}\u{1d1bb}\u{1d1bc}\u{1d1bd}\u{1d1be}\u{1d1bf}\u{1d1c0}";
const NFC_EXCLUSIONS = new Map(
  Array.from(NFC_EXCLUSION_CHARS, (letter) => [letter.normalize("NFD"), letter]),
);
const SPLIT_EXCLUSIONS = new Set(NFC_EXCLUSIONS.keys());
const NFC_EXCLUSION_PATTERNS = new Map(
  [...NFC_EXCLUSIONS].map(([nfd, letter]) => {
    const parts = [...nfd];
    const spellings = [letter];
    if (parts.length === 3) {
      const prefix = NFC_EXCLUSIONS.get(parts[0]! + parts[1]!);
      if (prefix !== undefined) {
        const partial = prefix + parts[2]!;
        spellings.push(partial);
        SPLIT_EXCLUSIONS.add(partial);
      }
      const reordered = NFC_EXCLUSIONS.get(parts[0]! + parts[2]!);
      if (reordered !== undefined && (parts[0]! + parts[2]! + parts[1]!).normalize("NFD") === nfd) {
        const partial = reordered + parts[1]!;
        const reorderedNfd = parts[0]! + parts[2]! + parts[1]!;
        spellings.push(partial, reorderedNfd);
        SPLIT_EXCLUSIONS.add(partial);
        SPLIT_EXCLUSIONS.add(reorderedNfd);
      }
    }
    spellings.push(nfd);
    return [nfd, `(?:${spellings.join("|")})`];
  }),
);
const NFC_EXCLUSION_NFD = new RegExp(
  [...NFC_EXCLUSIONS.keys()].sort((a, b) => b.length - a.length).join("|"),
  "u",
);
const NFC_EXCLUSION_TAIL_UNITS = new Set(
  [...SPLIT_EXCLUSIONS].map((form) => {
    const parts = [...form];
    return parts[parts.length - 1]!.charCodeAt(0);
  }),
);
const SPELLED_CHARACTER = new RegExp(`${NFC_EXCLUSION_NFD.source}|\\P{ASCII}\\u0301?`, "gu");

const splitsExclusion = (text: string, end: number, next: number) => {
  if (next === 0xd834) {
    if (end + 2 > text.length) return false;
    const tail = text.slice(end, end + 2);
    return (
      (end >= 2 && SPLIT_EXCLUSIONS.has(text.slice(end - 2, end) + tail)) ||
      (end >= 4 && SPLIT_EXCLUSIONS.has(text.slice(end - 4, end) + tail))
    );
  }
  const tail = text[end]!;
  return (
    SPLIT_EXCLUSIONS.has(text.slice(end - 1, end) + tail) ||
    ((next === 0x5bc || next === 0x5c1 || next === 0x5c2) &&
      end >= 2 &&
      SPLIT_EXCLUSIONS.has(text.slice(end - 2, end) + tail))
  );
};

// As in composed text, a match never ends on a letter that the next mark (U+0300 and up) composes with.
// On unfolded text, ASCII and the 6 non-ASCII characters folding to ASCII only compose with U+0300..U+036F.
const splitsCharacter = (text: string, end: number, unfolded = false) => {
  const next = text.charCodeAt(end);
  if (!(next >= 0x300) || (unfolded && next > 0x36f)) return false;
  if (!unfolded && NFC_EXCLUSION_TAIL_UNITS.has(next) && splitsExclusion(text, end, next)) {
    return true;
  }
  const pair = text.slice(end - 1, end + 1);
  return (unfolded ? foldThreadSearchCase(pair) : pair).normalize("NFC").length === 1;
};

// A phrase can mix "é" and "e\u0301". Expand each character independently so
// the pattern grows linearly and match offsets still refer to the source text.
function matchMixedForms(pattern: string): string {
  return pattern.replace(SPELLED_CHARACTER, (character: string, offset: number) => {
    const exclusionPattern = NFC_EXCLUSION_PATTERNS.get(character);
    if (exclusionPattern !== undefined) return exclusionPattern;
    let suffix = "";
    if (character.length > 1 && character.endsWith("\u0301")) {
      const base = character.slice(0, -1);
      if (!base.normalize("NFD").endsWith("\u0308")) {
        suffix = "\u0301";
        character = base;
      }
    }
    const parts = [...character.normalize("NFD")];
    if (parts.length === 1) return character + suffix;
    const end = offset + character.length === pattern.length ? WHOLE_CHARACTER_END : "";
    const spellings = new Set([
      character + (suffix === "" && /\p{M}$/u.test(character) ? end : ""),
    ]);
    // A prefix may already be composed, as in ê + acute for ế, and a tail may be an NFC exclusion like U+0344.
    for (let i = 1; i < parts.length; i++) {
      const rawPrefix = parts.slice(0, i).join("");
      const prefix = rawPrefix.normalize("NFC");
      const tail = parts.slice(i).join("");
      spellings.add(escapeRegExp(prefix + tail) + end);
      const excluded = NFC_EXCLUSIONS.get(tail);
      if (excluded !== undefined) {
        spellings.add(escapeRegExp(prefix + excluded) + end);
        if (rawPrefix !== prefix) spellings.add(escapeRegExp(rawPrefix + excluded) + end);
      }
    }
    return `(?:${[...spellings].join("|")})${suffix}`;
  });
}

interface CompiledThreadSearchQuery {
  readonly query: string;
  readonly folded: string;
  readonly pattern: RegExp | null;
  /** Used when `pattern` is null and the text holds a combining dot; otherwise indexOf is faster. */
  readonly dotted: RegExp | null;
  readonly unfolded: boolean;
}

// Callers scan every row or message segment with the same active query.
let cachedQuery: CompiledThreadSearchQuery | null = null;

function compileThreadSearchQuery(query: string): CompiledThreadSearchQuery {
  if (cachedQuery !== null && cachedQuery.query === query) return cachedQuery;
  const folded = foldThreadSearchCase(query);
  // Lowercasing İ produces i plus a dot, which NFC only recomposes for uppercase I.
  // Re-normalize after lowercasing because Ϊ/Ϋ + acute only compose to ΐ/ΰ once lowercase.
  const composed = foldThreadSearchCase(
    query.normalize("NFC").replaceAll("i\u0307", "i"),
  ).normalize("NFC");
  const decomposed = foldThreadSearchCase(query.normalize("NFD"));
  // Try decomposed first so composed İ matches the full I\u0307 instead of stopping at I.
  const forms = [...new Set([decomposed, folded, composed])];
  const words = folded.split(/\s+/);
  // 1-2 char queries hit densely in plain ASCII text, where folding it and calling indexOf beats the regex.
  const unfolded = forms.length === 1 && /^[\x00-\x7f]{3,}$/.test(folded);
  // A leading run starts only where whitespace starts, so a miss scans each run once, not from every offset in it.
  const anchor = words[0] === "" ? "(?<!\\s)" : "";
  let pattern: RegExp | null = null;
  if (unfolded) {
    pattern = new RegExp(`${anchor}${words.map(directAsciiPattern).join("\\s+")}`, "gi");
  } else if (words.length > 1 || forms.length > 1 || NFC_EXCLUSION_NFD.test(composed)) {
    const alternatives = forms.map((form) => form.split(/\s+/).map(foldedPattern).join("\\s+"));
    const literal = alternatives[forms.indexOf(composed)]!;
    const mixed = matchMixedForms(literal);
    if (forms.length > 1) {
      alternatives[forms.indexOf(decomposed)] += WHOLE_CHARACTER_END;
      if (folded !== decomposed)
        alternatives[forms.indexOf(folded)] += wholeCharacterEndFor(folded);
      if (composed !== decomposed && composed !== folded) {
        alternatives[forms.indexOf(composed)] += wholeCharacterEndFor(composed);
      }
      if (mixed !== literal) alternatives.push(mixed);
    } else if (mixed !== literal) {
      alternatives[0] = mixed;
    }
    pattern = new RegExp(`${anchor}(?:${alternatives.join("|")})`, "gu");
  }
  const dotted =
    pattern === null && folded.includes("i") ? new RegExp(foldedPattern(folded), "gu") : null;
  cachedQuery = { query, folded, pattern, dotted, unfolded };
  return cachedQuery;
}

// Whitespace in the query matches any run of whitespace, as search snippets collapse it.
function scanThreadSearchOccurrences(
  text: string,
  query: string,
  offsets?: number[],
  lengths?: number[],
): number {
  if (text.length === 0 || query.length === 0) return 0;

  const compiled = compileThreadSearchQuery(query);
  const { folded: foldedQuery, dotted, unfolded } = compiled;
  const foldedText = unfolded ? text : foldThreadSearchCase(text);
  const pattern =
    compiled.pattern ?? (dotted !== null && foldedText.includes("\u0307") ? dotted : null);
  if (pattern !== null) {
    let count = 0;
    pattern.lastIndex = 0;
    for (let match = pattern.exec(foldedText); match !== null; match = pattern.exec(foldedText)) {
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      if (splitsCharacter(foldedText, pattern.lastIndex, unfolded)) {
        // Resume inside the rejected hit: a valid match can overlap it.
        pattern.lastIndex = match.index + (foldedText.codePointAt(match.index)! > 0xffff ? 2 : 1);
        continue;
      }
      offsets?.push(match.index);
      lengths?.push(match[0].length);
      count += 1;
    }
    return count;
  }

  let count = 0;
  let cursor = 0;
  while (cursor <= foldedText.length - foldedQuery.length) {
    const offset = foldedText.indexOf(foldedQuery, cursor);
    if (offset === -1) break;
    if (!splitsCharacter(foldedText, offset + foldedQuery.length)) {
      offsets?.push(offset);
      lengths?.push(foldedQuery.length);
      count += 1;
    }
    cursor = offset + foldedQuery.length;
  }
  return count;
}

export function countThreadSearchOccurrences(text: string, query: string): number {
  return scanThreadSearchOccurrences(text, query);
}

/** Each match's offset in `text`; `lengths` receives each match's length alongside. */
export function findThreadSearchOccurrences(
  text: string,
  query: string,
  lengths?: number[],
): number[] {
  const offsets: number[] = [];
  scanThreadSearchOccurrences(text, query, offsets, lengths);
  return offsets;
}
