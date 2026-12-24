import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import type { ReviewViewedFiles } from "@t3tools/client-runtime/review-viewed-files";
import type { ReviewDiffFileStat } from "@t3tools/contracts/review";

import {
  applyReviewDiffMetadata,
  buildReviewParsedDiff,
  type ReviewRenderableFile,
} from "./reviewModel";
import { useReviewFileVisibility } from "./reviewFileVisibility";

const stored = vi.hoisted(() => ({
  expanded: undefined as ReadonlyArray<string> | undefined,
  viewed: undefined as ReviewViewedFiles | undefined,
}));
vi.mock("./reviewState", () => ({
  updateReviewExpandedFileIds: (
    _threadKey: string,
    _sectionId: string,
    update: (current: ReadonlyArray<string> | undefined) => ReadonlyArray<string> | undefined,
  ) => {
    stored.expanded = update(stored.expanded);
  },
  updateReviewViewedFiles: (
    _threadKey: string,
    _sectionId: string,
    update: (current: ReviewViewedFiles | undefined) => ReviewViewedFiles,
  ) => {
    stored.viewed = update(stored.viewed);
  },
}));

function patch(path: string, line: string) {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;
}

function renamedPatch(previousPath: string, path: string) {
  return `diff --git a/${previousPath} b/${path}\nsimilarity index 100%\nrename from ${previousPath}\nrename to ${path}\n`;
}

function files(diff: string): ReadonlyArray<ReviewRenderableFile> {
  const parsed = buildReviewParsedDiff(diff, "turn:3");
  if (parsed.kind !== "files") throw new Error("Expected structured diff");
  return parsed.files;
}

function visibility(
  current: ReadonlyArray<ReviewRenderableFile>,
  section: ReadonlyArray<ReviewRenderableFile> = current,
) {
  let result: ReturnType<typeof useReviewFileVisibility> | undefined;
  function Probe({ report }: { report: (value: typeof result) => void }) {
    report(
      useReviewFileVisibility({
        threadKey: "thread",
        sectionId: "turn:3",
        files: current,
        sectionFiles: section,
        cachedExpandedFileIds: stored.expanded,
        cachedViewedFiles: stored.viewed,
      }),
    );
    return null;
  }
  renderToStaticMarkup(<Probe report={(value) => (result = value)} />);
  return result!;
}

it("keeps files the reader left open expanded when the section's diff changes", () => {
  stored.expanded = undefined;
  const before = files(patch("a.ts", "one") + patch("b.ts", "two"));
  visibility(before).toggleExpandedFile(before[0]!.id);
  expect(visibility(before).collapsedFileIds).toEqual([before[0]!.id]);

  const after = files(patch("a.ts", "changed") + patch("b.ts", "two"));
  const collapsedPaths = visibility(after).collapsedFileIds.map(
    (id) => after.find((file) => file.id === id)!.path,
  );
  expect(collapsedPaths).not.toContain("b.ts");
});

it("keeps a Viewed mark only when that file's path and content are unchanged", () => {
  stored.expanded = undefined;
  stored.viewed = undefined;
  const before = files(patch("a.ts", "one") + patch("b.ts", "two"));
  visibility(before).toggleViewedFile(before[0]!.id);
  expect(visibility(before).viewedFileIds).toEqual([before[0]!.id]);

  const otherFileChanged = files(patch("a.ts", "one") + patch("b.ts", "changed"));
  expect(visibility(otherFileChanged).viewedFileIds).toEqual([otherFileChanged[0]!.id]);

  const viewedFileChanged = files(patch("a.ts", "changed") + patch("b.ts", "changed"));
  expect(visibility(viewedFileChanged).viewedFileIds).toEqual([]);
});

it("keeps same-path entries distinct and drops a mark when a file is renamed", () => {
  stored.expanded = undefined;
  stored.viewed = undefined;
  const before = files(patch("a.ts", "one") + patch("a.ts", "two"));
  visibility(before).toggleViewedFile(before[1]!.id);
  expect(visibility(before).viewedFileIds).toEqual([before[1]!.id]);

  const after = files(patch("a.ts", "one") + patch("a.ts", "changed"));
  expect(visibility(after).viewedFileIds).toEqual([]);

  stored.viewed = undefined;
  const beforeRename = files(patch("a.ts", "one"));
  visibility(beforeRename).toggleViewedFile(beforeRename[0]!.id);
  const afterRename = files(renamedPatch("a.ts", "b.ts"));
  // The path is part of the identity, so a rename is a new review file.
  expect(visibility(afterRename).viewedFileIds).toEqual([]);
});

it("keeps a Viewed mark while a large review loads file by file, until the file is known to differ", () => {
  const [loaded] = files(patch("a.ts", "one"));
  const [edited] = files(patch("a.ts", "changed"));
  const { contentHash: _hash, ...rest } = loaded!;
  const loading: ReviewRenderableFile = { ...rest, additionLines: [], deletionLines: [], rows: [] };
  const viewedAfter = (before: ReviewRenderableFile, ...after: ReviewRenderableFile[]) => {
    stored.viewed = undefined;
    visibility([before]).toggleViewedFile(before.id);
    return after.map((file) => visibility([file]).viewedFileIds.length === 1);
  };

  expect(viewedAfter(loading, loading, loaded!)).toEqual([true, true]);
  // The whole review outgrew one read, so its files load again on their own.
  expect(viewedAfter(loaded!, loading, loaded!, edited!)).toEqual([true, true, false]);
  const stat = { path: "a.ts", previousPath: null, additions: 1, deletions: 1 };
  const f1 = { fingerprint: "f1" };
  const f2 = { fingerprint: "f2" };
  const reviewed = (truncated: boolean, change: Partial<ReviewDiffFileStat> = {}) => {
    const diff = applyReviewDiffMetadata(
      { kind: "files", files: [loaded!], fileCount: 1, additions: 1, deletions: 1, notice: null },
      { files: [{ ...stat, ...change }], truncated },
    );
    if (diff.kind !== "files") throw new Error("Expected structured diff");
    return diff.files[0]!;
  };
  // Staging a file changes its fingerprint, not its contents.
  expect(
    viewedAfter(
      reviewed(false, f1),
      { ...loading, ...f1 },
      { ...loading, ...f2 },
      reviewed(false, f2),
    ),
  ).toEqual([true, false, true]);

  // A patch cut at the size limit can look the same after its file changed.
  const cut = reviewed(true, f1);
  expect(viewedAfter(cut, cut, reviewed(false, f1), reviewed(true, f2))).toEqual([
    true,
    true,
    false,
  ]);
  expect(viewedAfter(reviewed(false, f1), cut, reviewed(true, f2))).toEqual([true, false]);
  expect(
    viewedAfter(reviewed(true), reviewed(true), reviewed(true, { additions: 2 }), reviewed(false)),
  ).toEqual([true, false, false]);
});
