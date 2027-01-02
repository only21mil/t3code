import { describe, expect, it } from "vite-plus/test";
import type { PullRequestReviewGuideStop } from "@t3tools/contracts/pullRequestReviewGuide";
import type { ReviewGuideGenerationResult } from "@t3tools/provider-core/server/textGeneration";

import { normalizeReviewGuide, parseReviewGuideChange } from "./pullRequestReviewGuideNormalize.ts";

const patch = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -9,0 +10,5 @@ export const x = 1;",
  "+added",
  "@@ -30 +34,0 @@ function y() {",
  "-removed",
  "@@ -35,0 +40,20 @@",
  "+added",
  "diff --git a/src/gone.ts b/src/gone.ts",
  "deleted file mode 100644",
  "--- a/src/gone.ts",
  "+++ /dev/null",
  "@@ -1,20 +0,0 @@",
  "-removed",
  "diff --git a/docs/readme.md b/docs/readme.md",
  "--- a/docs/readme.md",
  "+++ b/docs/readme.md",
  "@@ -2,0 +3 @@",
  "+added",
  "",
].join("\n");
const change = parseReviewGuideChange("src/a.ts\0src/gone.ts\0docs/readme.md\0", patch);

const stop = (overrides: Partial<PullRequestReviewGuideStop>): PullRequestReviewGuideStop => ({
  title: "Stop",
  summary: "",
  attention: null,
  excerpts: [],
  files: [],
  notes: [],
  questions: [],
  ...overrides,
});

const guide = (overrides: Partial<ReviewGuideGenerationResult>): ReviewGuideGenerationResult => ({
  stops: [],
  ...overrides,
});

const excerpt = (path: string, start: number, end: number, side: "new" | "old" = "new") => ({
  path,
  side,
  start,
  end,
  caption: "",
});

describe("parseReviewGuideChange", () => {
  it("reads each side's hunks, keying a deleted file by its old path", () => {
    expect(change.files).toEqual(["src/a.ts", "src/gone.ts", "docs/readme.md"]);
    expect(change.hunks.get("src/a.ts")).toEqual({
      new: [
        { start: 10, end: 14 },
        { start: 40, end: 59 },
      ],
      old: [{ start: 30, end: 30 }],
    });
    expect(change.hunks.get("src/gone.ts")).toEqual({ new: [], old: [{ start: 1, end: 20 }] });
    expect(change.hunks.get("docs/readme.md")).toEqual({ new: [{ start: 3, end: 3 }], old: [] });
  });

  it("reads a CRLF patch the same as an LF one", () => {
    const crlf = parseReviewGuideChange("", patch.replaceAll("\n", "\r\n"));
    expect(crlf.hunks).toEqual(change.hunks);
  });
});

