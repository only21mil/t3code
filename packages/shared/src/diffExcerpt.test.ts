import { describe, expect, it } from "vite-plus/test";

import {
  DIFF_EXCERPT_TRUNCATION_MARKER,
  findDiffExcerpt,
  findDiffExcerptInRows,
} from "./diffExcerpt.ts";

describe("findDiffExcerpt", () => {
  it("uses the new line to distinguish identical additions at one insertion point", () => {
    const lines = [80, 81].map((newLineNumber) => ({
      change: "add" as const,
      content: "dup",
      oldPosition: 81,
      newLineNumber,
    }));
    expect(findDiffExcerpt(lines, "@@ -80,0 +81,1 @@\n+dup", 0)).toEqual({
      startIndex: 1,
      endIndex: 1,
    });
  });

  it("keeps duplicate additions at their insertion offset when earlier deletions are undone", () => {
    const lines = [79, 80, 81].map((newLineNumber) => ({
      change: "add" as const,
      content: "dup",
      oldPosition: 81,
      newLineNumber,
    }));
    expect(findDiffExcerpt(lines, "@@ -80,0 +80,1 @@\n+dup", 3, 1, { insertionOffset: 2 })).toEqual(
      { startIndex: 2, endIndex: 2 },
    );
  });

  it("keeps an earlier exact match for legacy comments without insertionOffset when rows disappear", () => {
    const lines = [80, 81, 82].map((newLineNumber) => ({
      change: "add" as const,
      content: "dup",
      oldPosition: 81,
      newLineNumber,
    }));
    expect(findDiffExcerpt(lines, "@@ -80,0 +80,1 @@\n+dup", 2)).toEqual({
      startIndex: 0,
      endIndex: 0,
    });
  });

  it("discards a saved new-line match whose known oldPosition differs from the insertion point", () => {
    // Ambiguous target insertion point (two matches at oldPosition 81) plus wrong-position match at new line 81.
    const lines = [
      { change: "add" as const, content: "dup", oldPosition: 79, newLineNumber: 79 },
      { change: "add" as const, content: "dup", oldPosition: 79, newLineNumber: 80 },
      { change: "add" as const, content: "dup", oldPosition: 79, newLineNumber: 81 },
      { change: "context" as const, content: "sep", oldPosition: 79, newLineNumber: 82 },
      { change: "context" as const, content: "sep2", oldPosition: 80, newLineNumber: 83 },
      { change: "add" as const, content: "dup", oldPosition: 81, newLineNumber: 84 },
      { change: "add" as const, content: "dup", oldPosition: 81, newLineNumber: 85 },
    ];
    expect(findDiffExcerpt(lines, "@@ -80,0 +81,1 @@\n+dup", 6)).toEqual({
      startIndex: 6,
      endIndex: 6,
    });

    // Also when no match exists at oldPosition 81.
    expect(
      findDiffExcerpt(
        [
          { change: "add" as const, content: "dup", oldPosition: 79, newLineNumber: 81 },
          { change: "add" as const, content: "dup", oldPosition: 85, newLineNumber: 85 },
        ],
        "@@ -80,0 +81,1 @@\n+dup",
        1,
      ),
    ).toEqual({ startIndex: 1, endIndex: 1 });

    // Optional oldPosition metadata absent still uses the new-line tie-break.
    expect(
      findDiffExcerpt(
        [
          { change: "add" as const, content: "dup", newLineNumber: 80 },
          { change: "add" as const, content: "dup", newLineNumber: 81 },
        ],
        "@@ -80,0 +81,1 @@\n+dup",
        0,
      ),
    ).toEqual({ startIndex: 1, endIndex: 1 });
  });

  it("uses newPosition for changed-base deletion lookups instead of stale old lines", () => {
    const lines = [
      {
        change: "delete" as const,
        content: "dup",
        oldLineNumber: 10,
        newLineNumber: null,
        oldPosition: 10,
        newPosition: 9,
      },
      {
        change: "delete" as const,
        content: "dup",
        oldLineNumber: 18,
        newLineNumber: null,
        oldPosition: 18,
        newPosition: 19,
      },
      {
        change: "delete" as const,
        content: "dup",
        oldLineNumber: 20,
        newLineNumber: null,
        oldPosition: 20,
        newPosition: 30,
      },
    ];
    expect(findDiffExcerpt(lines, "@@ -20,1 +18,0 @@\n-dup", 2, 1, { baseChanged: true })).toEqual({
      startIndex: 1,
      endIndex: 1,
    });
  });

  it("follows a truncated excerpt and keeps its full span", () => {
    const lines = [
      { change: "add" as const, content: "inserted" },
      { change: "add" as const, content: "alpha" },
      { change: "add" as const, content: "beta-long-snapshot" },
      { change: "add" as const, content: "gamma" },
    ];

    expect(
      findDiffExcerpt(
        lines,
        `@@ -0,0 +1,3 @@\n+alpha\n+beta-long${DIFF_EXCERPT_TRUNCATION_MARKER}`,
        0,
        3,
      ),
    ).toEqual({ startIndex: 1, endIndex: 3 });

    // Cut right after a newline: the preceding line stays exact.
    expect(
      findDiffExcerpt(lines, `@@ -0,0 +1,3 @@\n+alpha\n${DIFF_EXCERPT_TRUNCATION_MARKER}`, 0, 3),
    ).toEqual({ startIndex: 1, endIndex: 3 });
    expect(
      findDiffExcerpt(lines, `@@ -0,0 +1,2 @@\n+alph\n${DIFF_EXCERPT_TRUNCATION_MARKER}`, 0, 2),
    ).toBeNull();

    // A full-span match beats a clipped match at nearIndex when lines above were deleted.
    expect(
      findDiffExcerpt(
        [
          { change: "add", content: "snapshot-prefix-one" },
          { change: "add", content: "snapshot-prefix-two" },
        ],
        `@@ -0,0 +2,2 @@\n+snapshot-prefix${DIFF_EXCERPT_TRUNCATION_MARKER}`,
        1,
        2,
      ),
    ).toEqual({ startIndex: 0, endIndex: 1 });
  });
});

