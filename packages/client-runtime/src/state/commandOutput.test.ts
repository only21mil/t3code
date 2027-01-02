import { describe, expect, it } from "vite-plus/test";

import { applyCommandOutputFrame, EMPTY_COMMAND_OUTPUT } from "./commandOutput.ts";

describe("applyCommandOutputFrame", () => {
  it("continues an escape and a redraw split across appends", () => {
    let view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "install\n12%\u001b[3",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("install\n12%");
    view = applyCommandOutputFrame(view, {
      kind: "append",
      text: "2m\r100%\u001b[0m\n",
      truncated: false,
      running: true,
    });
    // The colour opened before the redraw survives it.
    expect(view.output.text).toBe("install\n\u001b[0;32m100%\u001b[0m\n");
    expect(view.running).toBe(true);
  });

  it("removes the old server's scroll padding only from a running replacement", () => {
    const padding = "\n".repeat(63);
    const text = `before\n${padding}\u001b[2Jafter`;
    const frame = { kind: "replace", text, truncated: false, running: true } as const;
    expect(applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, frame).output.text).toBe("before\nafter");
    const plain = `before\n${padding}after`;
    for (const other of [
      { ...frame, kind: "append" as const },
      { ...frame, running: false },
    ]) {
      expect(applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, other).output.text).toBe(plain);
    }
  });

  it("moves to the right column after a wide label across frames", () => {
    let view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "运行: FAIL\u001b[7G",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("运行: FAIL");
    view = applyCommandOutputFrame(view, {
      kind: "append",
      text: "PASS\n",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("运行: PASS\n");
  });

  it("keeps combining marks and emoji modifiers attached across mid-line frames", () => {
    let view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "waiting\rcafe",
      truncated: false,
      running: true,
    });
    view = applyCommandOutputFrame(view, {
      kind: "append",
      text: "\u0301.",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("cafe\u0301.ng");

    let emojiView = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "waiting\r👍",
      truncated: false,
      running: true,
    });
    emojiView = applyCommandOutputFrame(emojiView, {
      kind: "append",
      text: "\u{1F3FD}: FAIL\u001b[5GPASS\n",
      truncated: false,
      running: true,
    });
    expect(emojiView.output.text).toBe("👍\u{1F3FD}: PASS\n");

    let narrowEmojiView = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "waiting\r✌",
      truncated: false,
      running: true,
    });
    narrowEmojiView = applyCommandOutputFrame(narrowEmojiView, {
      kind: "append",
      text: "\u{1F3FD}: FAIL\u001b[5GPASS\n",
      truncated: false,
      running: true,
    });
    expect(narrowEmojiView.output.text).toBe("✌\u{1F3FD}: PASS\n");
  });
});