describe("normalizeReviewGuide", () => {
  it("clamps excerpts to changed lines, merges touching ones, and caps their length", () => {
    const result = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              excerpt("src/a.ts", 5, 12),
              excerpt("src/a.ts", 13, 14),
              excerpt("src/a.ts", 38, 80),
              excerpt("src/a.ts", 20, 25),
              excerpt("src/gone.ts", 2, 8, "old"),
            ],
            files: [{ path: "docs/readme.md", note: "" }],
          }),
        ],
      }),
      change,
    );
    expect(result.stops[0]?.excerpts).toEqual([
      excerpt("src/a.ts", 10, 14),
      excerpt("src/a.ts", 40, 59),
      excerpt("src/gone.ts", 2, 8, "old"),
    ]);
    expect(result.stops[0]?.files).toEqual([{ path: "docs/readme.md" }]);
    expect(result.stops).toHaveLength(1);
  });

  it("keeps adjacent, overlapping, and bridged excerpts intact when merging would exceed 25 lines", () => {
    const wideChange = parseReviewGuideChange(
      "src/a.ts\0",
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1,60 @@\n+added\n",
    );
    const note = { path: "src/a.ts", line: 30, title: "Tail", body: "Keep this note." };
    const adjacent = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              { ...excerpt("src/a.ts", 1, 24), caption: "A" },
              { ...excerpt("src/a.ts", 25, 40), caption: "B" },
            ],
            notes: [note],
          }),
        ],
      }),
      wideChange,
    );
    expect(adjacent.stops[0]?.excerpts).toEqual([
      { ...excerpt("src/a.ts", 1, 24), caption: "A" },
      { ...excerpt("src/a.ts", 25, 40), caption: "B" },
    ]);
    expect(adjacent.stops[0]?.notes).toEqual([note]);

    const overlapping = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              { ...excerpt("src/a.ts", 1, 20), caption: "A" },
              { ...excerpt("src/a.ts", 15, 35), caption: "B" },
            ],
            notes: [note],
          }),
        ],
      }),
      wideChange,
    );
    expect(overlapping.stops[0]?.excerpts).toEqual([
      { ...excerpt("src/a.ts", 1, 20), caption: "A" },
      { ...excerpt("src/a.ts", 21, 35), caption: "B" },
    ]);
    expect(overlapping.stops[0]?.notes).toEqual([note]);

    const bridged = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              excerpt("src/a.ts", 1, 25),
              { ...excerpt("src/a.ts", 30, 45), caption: "Second" },
              { ...excerpt("src/a.ts", 24, 32), caption: "Bridge" },
            ],
            notes: [{ ...note, line: 40 }],
          }),
        ],
      }),
      wideChange,
    );
    expect(bridged.stops[0]?.excerpts).toEqual([
      excerpt("src/a.ts", 1, 25),
      { ...excerpt("src/a.ts", 30, 45), caption: "Second" },
      { ...excerpt("src/a.ts", 26, 29), caption: "Bridge" },
    ]);
    expect(bridged.stops[0]?.notes).toEqual([{ ...note, line: 40 }]);

    const splitCaption = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              { ...excerpt("src/a.ts", 20, 30), caption: "Middle" },
              { ...excerpt("src/a.ts", 1, 19), caption: "First" },
              { ...excerpt("src/a.ts", 15, 35), caption: "Span" },
            ],
          }),
        ],
      }),
      wideChange,
    );
    expect(splitCaption.stops[0]?.excerpts).toEqual([
      { ...excerpt("src/a.ts", 20, 30), caption: "Middle" },
      { ...excerpt("src/a.ts", 1, 19), caption: "First" },
      { ...excerpt("src/a.ts", 31, 35), caption: "Span" },
    ]);

    const afterOversized = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              { ...excerpt("src/a.ts", 1, 40), caption: "Big" },
              { ...excerpt("src/a.ts", 20, 30), caption: "Sub" },
            ],
            notes: [note],
          }),
        ],
      }),
      wideChange,
    );
    expect(afterOversized.stops[0]?.excerpts).toEqual([
      { ...excerpt("src/a.ts", 1, 25), caption: "Big" },
      { ...excerpt("src/a.ts", 26, 30), caption: "Sub" },
    ]);
    expect(afterOversized.stops[0]?.notes).toEqual([note]);

    const coveredCaption = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              excerpt("src/a.ts", 1, 15),
              excerpt("src/a.ts", 16, 30),
              { ...excerpt("src/a.ts", 10, 15), caption: "Validate input" },
            ],
          }),
        ],
      }),
      wideChange,
    );
    expect(coveredCaption.stops[0]?.excerpts).toEqual([
      { ...excerpt("src/a.ts", 1, 15), caption: "Validate input" },
      excerpt("src/a.ts", 16, 30),
    ]);

    const coveredKeepsExistingCaption = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              { ...excerpt("src/a.ts", 1, 15), caption: "Existing" },
              excerpt("src/a.ts", 16, 30),
              { ...excerpt("src/a.ts", 10, 15), caption: "Ignored" },
              { ...excerpt("src/a.ts", 16, 30), caption: "Tail" },
            ],
          }),
        ],
      }),
      wideChange,
    );
    expect(coveredKeepsExistingCaption.stops[0]?.excerpts).toEqual([
      { ...excerpt("src/a.ts", 1, 15), caption: "Existing" },
      { ...excerpt("src/a.ts", 16, 30), caption: "Tail" },
    ]);
  });

  it("keeps one row per file, taking the first note a repeat offers", () => {
    const result = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            files: [
              { path: "docs/readme.md", note: " " },
              { path: "src/gone.ts" },
              { path: "docs/readme.md", note: "Explains the flag" },
              { path: "docs/readme.md", note: "Later note" },
            ],
          }),
          stop({ title: "Again", files: [{ path: "docs/readme.md" }] }),
        ],
      }),
      change,
    );
    expect(result.stops.map((s) => s.files)).toEqual([
      [{ path: "docs/readme.md", note: "Explains the flag" }, { path: "src/gone.ts" }],
      [],
      [{ path: "src/a.ts" }],
    ]);
  });

  it("puts changed files the tour left out into a closing stop", () => {
    const result = normalizeReviewGuide(
      guide({ stops: [stop({ excerpts: [excerpt("src/a.ts", 10, 12)] })] }),
      change,
    );
    expect(result.stops.at(-1)).toMatchObject({
      title: "Other files",
      files: [{ path: "src/gone.ts" }, { path: "docs/readme.md" }],
    });
  });
});
