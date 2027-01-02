import { expect, it } from "vite-plus/test";
import { findThreadSearchOccurrences } from "./threadSearch.ts";

it("finds non-overlapping occurrences without invalidating Unicode offsets", () => {
  expect(findThreadSearchOccurrences("Deploy the Deployment", "deploy")).toEqual([0, 11]);
  expect(findThreadSearchOccurrences("aaaa", "aa")).toEqual([0, 2]);
  expect(findThreadSearchOccurrences("İİİ needle", "needle")).toEqual([4]);
  expect(findThreadSearchOccurrences("Visit İstanbul", "istanbul")).toEqual([6]);
  expect(findThreadSearchOccurrences('Add "use client" at the top', "“use client”")).toEqual([4]);
  expect(findThreadSearchOccurrences("Add “use client” at the top", '"use client"')).toEqual([4]);
  const lengths: number[] = [];
  expect(findThreadSearchOccurrences("Le café et le café", "café", lengths)).toEqual([3, 15]);
  expect(lengths).toEqual([5, 4]);
  expect(findThreadSearchOccurrences("(café) café", "(café)")).toEqual([0]);
  expect(findThreadSearchOccurrences("한 하 ế ê".normalize("NFD"), "하")).toEqual([4]);
  expect(findThreadSearchOccurrences("한 하 ế ê".normalize("NFD"), "ê")).toEqual([11]);
  const decomposed = "café cafe cafétéria cafeteria".normalize("NFD");
  expect(findThreadSearchOccurrences(decomposed, "cafe")).toEqual([6, 23]);
  expect(findThreadSearchOccurrences("le café".normalize("NFD"), "le cafe")).toEqual([]);
  const mixedLengths: number[] = [];
  expect(findThreadSearchOccurrences("x é e\u0301 ê\u0301", "é é ế", mixedLengths)).toEqual([2]);
  expect(mixedLengths).toEqual([7]);
  const dottedILengths: number[] = [];
  expect(findThreadSearchOccurrences("I\u0307 İ", "İ", dottedILengths)).toEqual([0, 3]);
  expect(dottedILengths).toEqual([2, 1]);
  // Both lowercase spellings find the one- and two-character forms of İ.
  for (const query of ["istanbul", "İstanbul".toLowerCase()]) {
    const sizes: number[] = [];
    expect(findThreadSearchOccurrences("I\u0307stanbul İstanbul", query, sizes)).toEqual([0, 10]);
    expect(sizes).toEqual([9, 8]);
  }
  expect(findThreadSearchOccurrences("I\u0307zmir şehri", "izmir şehri")).toEqual([0]);
  expect(findThreadSearchOccurrences("I\u0307z iz", "iz")).toEqual([0, 4]);
  // A rejected hit must not swallow a valid match that overlaps it.
  expect(findThreadSearchOccurrences("ée\u0301e", "ée")).toEqual([1]);
  const marked = "กิน नमस्ते ❤\uFE0F";
  expect(["ก", "नमस", "❤"].map((query) => findThreadSearchOccurrences(marked, query))).toEqual([
    [0],
    [4],
    [11],
  ]);
  expect(findThreadSearchOccurrences("Sure, I’ll check", "i'll")).toEqual([6]);
  expect(findThreadSearchOccurrences("call fn(x) and fn+x", "fn(")).toEqual([5]);
});

it("matches a leading query space against a whole whitespace run in linear time", () => {
  expect(findThreadSearchOccurrences("a  z", " z")).toEqual([1]);
  expect(findThreadSearchOccurrences(`${" ".repeat(100_000)}x`, " z")).toEqual([]);
});

it("reuses a query across rows and recompiles when it changes", () => {
  expect(findThreadSearchOccurrences("xx use client and use  client", "use client")).toEqual([
    3, 18,
  ]);
  expect(findThreadSearchOccurrences("use client", "use client")).toEqual([0]);
  expect(findThreadSearchOccurrences("use client", "client")).toEqual([4]);
  expect(findThreadSearchOccurrences("use server", "use client")).toEqual([]);
});

it("finds both spellings of Hindi nukta letters", () => {
  const text = "\u095e\u093e\u0907\u0932 \u092b\u093c\u093e\u0907\u0932";
  for (const query of text.split(" ")) {
    const lengths: number[] = [];
    expect(findThreadSearchOccurrences(text, query, lengths)).toEqual([0, 5]);
    expect(lengths).toEqual([4, 5]);
  }
  // The letter alone still matches before a vowel sign, and its plain consonant matches neither spelling.
  for (const query of ["\u095e", "\u092b\u093c"]) {
    expect(findThreadSearchOccurrences(text, query)).toEqual([0, 5]);
  }
  expect(findThreadSearchOccurrences(`${text} \u092b\u093e`, "\u092b")).toEqual([11]);
  // A long near miss must not backtrack through every combination of spellings.
  const words = `${text} `.repeat(30);
  expect(findThreadSearchOccurrences(`${words}11`, `${words}10`)).toEqual([]);
});

