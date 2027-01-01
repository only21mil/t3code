import type { CodeViewDiffItem, FileDiffMetadata, SelectedLineRange } from "@pierre/diffs";
import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { StrictMode, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildFileDiffIdentityKey } from "~/lib/diffRendering";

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

function view(files: ReturnType<typeof file>[], codeViewKey = "initial", allFiles = files) {
  return (
    <StrictMode>
      <AnnotatableCodeView
        codeViewKey={codeViewKey}
        files={files}
        allFiles={allFiles}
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
  it("keeps a filtered draft independent of comments on visible files until its file leaves the diff", async () => {
    using _drafts = setup();
    const source = file("example.ts");
    const files = [file("example.test.ts"), source];
    await using screen = await render(view(files), { container });
    await click("Comment on example.test.ts");
    await typeComment("Cover zero");

    await screen.rerender(view([source], "initial", files));
    expect(container.querySelector("textarea")).toBeNull();
    await click("Comment on example.ts");
    await typeComment("Check the input");
    await click("Comment");
    await screen.rerender(view(files));
    expect(editor().value).toBe("Cover zero");
    expect(container.querySelector("mark")?.textContent).toBe("Line 1");
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.reviewComments).toEqual([
      expect.objectContaining({ filePath: "example.ts", text: "Check the input" }),
    ]);

    await screen.rerender(view([source]));
    await screen.rerender(view(files));
    expect(container.querySelector("textarea")).toBeNull();
  });

  it.each([
    { change: "deleted", patch: "@@ -0,0 +1 @@\n+setup()\n", line: 1, quote: "+setup()" },
    {
      change: "edited",
      patch: "@@ -0,0 +1,2 @@\n+setup()\n+expect(n).toBe(10)\n",
      line: 2,
      quote: "+expect(n).toBe(10)",
    },
  ])(
    "recovers the draft on reselection when its hidden line was $change",
    async ({ patch, line, quote }) => {
      using _drafts = setup({ start: 2, end: 2, side: "additions" });
      const name = "example.test.ts";
      const original = file(
        name,
        1,
        "new",
        undefined,
        "@@ -0,0 +1,2 @@\n+setup()\n+expect(n).toBe(9)\n",
      );
      const refreshed = file(name, 2, "new", undefined, patch);
      await using screen = await render(view([original]), { container });
      await click(`Comment on ${name}`);
      await typeComment("Check this");
      await screen.rerender(view([], "hidden", [original]));
      await screen.rerender(view([], "refreshed", [refreshed]));
      await screen.rerender(view([refreshed], "refreshed"));
      expect(container.querySelector("textarea")).toBeNull();
      expect(container.querySelector("mark")).toBeNull();

      range = { start: line, end: line, side: "additions" };
      await click(`Comment on ${name}`);
      expect(editor().value).toBe("Check this");
      await click("Comment");
      expect(useComposerDraftStore.getState().getComposerDraft(target)?.reviewComments).toEqual([
        expect.objectContaining({ text: "Check this", diff: expect.stringContaining(quote) }),
      ]);
    },
  );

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
        {
          ...refreshed,
          fileKey: "provisional",
          fileDiff: {
            ...refreshed.fileDiff,
            type: "rename-changed",
            hunks: [],
            cacheKey: "shared:pending",
          },
        },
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