describe("findDiffExcerptInRows", () => {
  it.each([
    ["add", "@@ -80,0 +80,1 @@\n+return null;"],
    ["add", "@@ -80,0 +78,1 @@\n+return null;"],
    ["delete", "@@ -80,1 +79,0 @@\n-return null;"],
    ["context", "@@ -80,1 +80,1 @@\n return null;"],
    ["context", "@@ -80,1 +78,1 @@\n return null;"],
    ["context", "@@ -82,1 +80,1 @@\n return null;"],
  ] as const)(
    "keeps a repeated %s row at its file line after a refresh (%#)",
    (change, excerpt) => {
      const row = (n: number, content = "return null;") => ({
        kind: "line" as const,
        change,
        oldLineNumber: change === "add" ? null : n,
        newLineNumber: change === "delete" ? null : n,
        oldPosition: change === "add" ? n + 1 : n,
        newPosition: n,
        content,
      });
      const rows = [row(10, "earlier"), row(78), row(80)];
      expect(findDiffExcerptInRows(rows, excerpt, 1).found).toEqual({ startIndex: 2, endIndex: 2 });

      // If the original line changed, fall back to the closest matching quote.
      expect(
        findDiffExcerptInRows([row(40), row(60), row(80, "changed")], excerpt, 1).found,
      ).toEqual({ startIndex: 1, endIndex: 1 });
    },
  );

  it("searches each quote once per rows array, a miss included", () => {
    let reads = 0;
    const row = (index: number, content: string) => ({
      kind: "line" as const,
      change: "add" as const,
      oldLineNumber: null,
      newLineNumber: index + 1,
      oldPosition: index,
      newPosition: index,
      get content() {
        reads += 1;
        return content;
      },
    });
    const rows = [{ kind: "hunk" as const }, row(0, "a"), row(1, "b")];

    expect(findDiffExcerptInRows(rows, "+b", 0).found).toEqual({ startIndex: 1, endIndex: 1 });
    expect(findDiffExcerptInRows(rows, "+gone", 0).found).toBeNull();
    const searched = reads;
    expect(findDiffExcerptInRows(rows, "+b", 0).found).toEqual({ startIndex: 1, endIndex: 1 });
    expect(findDiffExcerptInRows(rows, "+gone", 0).found).toBeNull();
    expect(reads).toBe(searched);

    expect(findDiffExcerptInRows([...rows], "+gone", 0).found).toBeNull();
    expect(reads).toBeGreaterThan(searched);
  });

  it("keys cached row lookups by baseChanged and insertionOffset", () => {
    const rows = [
      {
        kind: "line" as const,
        change: "context" as const,
        oldLineNumber: 78,
        newLineNumber: 78,
        oldPosition: 78,
        newPosition: 78,
        content: "dup",
      },
      {
        kind: "line" as const,
        change: "context" as const,
        oldLineNumber: 80,
        newLineNumber: 80,
        oldPosition: 80,
        newPosition: 80,
        content: "dup",
      },
    ];
    expect(findDiffExcerptInRows(rows, "@@ -78,1 +80,1 @@\n dup", 1).found).toEqual({
      startIndex: 0,
      endIndex: 0,
    });
    expect(
      findDiffExcerptInRows(rows, "@@ -78,1 +80,1 @@\n dup", 1, 1, { baseChanged: true }).found,
    ).toEqual({ startIndex: 1, endIndex: 1 });

    const addRows = [79, 80, 81].map((newLineNumber) => ({
      kind: "line" as const,
      change: "add" as const,
      oldLineNumber: null,
      newLineNumber,
      oldPosition: 81,
      newPosition: newLineNumber,
      content: "dup",
    }));
    expect(
      findDiffExcerptInRows(addRows, "@@ -80,0 +80,1 @@\n+dup", 2, 1, { insertionOffset: 2 }).found,
    ).toEqual({ startIndex: 2, endIndex: 2 });
    expect(
      findDiffExcerptInRows(addRows, "@@ -80,0 +80,1 @@\n+dup", 2, 1, { insertionOffset: 0 }).found,
    ).toEqual({ startIndex: 0, endIndex: 0 });
  });
});
