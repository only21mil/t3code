import { describe, expect, it } from "vite-plus/test";

import {
  formatTerminalContextReference,
  migrateLegacyTerminalContextPlaceholders,
} from "./terminalContext";

describe("migrateLegacyTerminalContextPlaceholders", () => {
  it("preserves a legacy placeholder when its terminal context is unavailable", () => {
    expect(migrateLegacyTerminalContextPlaceholders("before \uFFFC after", [])).toBe(
      "before \uFFFC after",
    );
  });

  it("migrates available contexts while preserving later unmatched placeholders", () => {
    const context = {
      id: "terminal-1",
      terminalLabel: "Shell",
      lineStart: 4,
      lineEnd: 6,
    };

    expect(migrateLegacyTerminalContextPlaceholders("first \uFFFC second \uFFFC", [context])).toBe(
      `first ${formatTerminalContextReference(context)} second \uFFFC`,
    );
  });
});
