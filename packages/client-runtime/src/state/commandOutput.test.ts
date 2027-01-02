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

  it("keeps a multiline Sixel image hidden across a running replace and append", () => {
    let view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "Plot:\n\u001bPq",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("Plot:\n");
    view = applyCommandOutputFrame(view, {
      kind: "append",
      text: "!50~-\n!50~\u001b\\done\n",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("Plot:\ndone\n");
  });

  it("restores post-newline text after a running replace or final frame on a cut-off Sixel", () => {
    let view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "Plot:\n\u001bPq\n",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("Plot:\n");
    view = applyCommandOutputFrame(view, {
      kind: "append",
      text: "fatal: plot failed\n",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("Plot:\n\nfatal: plot failed\n");

    const settled = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "Plot:\n\u001bPq~-\nFAILED\n",
      truncated: false,
      running: false,
    });
    expect(settled.output.text).toBe("Plot:\n\nFAILED\n");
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
});
