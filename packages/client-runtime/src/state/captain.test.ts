import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadBackgroundWorkflow } from "../workflows.ts";
import { groupCaptainThreads, orderCaptainRows } from "./captain.ts";
import type { ThreadSubagentOverviewRow } from "./threadSubagents.ts";

const environmentId = EnvironmentId.make("here");
const row = (
  id: string,
  depth: number,
  status: ThreadSubagentOverviewRow["status"],
  backgroundWorkflow?: ThreadBackgroundWorkflow,
): ThreadSubagentOverviewRow => {
  const active = status === "running" || status === "pending" || status === "waiting";
  return {
    key: id,
    depth,
    parentThreadId: ThreadId.make("parent"),
    childThreadId: backgroundWorkflow === undefined ? ThreadId.make(id) : null,
    subagent: null,
    rawSubagent: null,
    childShell: null,
    workflowGroup: null,
    ...(backgroundWorkflow === undefined ? {} : { backgroundWorkflow }),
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

const workflowRow = (
  runId: string,
  depth: number,
  status: "running" | "waiting" | "paused",
  needsPerson: boolean,
): ThreadBackgroundWorkflow => ({
  environmentId,
  node: {
    run: {
      runId,
      workflow: "review",
      version: 1,
      title: `review ${runId}`,
      status,
      detail: null,
      result: null,
      pauses: status === "paused" ? 1 : 0,
      retired: false,
      resumesAt: null,
      parentRunId: null,
      parentStep: null,
      startedAt: "2026-11-20T00:00:00.000Z",
      updatedAt: "2026-11-20T00:00:00.000Z",
      endedAt: null,
    },
    questions: needsPerson
      ? [
          {
            runId,
            name: "confirm",
            kind: "choice",
            request: { title: "Continue?" },
            askedAt: "2026-11-20T00:00:00.000Z",
            thread: null,
          },
        ]
      : [],
    children: [],
  },
});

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

  it("promotes leads with asking nested workflows to needsYou and keeps failed leads with active workflows out of failed", () => {
    const rows = [
      row("lead-asking-done", 0, "completed"),
      row("wf-asking-done", 1, "waiting", workflowRow("run-1", 1, "waiting", true)),
      row("lead-asking-failed", 0, "failed"),
      row("wf-asking-failed", 1, "waiting", workflowRow("run-2", 1, "waiting", true)),
      row("lead-running-failed", 0, "failed"),
      row("wf-running-failed", 1, "running", workflowRow("run-3", 1, "running", false)),
      row("lead-card-ask", 0, "idle"),
      row("lead-plain-failed", 0, "failed"),
    ];
    const requestThreads = [{ environmentId, id: ThreadId.make("lead-card-ask") }];
    const groups = groupCaptainThreads(rows, requestThreads, environmentId);
    expect(
      Object.fromEntries([...groups].map(([group, members]) => [group, members.map((m) => m.key)])),
    ).toEqual({
      needsYou: ["lead-card-ask", "lead-asking-done", "lead-asking-failed"],
      working: ["lead-running-failed"],
      waiting: [],
      failed: ["lead-plain-failed"],
      done: [],
      stopped: [],
    });
    const ordered = orderCaptainRows(rows, [], environmentId).map((m) => m.key);
    expect(ordered.slice(0, 4)).toEqual([
      "lead-asking-done",
      "wf-asking-done",
      "lead-asking-failed",
      "wf-asking-failed",
    ]);
    expect(ordered.slice(4, 6)).toEqual(["lead-running-failed", "wf-running-failed"]);
    expect(ordered.slice(6)).toEqual(["lead-plain-failed", "lead-card-ask"]);
  });

  it("promotes a workflow owner row to needsYou when a member workflow asks a person", () => {
    const memberId = ThreadId.make("member-1");
    const runtimeBase = {
      role: null,
      model: null,
      effort: null,
      activationCount: 1,
      usage: null,
      progress: null,
      lastToolName: null,
      result: null,
      error: null,
      outputFile: null,
      parentAgentId: null,
      agentIndex: null,
      phaseIndex: null,
      phaseTitle: null,
      attempt: null,
      workflowName: null,
      phases: [],
      runHandles: null,
      recentActivity: [],
      firstSeenAt: "2026-11-20T00:00:00.000Z",
      startedAt: "2026-11-20T00:00:00.000Z",
      completedAt: "2026-11-20T00:01:00.000Z",
      updatedAt: "2026-11-20T00:01:00.000Z",
    };
    const owner: ThreadSubagentOverviewRow = {
      ...row("claude-wf", 0, "failed"),
      workflowGroup: {
        workflow: {
          ...runtimeBase,
          id: "claude-wf",
          kind: "workflow",
          title: "Review workflow",
          status: "completed",
          childThreadId: null,
        },
        phases: [],
        unphasedMembers: [
          {
            ...runtimeBase,
            id: "member-1-node",
            kind: "workflow_agent",
            title: "Reviewer",
            status: "completed",
            agentIndex: 0,
            childThreadId: memberId,
          },
        ],
      },
    };
    const memberDescendants = new Map<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>([
      [memberId, [row("member-wf", 1, "waiting", workflowRow("run-member", 1, "waiting", true))]],
    ]);
    const groups = groupCaptainThreads([owner], [], environmentId, memberDescendants);
    expect(groups.get("needsYou")?.map((m) => m.key)).toEqual(["claude-wf"]);
    expect(groups.get("failed") ?? []).toEqual([]);
  });
});
