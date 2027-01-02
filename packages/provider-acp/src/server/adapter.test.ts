import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { McpServerName } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import {
  acpMcpContext,
  acpUnnamedTextEndsInsideCode,
  buildAcpStandardToolTurnItem,
} from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

describe("buildAcpStandardToolTurnItem", () => {
  it("preserves leading and trailing whitespace in read titles from locations and rawInput", () => {
    const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
    const makeBase = (id: string) => ({
      id: TurnItemId.make(id),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: "Read /work/a.ts",
      startedAt: at,
      completedAt: at,
      updatedAt: at,
    });

    const fromLocation = buildAcpStandardToolTurnItem({
      base: makeBase("read-location"),
      toolCall: {
        toolCallId: "read-location",
        kind: "read",
        data: { locations: [{ path: "/work/a.ts " }] },
      },
      searchedFile: false,
    });
    expect(fromLocation.title).toBe("Read /work/a.ts ");
    expect(fromLocation.type === "dynamic_tool" ? fromLocation.input : undefined).toEqual({
      path: "/work/a.ts ",
    });

    const fromInput = buildAcpStandardToolTurnItem({
      base: makeBase("read-input"),
      toolCall: {
        toolCallId: "read-input",
        kind: "read",
        data: { rawInput: { path: " trailing.ts " } },
      },
      searchedFile: false,
    });
    expect(fromInput.title).toBe("Read  trailing.ts ");
  });
});