it("finds both spellings of all Unicode NFC composition exclusions", () => {
  // Every multi-code-point character that NFC leaves decomposed (including non-BMP musical symbols).
  const exclusions: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ch = String.fromCodePoint(cp);
    const nfd = ch.normalize("NFD");
    if ([...nfd].length > 1 && nfd.normalize("NFC") === nfd && nfd !== ch) exclusions.push(ch);
  }
  expect(exclusions.length).toBe(85);
  for (const precomposed of exclusions) {
    const decomposed = precomposed.normalize("NFD");
    const text = `${precomposed} ${decomposed}`;
    for (const query of [precomposed, decomposed]) {
      const lengths: number[] = [];
      expect(findThreadSearchOccurrences(text, query, lengths)).toEqual([
        0,
        precomposed.length + 1,
      ]);
      expect(lengths).toEqual([precomposed.length, decomposed.length]);
    }
    const base = [...decomposed][0]!;
    expect(findThreadSearchOccurrences(`${decomposed} ${base}`, base)).toEqual([
      decomposed.length + 1,
    ]);
  }
  // Partially composed and reordered 3-part exclusions match symmetrically and reject shorter prefixes.
  const shinDageshDot = "\ufb2c \ufb49\u05c1 \ufb2a\u05bc \u05e9\u05bc\u05c1 \u05e9\u05c1\u05bc";
  for (const query of shinDageshDot.split(" ")) {
    const lengths: number[] = [];
    expect(findThreadSearchOccurrences(shinDageshDot, query, lengths)).toEqual([0, 2, 5, 8, 12]);
    expect(lengths).toEqual([1, 2, 2, 3, 3]);
  }
  for (const prefix of ["\ufb49", "\u05e9\u05bc", "\ufb2a", "\u05e9\u05c1"]) {
    expect(findThreadSearchOccurrences(shinDageshDot, prefix)).toEqual([]);
  }
  const shinDageshSinDot = "\ufb2d \ufb49\u05c2 \ufb2b\u05bc \u05e9\u05bc\u05c2 \u05e9\u05c2\u05bc";
  for (const query of shinDageshSinDot.split(" ")) {
    const lengths: number[] = [];
    expect(findThreadSearchOccurrences(shinDageshSinDot, query, lengths)).toEqual([0, 2, 5, 8, 12]);
    expect(lengths).toEqual([1, 2, 2, 3, 3]);
  }
  for (const prefix of ["\ufb49", "\u05e9\u05bc", "\ufb2b", "\u05e9\u05c2"]) {
    expect(findThreadSearchOccurrences(shinDageshSinDot, prefix)).toEqual([]);
  }
  // U+0344 stays equivalent when NFC absorbs its marks into a precomposed character such as ΐ.
  const greekDialytika = "Μαι\u0308\u0301ου Μαΐου Μαϊ\u0301ου Μαι\u0344ου";
  for (const query of greekDialytika.split(" ")) {
    const lengths: number[] = [];
    expect(findThreadSearchOccurrences(greekDialytika, query, lengths)).toEqual([0, 8, 14, 21]);
    expect(lengths).toEqual([7, 5, 6, 6]);
  }
  // Uppercase Ϊ/Ϋ + acute and composed-prefix + U+0344 forms (ä́, ṏ́) stay equivalent to U+0344.
  for (const variants of [
    ["ΜΑΙ\u0308\u0301ΟΥ", "ΜΑΪ\u0301ΟΥ", "ΜΑΙ\u0344ΟΥ", "Μαΐου"],
    ["ΜΑΥ\u0308\u0301ΟΥ", "ΜΑΫ\u0301ΟΥ", "ΜΑΥ\u0344ΟΥ", "Μαΰου"],
    ["a\u0308\u0301", "ä\u0301", "a\u0344"],
    ["o\u0303\u0308\u0301", "õ\u0308\u0301", "õ\u0344", "o\u0303\u0344", "ṏ\u0301"],
  ]) {
    const haystack = variants.join(" ");
    const expectedOffsets: number[] = [];
    let offset = 0;
    for (const variant of variants) {
      expectedOffsets.push(offset);
      offset += variant.length + 1;
    }
    const expectedLengths = variants.map((variant) => variant.length);
    for (const query of variants) {
      const lengths: number[] = [];
      expect(findThreadSearchOccurrences(haystack, query, lengths)).toEqual(expectedOffsets);
      expect(lengths).toEqual(expectedLengths);
    }
  }
  for (const query of ["ä\u0301", "a\u0308\u0301", "a\u0344"]) {
    expect(findThreadSearchOccurrences("a\u0344\u0323 ä\u0301\u0323", query)).toEqual([]);
  }
  // Precomposed characters containing U+0308+U+0301 also match U+0344 at the end of a query.
  for (const [precomposed, base] of [
    ["ΐ", "ι"],
    ["ΰ", "υ"],
    ["ǘ", "u"],
    ["ḯ", "i"],
  ] as const) {
    const excluded = `${base}\u0344`;
    const lengths: number[] = [];
    expect(
      findThreadSearchOccurrences(`${excluded} ${excluded}\u0323`, precomposed, lengths),
    ).toEqual([0]);
    expect(lengths).toEqual([2]);
  }
  const note = "\u{1d160} \u{1d15f}\u{1d16e} \u{1d158}\u{1d165}\u{1d16e}";
  for (const query of note.split(" ")) {
    const lengths: number[] = [];
    expect(findThreadSearchOccurrences(note, query, lengths)).toEqual([0, 3, 8]);
    expect(lengths).toEqual([2, 4, 6]);
  }
  expect(findThreadSearchOccurrences(note, "\u{1d15f}")).toEqual([]);
});
