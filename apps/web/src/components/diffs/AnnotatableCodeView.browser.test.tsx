import type { CodeViewDiffItem, FileDiffMetadata, SelectedLineRange } from "@pierre/diffs";
import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { StrictMode, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildFileDiffIdentityKey } from "~/lib/diffRendering";
import { buildDiffReviewComment } from "~/reviewCommentContext";

type ViewerProps = Omit<ComponentProps<typeof StyledDiffCodeView<unknown>>, "options"> & {
  options: {
    enableLineSelection: boolean;
    enableGutterUtility: boolean;
    onGutterUtilityClick: (
      range: SelectedLineRange,
      context: { item: CodeViewDiffItem<unknown> },
    ) => void;
  };
};

// Replace only the virtualized viewer; comment editing and submission use the real components.
vi.mock("./StyledDiffCodeView", () => ({
  StyledDiffCodeView: (props: ViewerProps) =>
    props.items
      ?.filter((item) => item.type === "diff")
      .map((item) => (
        <section key={item.id}>
          <button
            disabled={!props.options?.enableLineSelection || !props.options?.enableGutterUtility}
            onClick={() => {
              props.onSelectedLinesChange?.({ id: item.id, range });
              props.options?.onGutterUtilityClick?.(range, { item });
            }}
          >
            Comment on {item.fileDiff.name}
          </button>
          {props.selectedLines?.id === item.id ? (
            <mark>Line {props.selectedLines.range.start}</mark>
          ) : null}
          {item.annotations?.map((annotation) => (
            <div
              key={`${annotation.side}:${annotation.lineNumber}`}
              data-annotation={`${annotation.side}:${annotation.lineNumber}`}
            >
              {props.renderAnnotation?.(annotation, item.fileDiff, item)}
            </div>
          ))}
        </section>
      )),
}));

import { AnnotatableCodeView } from "./AnnotatableCodeView";
import type { StyledDiffCodeView } from "./StyledDiffCodeView";

const target = DraftId.make("diff-draft-test");
const defaultRange: SelectedLineRange = { start: 1, end: 1, side: "additions" };
let range: SelectedLineRange = defaultRange;
let container: HTMLDivElement;

function file(
  name: string,
  fileVersion = 1,
  type: FileDiffMetadata["type"] = "change",
  prevName?: string,
  patchBody = "@@ -1 +1 @@\n-old\n+new\n",
) {
  const fileDiff = parsePatchFiles(
    `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n${patchBody}`,
    { cacheKeyPrefix: name },
  )[0]!.files[0]!;
  fileDiff.type = type;
  if (prevName) fileDiff.prevName = prevName;
  return {
    fileDiff,
    filePath: name,
    fileKey: buildFileDiffIdentityKey(fileDiff),
    fileVersion,
    collapsed: false,
  };
}

function view(
  files: ReturnType<typeof file>[],
  codeViewKey = "initial",
  pendingFiles: FileDiffMetadata[] = [],
) {
  return (
    <StrictMode>
      <AnnotatableCodeView
        codeViewKey={codeViewKey}
        files={files}
        pendingFiles={pendingFiles}
        sectionId="unstaged"
        sectionTitle="Uncommitted"
        composerDraftTarget={target}
        options={{}}
        renderHeaderFilenameSuffix={() => null}
        renderHeaderPrefix={() => null}
        onFileCollapsedChange={() => {}}
      />
    </StrictMode>
  );
}

function click(label: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (node) => node.textContent === label,
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return act(() => button.click());
}

function editor() {
  const textarea = container.querySelector("textarea");
  if (!textarea) throw new Error("Comment editor is not available");
  return textarea;
}

function typeComment(text: string) {
  return act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      editor(),
      text,
    );
    editor().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function setup(nextRange: SelectedLineRange = defaultRange): Disposable {
  const reset = () => {
    range = defaultRange;
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  };
  reset();
  range = nextRange;
  container = document.createElement("div");
  return { [Symbol.dispose]: reset };
}

