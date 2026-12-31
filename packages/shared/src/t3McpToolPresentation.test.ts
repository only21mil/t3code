import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  resolveT3McpSummaryAction,
  resolveT3McpToolDefinition,
  resolveT3McpToolPresentation,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveT3McpSummaryAction("t3_thread_configure", {
        toolName: "t3_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });

  it("unwraps nested args for MCP server removal and action tools", () => {
    const cases: ReadonlyArray<readonly [string, unknown, string, string]> = [
      [
        "t3_mcp_server_update",
        { name: "docs", server: null },
        "Remove an MCP server",
        "mcp-server-remove",
      ],
      [
        "t3_mcp_server_update",
        { toolName: "t3_mcp_server_update", args: { name: "docs", server: null } },
        "Remove an MCP server",
        "mcp-server-remove",
      ],
      [
        "t3_mcp_server_update",
        { toolName: "t3_mcp_server_update", args: { name: "docs", server: { enabled: false } } },
        "Set up an MCP server",
        "mcp-server-update",
      ],
      [
        "t3_mcp_server_update",
        { name: "docs", server: { enabled: false }, args: { server: null } },
        "Set up an MCP server",
        "mcp-server-update",
      ],
      [
        "t3_queue",
        { toolName: "t3_queue", args: { action: "list" } },
        "List queued messages",
        "queue-list",
      ],
      [
        "t3_pending_request",
        { toolName: "t3_pending_request", args: { action: "list" } },
        "List pending questions",
        "question-list",
      ],
      [
        "t3_thread_transfer",
        { toolName: "t3_thread_transfer", args: { action: "status" } },
        "Read thread transfers",
        "thread-transfers",
      ],
      [
        "preview_act",
        { toolName: "preview_act", args: { action: "click" } },
        "Click in the preview browser",
        "browser",
      ],
    ];
    for (const [toolName, input, displayName, summaryAction] of cases) {
      expect(resolveT3McpToolDefinition(toolName, input)).toMatchObject({
        displayName,
        summaryAction,
      });
    }
  });
});
