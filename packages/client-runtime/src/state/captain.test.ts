import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { captainRequestThreadKeys, captainRowThreadKey, groupCaptainThreads } from "./captain.ts";
import { partitionThreadSubagentRows, type ThreadSubagentOverviewRow } from "./threadSubagents.ts";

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

  it("matches local and remote asking rows from requestThreads before detail hydration", () => {
    const remoteEnv = EnvironmentId.make("remote");
    const remoteRow: ThreadSubagentOverviewRow = {
      ...row("remote-asking", 0, "completed"),
      childThreadId: null,
      rawSubagent: {
        remoteChild: {
          environmentId: remoteEnv,
          threadId: ThreadId.make("remote-thread"),
          label: "Remote",
          title: "Remote worker",
        },
      } as ThreadSubagentOverviewRow["rawSubagent"],
    };
    const keys = captainRequestThreadKeys([
      { environmentId, id: ThreadId.make("local-asking") },
      { environmentId: remoteEnv, id: ThreadId.make("remote-thread") },
    ]);
    const partition = partitionThreadSubagentRows(
      [row("local-asking", 0, "completed"), remoteRow, row("quiet", 0, "completed")],
      { isRowActive: (entry) => keys.has(captainRowThreadKey(entry, environmentId) ?? "") },
    );
    expect(partition.active.map((entry) => entry.key)).toEqual(["local-asking", "remote-asking"]);
    expect(partition.finished.map((entry) => entry.key)).toEqual(["quiet"]);
  });
});
