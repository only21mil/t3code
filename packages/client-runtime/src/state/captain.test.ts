import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun } from "@t3tools/contracts/workflow";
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

const backgroundWorkflowRow = (
  key: string,
  depth: number,
  runOverrides: Partial<WorkflowRun>,
  questions: ReadonlyArray<WorkflowQuestion> = [],
): ThreadSubagentOverviewRow => {
  const run: WorkflowRun = {
    runId: key,
    workflow: "review",
    version: 1,
    title: `Run ${key}`,
    status: "waiting",
    detail: null,
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: "2026-06-20T01:00:00.000Z",
    updatedAt: "2026-06-20T01:00:05.000Z",
    endedAt: null,
    ...runOverrides,
  };
  return {
    ...row(key, depth, "waiting"),
    childThreadId: null,
    backgroundWorkflow: {
      environmentId,
      node: {
        run,
        questions: [...questions],
        children: [],
      },
    },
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

  it("files a captain's own agent-step workflow under working and keeps sleeping workflows waiting", () => {
    const rows = [
      backgroundWorkflowRow("wf-sleep", 0, { status: "waiting", detail: "sleep 5m" }),
      row("thread-waiting", 0, "waiting"),
      backgroundWorkflowRow("wf-agent", 0, { status: "waiting", detail: "agent review" }),
    ];
    const groups = groupCaptainThreads(rows, [], environmentId);
    expect(groups.get("working")?.map(({ key }) => key)).toEqual(["wf-agent"]);
    expect(groups.get("waiting")?.map(({ key }) => key)).toEqual(["wf-sleep", "thread-waiting"]);
    expect(orderCaptainRows(rows, [], environmentId).map(({ key }) => key)).toEqual([
      "wf-agent",
      "wf-sleep",
      "thread-waiting",
    ]);
  });

  it("lifts leads whose nested background workflow asks a question or pauses into needsYou", () => {
    const workingLeads = Array.from({ length: 8 }, (_, index) =>
      row(`lead-${index + 1}`, 0, "running"),
    );
    const askingLead = row("lead-9", 0, "completed");
    const askingWorkflow = backgroundWorkflowRow(
      "wf-ask",
      1,
      { status: "waiting", detail: "ask approval" },
      [
        {
          runId: "wf-ask",
          name: "approval",
          request: { title: "Ship it?" },
          askedAt: "2026-06-20T01:00:05.000Z",
          thread: null,
        },
      ],
    );
    const pausedLead = row("lead-10", 0, "completed");
    const pausedWorkflow = backgroundWorkflowRow("wf-paused", 1, {
      status: "paused",
      detail: "step failed",
    });
    const memberRow: ThreadSubagentOverviewRow = {
      ...row("claude-wf", 0, "completed"),
      childThreadId: null,
      workflowGroup: {
        workflow: { id: "claude-wf", status: "completed" } as never,
        phases: [],
        unphasedMembers: [
          { childThreadId: "member-1", label: "Reviewer", state: "completed" } as never,
        ],
      } as never,
    };
    const memberDescendants = new Map<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>([
      [
        ThreadId.make("member-1"),
        [backgroundWorkflowRow("wf-member-paused", 1, { status: "paused", detail: "boom" })],
      ],
    ]);

    const rows = [
      ...workingLeads,
      askingLead,
      askingWorkflow,
      pausedLead,
      pausedWorkflow,
      memberRow,
    ];
    const groups = groupCaptainThreads(rows, [], environmentId, memberDescendants);
    expect(groups.get("needsYou")?.map(({ key }) => key)).toEqual([
      "lead-9",
      "lead-10",
      "claude-wf",
    ]);
    expect(groups.get("working")?.map(({ key }) => key)).toEqual(
      workingLeads.map(({ key }) => key),
    );
    expect(groups.get("done")).toEqual([]);
    expect(
      orderCaptainRows(rows, [], environmentId, memberDescendants)
        .slice(0, 5)
        .map(({ key }) => key),
    ).toEqual(["lead-9", "wf-ask", "lead-10", "wf-paused", "claude-wf"]);
  });

  it("limits flat needsYou to rows displaying each workflow and sorts thread approvals first", () => {
    const questionFor = (runId: string): WorkflowQuestion => ({
      runId,
      name: "approval",
      request: { title: "Proceed?" },
      askedAt: "2026-06-20T01:00:05.000Z",
      thread: null,
    });
    const nestedWorkflowRows = [1, 2, 3, 4].flatMap((index) => [
      row(`lead-${index}`, 0, "completed"),
      row(`worker-${index}`, 1, "completed"),
      backgroundWorkflowRow(`wf-${index}`, 2, { status: "waiting", detail: "ask approval" }, [
        questionFor(`wf-${index}`),
      ]),
    ]);
    const memberLead = row("lead-member", 0, "completed");
    const nestedMemberGroup: ThreadSubagentOverviewRow = {
      ...row("claude-wf", 1, "completed"),
      childThreadId: null,
      workflowGroup: {
        workflow: { id: "claude-wf", status: "completed" } as never,
        phases: [],
        unphasedMembers: [
          { childThreadId: "member-1", label: "Reviewer", state: "completed" } as never,
        ],
      } as never,
    };
    const memberDescendants = new Map<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>([
      [
        ThreadId.make("member-1"),
        [
          backgroundWorkflowRow("wf-member-ask", 1, { status: "waiting", detail: "ask approval" }, [
            questionFor("wf-member-ask"),
          ]),
        ],
      ],
    ]);
    const workingLead = row("lead-working", 0, "running");
    const approvalLead = row("lead-5", 0, "waiting");
    const rows = [workingLead, ...nestedWorkflowRows, memberLead, nestedMemberGroup, approvalLead];
    const requestThreads = [{ environmentId, id: ThreadId.make("lead-5") }];

    const groups = groupCaptainThreads(rows, requestThreads, environmentId, memberDescendants);
    expect(groups.get("needsYou")?.map(({ key }) => key)).toEqual([
      "lead-5",
      "worker-1",
      "worker-2",
      "worker-3",
      "worker-4",
      "claude-wf",
    ]);
    expect(groups.get("working")?.map(({ key }) => key)).toEqual([
      "lead-working",
      "lead-1",
      "lead-2",
      "lead-3",
      "lead-4",
      "lead-member",
    ]);
    expect(groups.get("done")).toEqual([]);

    const orderedKeys = orderCaptainRows(
      rows,
      requestThreads as never,
      environmentId,
      memberDescendants,
    ).map(({ key }) => key);
    expect(orderedKeys.indexOf("lead-1")).toBeLessThan(orderedKeys.indexOf("lead-working"));
    expect(orderedKeys.indexOf("lead-member")).toBeLessThan(orderedKeys.indexOf("lead-working"));
    expect(orderedKeys.indexOf("lead-5")).toBeLessThan(orderedKeys.indexOf("lead-working"));
  });
});
