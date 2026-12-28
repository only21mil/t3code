import { describe, expect, it } from "vite-plus/test";

import { syncPendingUserInputCustomAnswer } from "./RequestCards.logic.ts";

describe("syncPendingUserInputCustomAnswer", () => {
  it("clears native text when the selected option clears the custom draft", () => {
    const calls: string[] = [];
    const input = {
      text: "Use DuckDB",
      setText(text: string) {
        calls.push(text);
      },
    };

    syncPendingUserInputCustomAnswer(input, "");

    expect(calls).toEqual([""]);
  });

  it("does not issue a redundant native update", () => {
    const calls: string[] = [];
    const input = {
      text: "",
      setText(text: string) {
        calls.push(text);
      },
    };

    syncPendingUserInputCustomAnswer(input, "");

    expect(calls).toEqual([]);
  });
});
