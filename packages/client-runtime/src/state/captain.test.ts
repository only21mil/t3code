import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { groupCaptainThreads, orderCaptainRows } from "./captain.ts";
import type { ThreadSubagentOverviewRow } from "./threadSubagents.ts";

const environmentId = EnvironmentId.make("here");
const row = (
  id: string,
  depth: number,
  status: ThreadSubagentOverviewRow["status"],
): ThreadSubagentOverviewRow => {
  const active = status === "running" || status === "pending" || status === "waiting";
  return {
    key: id,
    depth,
    parentThreadId: ThreadId.make("parent"),
    childThreadId: ThreadId.make(id),
    subagent: null,
    rawSubagent: null,
    childShell: null,
    workflowGroup: null,
    stopTarget: null,
    status,
    active,
    subtreeActive: active,
    childCount: 0,
    startedAt: null,
    completedAt: null,
    updatedAt: null,
    sortTimeMs: 0,
  };
};

describe("a captain's threads by group", () => {
  it("leaves out what its threads' subagents finished, and keeps those at work, failed or asking", () => {
    const groups = groupCaptainThreads(
      [
        row("own-done", 0, "completed"),
        row("old-done", 1, "completed"),
        row("old-idle", 1, "idle"),
        row("own-idle", 0, "idle"),
        row("nested-running", 1, "running"),
        row("nested-failed", 1, "failed"),
        row("nested-asking", 2, "idle"),
      ],
      [{ environmentId, id: ThreadId.make("nested-asking") }],
      environmentId,
    );
    expect(
      Object.fromEntries([...groups].map(([group, rows]) => [group, rows.map(({ key }) => key)])),
    ).toEqual({
      needsYou: ["nested-asking"],
      working: ["nested-running"],
      waiting: [],
      failed: ["nested-failed"],
      done: ["own-done"],
      stopped: ["own-idle"],
    });
  });
});

describe("orderCaptainRows", () => {
  it("orders needsYou rows and trees by summary order while details load and keeps other ranks stable", () => {
    const ordered = orderCaptainRows(
      [
        row("done-first", 0, "completed"),
        row("done-second", 0, "completed"),
        row("ask-b", 0, "idle"),
        row("root-c", 0, "completed"),
        row("ask-c", 1, "idle"),
        row("ask-a", 0, "idle"),
      ],
      [
        { environmentId, id: ThreadId.make("ask-a") },
        { environmentId, id: ThreadId.make("ask-b") },
        { environmentId, id: ThreadId.make("ask-c") },
      ],
      environmentId,
    );
    expect(ordered.map(({ key }) => key)).toEqual([
      "ask-a",
      "ask-b",
      "root-c",
      "ask-c",
      "done-first",
      "done-second",
    ]);
  });

  it("matches groupCaptainThreads needsYou order and lifts trees by their earliest request card", () => {
    const rows = [
      row("root-b", 0, "completed"),
      row("ask-b", 1, "idle"),
      row("root-a", 0, "completed"),
      row("ask-mid", 1, "idle"),
      row("ask-a", 1, "idle"),
    ];
    const requestThreads = [
      { environmentId, id: ThreadId.make("ask-a") },
      { environmentId, id: ThreadId.make("ask-b") },
      { environmentId, id: ThreadId.make("ask-mid") },
    ];
    expect(orderCaptainRows(rows, requestThreads, environmentId).map(({ key }) => key)).toEqual([
      "root-a",
      "ask-mid",
      "ask-a",
      "root-b",
      "ask-b",
    ]);
    expect(
      groupCaptainThreads(
        [row("ask-b", 0, "idle"), row("ask-a", 0, "idle")],
        requestThreads,
        environmentId,
      )
        .get("needsYou")!
        .map(({ key }) => key),
    ).toEqual(
      orderCaptainRows(
        [row("ask-b", 0, "idle"), row("ask-a", 0, "idle")],
        requestThreads,
        environmentId,
      ).map(({ key }) => key),
    );
  });
});
