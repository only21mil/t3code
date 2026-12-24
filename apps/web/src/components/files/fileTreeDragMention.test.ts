import { describe, expect, it, vi } from "@effect/vitest";

import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { createFileTreeDragMentionController } from "./fileTreeDragMention.ts";

const makeTransfer = (plainText = "") => {
  const data = new Map<string, string>([["text/plain", plainText]]);
  return {
    setData: (format: string, value: string) => void data.set(format, value),
    getData: (format: string) => data.get(format) ?? "",
    data,
  };
};

const rowNode = (path: string) => ({
  getAttribute: (name: string) => (name === "data-item-path" ? path : null),
});

describe("createFileTreeDragMentionController", () => {
  it("tags a row drag with the mention payload and flags the drag", () => {
    const controller = createFileTreeDragMentionController({});
    const transfer = makeTransfer();
    controller.handleDragStart({
      dataTransfer: transfer,
      composedPath: () => [{}, rowNode("docs/index.md"), {}],
    });
    expect(transfer.getData(COMPOSER_MENTION_DRAG_TYPE)).toBe("[index.md](docs/index.md)");
    expect(controller.isDragInProgress()).toBe(true);
  });

  it("only releases rows selected by the drag", () => {
    const controller = createFileTreeDragMentionController({});
    const transfer = makeTransfer();
    const deselect = vi.fn();
    const select = vi.fn();

    controller.handleSelectionChange(["docs/index.md"]);
    controller.handleDragStart({
      dataTransfer: transfer,
      composedPath: () => [{}, rowNode("docs/index.md"), {}],
    });
    controller.handleSelectionChange(["docs/index.md"]);
    controller.handleDragEnd(deselect, select);
    expect(deselect).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();

    controller.handleDragStart({
      dataTransfer: transfer,
      composedPath: () => [{}, rowNode("README.md"), {}],
    });
    controller.handleSelectionChange(["README.md"]);
    controller.handleDragEnd(deselect, select);
    expect(deselect).toHaveBeenCalledWith("README.md");
    expect(select).toHaveBeenCalledWith("docs/index.md");
  });
});