describe("diff comment drafts", () => {
  it("merges a draft into an existing annotation on the same line", async () => {
    using _drafts = setup();
    const original = file("shared.ts");
    const saved = buildDiffReviewComment({
      id: "saved-comment",
      sectionId: "unstaged",
      sectionTitle: "Uncommitted",
      filePath: "shared.ts",
      fileDiff: original.fileDiff,
      range: defaultRange,
      text: "Saved comment",
    });
    if (!saved) throw new Error("Expected a saved comment range");
    useComposerDraftStore.getState().setReviewComments(target, [saved]);

    await using _screen = await render(view([original]), { container });
    expect(container.querySelectorAll('[data-annotation="additions:1"]')).toHaveLength(1);
    await click("Comment on shared.ts");
    expect(container.querySelectorAll('[data-annotation="additions:1"]')).toHaveLength(1);
    expect(container.querySelector("p")?.textContent).toBe("Saved comment");
    expect(editor()).toBeTruthy();
  });

  it("keeps opposite sides and multi-line ranges in their own slots", async () => {
    using _drafts = setup();
    const oppositeSideFile = file("opposite-side.ts");
    const savedOppositeSide = buildDiffReviewComment({
      id: "saved-opposite-side",
      sectionId: "unstaged",
      sectionTitle: "Uncommitted",
      filePath: "opposite-side.ts",
      fileDiff: oppositeSideFile.fileDiff,
      range: { start: 1, end: 1, side: "deletions" },
      text: "Saved deletion comment",
    });
    if (!savedOppositeSide) throw new Error("Expected a saved deletion comment range");
    useComposerDraftStore.getState().setReviewComments(target, [savedOppositeSide]);
    await using _oppositeScreen = await render(view([oppositeSideFile]), { container });
    await click("Comment on opposite-side.ts");
    expect(container.querySelectorAll('[data-annotation="deletions:1"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-annotation="additions:1"]')).toHaveLength(1);

    using _multiline = setup({ start: 1, end: 2, side: "additions" });
    const multilineFile = file(
      "multiline.ts",
      1,
      "change",
      undefined,
      "@@ -1 +1,2 @@\n-old\n+new\n+second\n",
    );
    const savedMultiline = buildDiffReviewComment({
      id: "saved-multiline",
      sectionId: "unstaged",
      sectionTitle: "Uncommitted",
      filePath: "multiline.ts",
      fileDiff: multilineFile.fileDiff,
      range: { start: 1, end: 2, side: "additions" },
      text: "Saved multi-line comment",
    });
    if (!savedMultiline) throw new Error("Expected a saved multi-line comment range");
    useComposerDraftStore.getState().setReviewComments(target, [savedMultiline]);
    await using _multilineScreen = await render(view([multilineFile], "multiline"), { container });
    await click("Comment on multiline.ts");
    expect(container.querySelectorAll('[data-annotation="additions:2"]')).toHaveLength(1);
  });

  it("keeps the text and quoted line through refresh and a provisional lazy patch", async () => {
    using _drafts = setup();
    const original = file("shared.ts", 1, "rename-pure", "old.ts");
    await using screen = await render(view([original]), { container });
    await click("Comment on shared.ts");
    await typeComment("Keep this draft");
    const refreshed = file(
      "shared.ts",
      2,
      "rename-pure",
      "old.ts",
      "@@ -1 +1,2 @@\n-old\n+inserted\n+new\n",
    );
    await screen.rerender(view([refreshed], "refreshed"));
    expect(editor().value).toBe("Keep this draft");
    expect(container.querySelector("mark")?.textContent).toBe("Line 2");

    await screen.rerender(
      view([], "loading", [
        { ...refreshed.fileDiff, type: "rename-changed", hunks: [], cacheKey: "shared:pending" },
      ]),
    );
    expect(container.querySelector("textarea")).toBeNull();
    await screen.rerender(view([refreshed], "loaded"));
    expect(editor().value).toBe("Keep this draft");
    expect(container.querySelector("mark")?.textContent).toBe("Line 2");
    await click("Comment");
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.reviewComments).toEqual([
      expect.objectContaining({
        filePath: "shared.ts",
        text: "Keep this draft",
        diff: expect.stringContaining("+new"),
        selection: { start: 2, end: 2, side: "additions", endSide: "additions" },
      }),
    ]);
    expect(container.querySelector("p")?.textContent).toBe("Keep this draft");
  });
});
