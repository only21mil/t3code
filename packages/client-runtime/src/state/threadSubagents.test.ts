import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import {
  collectDisplayedSubagentThreadIdsByEnvironment,
  deriveThreadSubagentsOverview,
  hasAnyThreadSubagents,
  resolveSubagentStopTarget,
} from "./threadSubagents.ts";
import { indexActiveBackgroundWorkflowsByThread } from "../workflows.ts";
import {
  captainHasStoppableWork,
  groupBackgroundWorkflowsByParent,
  groupCaptainThreads,
  orderCaptainRows,
} from "./captain.ts";
import type { WorkflowRun } from "@t3tools/contracts/workflow";

const at = (iso: string) => DateTime.makeUnsafe(iso);

function subagent(
  overrides: Omit<Partial<OrchestrationV2Subagent>, "id"> & { readonly id: string },
): OrchestrationV2Subagent {
  const { id, ...rest } = overrides;
  return {
    id: NodeId.make(id),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    parentNodeId: NodeId.make("node-1"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: ThreadId.make(`thread-child-${id}`),
    nativeTaskRef: null,
    prompt: "Do the thing",
    title: "Worker",
    model: "gpt-5.4",
    status: "running",
    result: null,
    startedAt: at("2026-06-20T00:00:00.000Z"),
    completedAt: null,
    updatedAt: at("2026-06-20T00:00:01.000Z"),
    ...rest,
  };
}

const run = (
  id: string,
  status: "queued" | "running" | "completed" | "cancelled" | "rolled_back",
  overrides: { readonly ordinal?: number; readonly started?: boolean } = {},
) =>
  ({
    id: RunId.make(id),
    status,
    ordinal: overrides.ordinal ?? Number(id.slice("run-".length)),
    startedAt: overrides.started === false ? null : at("2026-06-20T00:00:00.000Z"),
  }) as never;
const stopAgent = {
  id: NodeId.make("agent"),
  threadId: ThreadId.make("parent"),
  childThreadId: ThreadId.make("child"),
  status: "running" as const,
  origin: "app_owned" as const,
  driver: ProviderDriverKind.make("codex"),
  runId: RunId.make("run"),
  nativeTaskRef: null,
};

describe("resolveSubagentStopTarget", () => {
  it.each(["pending", "running", "waiting"] as const)(
    "stops the parent task and child of an app-owned %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toEqual({
        kind: "subagent",
        input: { threadId: stopAgent.threadId, subagentId: stopAgent.id },
      });
      expect(resolveSubagentStopTarget({ ...stopAgent, status, childThreadId: null })).toBeNull();
    },
  );

  it.each(["idle", "completed", "failed", "cancelled", "interrupted"] as const)(
    "offers no Stop for a %s agent",
    (status) => {
      expect(resolveSubagentStopTarget({ ...stopAgent, status })).toBeNull();
    },
  );

  const native = {
    ...stopAgent,
    origin: "provider_native" as const,
    driver: ProviderDriverKind.make("claudeAgent"),
    childThreadId: null,
    nativeTaskRef: {
      driver: ProviderDriverKind.make("claudeAgent"),
      strength: "strong" as const,
      nativeId: "native-task",
    },
  };

  it("targets a supported native task without interrupting its parent run", () => {
    expect(resolveSubagentStopTarget(native)).toEqual({
      kind: "subagent",
      input: { threadId: native.threadId, subagentId: native.id },
    });
  });

  it("hides native Stop when the task cannot be identified or stopped", () => {
    expect(resolveSubagentStopTarget({ ...native, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, strength: "weak" },
      }),
    ).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: null },
      }),
    ).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, runId: null })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, status: "completed" })).toBeNull();
    expect(
      resolveSubagentStopTarget({ ...native, driver: ProviderDriverKind.make("codex") }),
    ).toBeNull();
  });

  it("stops the whole workflow through its own command", () => {
    const workflow = { name: "Review", phases: [], agents: [] };
    expect(resolveSubagentStopTarget({ ...native, workflow })).toEqual({
      kind: "workflow",
      input: { threadId: native.threadId, subagentId: native.id },
    });
    expect(resolveSubagentStopTarget({ ...native, workflow, status: "waiting" })).toBeNull();
    expect(resolveSubagentStopTarget({ ...stopAgent, workflow })).toBeNull();
    expect(resolveSubagentStopTarget({ ...native, workflow, nativeTaskRef: null })).toBeNull();
    expect(
      resolveSubagentStopTarget({
        ...native,
        workflow,
        nativeTaskRef: { ...native.nativeTaskRef, nativeId: "" },
      }),
    ).toBeNull();
  });
});

describe("deriveThreadSubagentsOverview", () => {
  const parentId = ThreadId.make("thread-1");

  const agentsWithNextTask = (child: string) => {
    const projection = {
      runs: [run("run-1", "running")],
      subagents: [
        subagent({
          id: "original",
          childThreadId: ThreadId.make("reviewer"),
          status: "completed",
          result: "Review complete",
          completedAt: at("2026-06-20T00:00:01.000Z"),
        }),
        subagent({
          id: "next",
          childThreadId: ThreadId.make(child),
          startedAt: at("2026-06-20T00:00:02.000Z"),
          updatedAt: at("2026-06-20T00:00:02.000Z"),
        }),
      ],
    };
    return deriveThreadSubagentsOverview({ currentThreadId: parentId, projection, shells: [] })
      .totalCount;
  };

  it("counts a second delegated thread as another agent", () => {
    expect(agentsWithNextTask("writer")).toBe(2);
  });

  it("counts a follow-up in the same delegated thread as one agent", () => {
    expect(agentsWithNextTask("reviewer")).toBe(1);
  });

  it("leaves out a settled delegated child that a settled family read no longer has", () => {
    const archivedId = ThreadId.make("child-archived");
    const keptId = ThreadId.make("child-kept");
    const liveId = ThreadId.make("child-live");
    const runs = [run("run-1", "running")];
    const subagents = [
      subagent({ id: "archived", childThreadId: archivedId, status: "completed" }),
      subagent({ id: "kept", childThreadId: keptId, status: "completed" }),
      subagent({ id: "live", childThreadId: liveId, status: "running" }),
    ];
    // Archiving removes the child's shell; the parent keeps its subagent record.
    const shells = [
      {
        id: keptId,
        status: "idle",
        activityRunStatus: null,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:00:10.000Z"),
        createdAt: at("2026-06-20T00:00:00.000Z"),
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;
    const derive = (childShellsComplete: boolean) =>
      deriveThreadSubagentsOverview({
        currentThreadId: parentId,
        projection: { runs, subagents },
        shells,
        excludedChildIds: childShellsComplete ? new Set([archivedId]) : null,
      });

    const settled = derive(true);
    expect(settled.rows.map((row) => row.childThreadId).sort()).toEqual([keptId, liveId].sort());
    expect(settled.totalCount).toBe(2);
    // A family read still pending or failed cannot prove the child is gone.
    expect(derive(false).totalCount).toBe(3);
  });

  it("lists a captain's threads on other machines while it has them, with or without a task", () => {
    const linked = (claimId: string) => ({
      claimId,
      environmentId: EnvironmentId.make("box"),
      threadId: ThreadId.make(`thread-${claimId}`),
      label: "Box",
      title: claimId,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    });
    const task = (claimId: string) =>
      subagent({
        id: `task-${claimId}`,
        childThreadId: null,
        title: claimId,
        remoteChild: { ...linked(claimId), claimId },
      });
    const { rows } = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: {
        runs: [run("run-1", "running")],
        subagents: [task("busy"), task("returned")],
        thread: {
          id: parentId,
          createdAt: at("2026-06-20T00:00:00.000Z"),
          linkedThreads: [linked("busy"), linked("idle")],
        },
      },
      shells: [],
    });
    expect(rows.map(({ active, subagent }) => [subagent?.title, active])).toEqual([
      ["busy", true],
      ["idle", false],
    ]);
    // One idle thread is enough to offer the list, and one given back is not.
    const offersList = (claim: ReturnType<typeof linked> | null, rolledBack = "returned") =>
      hasAnyThreadSubagents({
        currentThreadId: parentId,
        projection: {
          runs: [run("run-1", rolledBack === "returned" ? "completed" : "rolled_back")],
          subagents: [task(rolledBack)],
          thread: {
            id: parentId,
            createdAt: at("2026-06-20T00:00:00.000Z"),
            linkedThreads: claim === null ? [] : [claim],
          },
        },
        shells: [],
      });
    expect(offersList(linked("idle"))).toBe(true);
    expect(offersList(null)).toBe(false);
    // Nor does a rewind past its only task take the thread from the captain.
    expect(offersList(linked("idle"), "idle")).toBe(true);
  });

  it("keeps an active grandchild under its settled parent", () => {
    const oldChildId = ThreadId.make("child-old");
    const liveGrandchildId = ThreadId.make("grandchild-live");
    const runs = [run("run-1", "completed"), run("run-2", "running")];
    const subagents = [
      subagent({
        id: "old-parent",
        runId: RunId.make("run-1"),
        childThreadId: oldChildId,
        status: "completed",
      }),
      subagent({
        id: "current-worker",
        runId: RunId.make("run-2"),
        childThreadId: ThreadId.make("child-current"),
        status: "running",
        startedAt: at("2026-06-20T01:00:00.000Z"),
        updatedAt: at("2026-06-20T01:00:05.000Z"),
      }),
    ];
    const shells = [
      {
        id: oldChildId,
        status: "idle",
        activityRunStatus: null,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:00:10.000Z"),
        createdAt: at("2026-06-20T00:00:00.000Z"),
      },
      {
        id: liveGrandchildId,
        status: "running",
        activityRunStatus: "running",
        lineage: {
          rootThreadId: parentId,
          parentThreadId: oldChildId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T01:00:10.000Z"),
        createdAt: at("2026-06-20T01:00:00.000Z"),
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;

    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs, subagents },
      shells,
    });
    expect(overview.rows.map((row) => row.childThreadId)).toEqual([
      "child-current",
      oldChildId,
      liveGrandchildId,
    ]);
  });

  it("counts workflow member descendants alongside agents from earlier turns", () => {
    const staleChildId = ThreadId.make("child-stale-failed");
    const workflowMemberId = ThreadId.make("wf-member-1");
    const workflowDescendantId = ThreadId.make("wf-member-descendant");
    const runs = [run("run-1", "completed"), run("run-2", "running")];
    const subagents = [
      subagent({
        id: "old-stale-failed",
        runId: RunId.make("run-1"),
        childThreadId: staleChildId,
        status: "failed",
        startedAt: at("2026-06-20T00:00:00.000Z"),
        completedAt: at("2026-06-20T00:00:05.000Z"),
        updatedAt: at("2026-06-20T00:00:05.000Z"),
      }),
      subagent({
        id: "old-workflow",
        runId: RunId.make("run-1"),
        childThreadId: null,
        status: "completed",
        workflow: {
          phases: [],
          agents: [
            { index: 1, childThreadId: workflowMemberId, label: "Phase worker", state: "running" },
            { index: 2, label: "Stale worker", state: "queued" },
          ],
        },
        startedAt: at("2026-06-20T00:01:00.000Z"),
        completedAt: at("2026-06-20T00:01:10.000Z"),
        updatedAt: at("2026-06-20T00:01:10.000Z"),
      }),
      subagent({
        id: "current-worker",
        runId: RunId.make("run-2"),
        childThreadId: ThreadId.make("child-current"),
        status: "running",
        startedAt: at("2026-06-20T01:00:00.000Z"),
        updatedAt: at("2026-06-20T01:00:05.000Z"),
      }),
    ];
    const shells = [
      {
        id: staleChildId,
        status: "idle",
        activityRunStatus: "completed",
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:00:20.000Z"),
        createdAt: at("2026-06-20T00:00:00.000Z"),
      },
      {
        id: workflowDescendantId,
        status: "idle",
        activityRunStatus: "completed",
        lineage: {
          rootThreadId: parentId,
          parentThreadId: workflowMemberId,
          relationshipToParent: "subagent",
        },
        updatedAt: at("2026-06-20T00:01:08.000Z"),
        createdAt: at("2026-06-20T00:01:02.000Z"),
      },
    ] as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;

    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: { runs, subagents },
      shells,
    });
    expect(overview.totalCount).toBe(5);
    expect(overview.settledCount).toBe(4);
  });

  it("nests active top-level background workflows under local and remote leads and clears them when terminal", () => {
    const captainEnv = EnvironmentId.make("env-captain");
    const remoteEnv = EnvironmentId.make("env-remote");
    const captainId = ThreadId.make("captain-1");
    const localLeadId = ThreadId.make("lead-local");
    const remoteLeadId = ThreadId.make("lead-remote");

    const wfRun = (
      runId: string,
      status: WorkflowRun["status"],
      overrides: Partial<WorkflowRun> = {},
    ): WorkflowRun => ({
      runId,
      workflow: "pr-lane",
      version: 1,
      title: `Run ${runId}`,
      status,
      detail: null,
      result: null,
      pauses: 0,
      retired: false,
      resumesAt: null,
      parentRunId: null,
      parentStep: null,
      startedAt: "2026-06-20T01:00:00.000Z",
      updatedAt: "2026-06-20T01:00:05.000Z",
      endedAt: ["running", "waiting", "paused"].includes(status)
        ? null
        : "2026-06-20T01:01:00.000Z",
      ...overrides,
    });

    const activeByThread = indexActiveBackgroundWorkflowsByThread([
      {
        environmentId: captainEnv,
        snapshot: {
          workflows: [{ name: "pr-lane", version: 1, triggers: [] }],
          questions: [],
          runs: [
            wfRun("local-running", "running", {
              subject: {
                kind: "thread",
                key: localLeadId,
                address: { threadId: localLeadId },
                title: "",
                url: null,
              },
            }),
            wfRun("local-child", "running", {
              parentRunId: "local-running",
              threadIds: [localLeadId],
            }),
            wfRun("local-completed", "completed", {
              threadIds: [localLeadId],
            }),
            wfRun("local-stopped", "stopped", {
              threadIds: [localLeadId],
            }),
            wfRun("local-cancelled", "cancelled", {
              threadIds: [localLeadId],
            }),
            wfRun("captain-paused", "paused", {
              subject: {
                kind: "url",
                key: "https://github.com/pingdotgg/t3code/pull/1",
                address: { url: "https://github.com/pingdotgg/t3code/pull/1" },
                title: "",
                url: "https://github.com/pingdotgg/t3code/pull/1",
              },
              threadIds: [captainId],
            }),
          ],
        },
      },
      {
        environmentId: remoteEnv,
        snapshot: {
          workflows: [{ name: "pr-lane", version: 1, triggers: [] }],
          questions: [],
          runs: [
            wfRun("remote-waiting", "waiting", {
              threadIds: [remoteLeadId],
            }),
          ],
        },
      },
    ]);

    expect(
      hasAnyThreadSubagents({
        currentThreadId: captainId,
        environmentId: captainEnv,
        projection: null,
        shells: [],
        activeWorkflowsByThread: activeByThread,
      }),
    ).toBe(true);

    const overview = deriveThreadSubagentsOverview({
      currentThreadId: captainId,
      environmentId: captainEnv,
      projection: {
        runs: [run("run-1", "completed")],
        subagents: [
          subagent({
            id: "local-lead",
            threadId: captainId,
            childThreadId: localLeadId,
            status: "completed",
            title: "Local lead",
          }),
          subagent({
            id: "remote-lead",
            threadId: captainId,
            childThreadId: null,
            remoteChild: {
              environmentId: remoteEnv,
              threadId: remoteLeadId,
              label: "Worker box",
              title: "Remote lead",
            },
            status: "completed",
            title: "Remote lead",
          }),
        ],
      },
      shells: [],
      activeWorkflowsByThread: activeByThread,
    });

    expect(overview.backgroundWorkflowCount).toBe(3);
    expect(overview.rows.map((row) => [row.depth, row.key])).toEqual([
      [0, "workflow:env-captain:captain-paused"],
      [0, `remote:${remoteEnv}:${remoteLeadId}`],
      [1, "workflow:env-remote:remote-waiting"],
      [0, "thread:lead-local"],
      [1, "workflow:env-captain:local-running"],
    ]);

    const grouped = groupCaptainThreads(overview.rows, [], captainEnv);
    expect(grouped.get("working")?.map((row) => row.key)).toEqual([
      `remote:${remoteEnv}:${remoteLeadId}`,
      "thread:lead-local",
    ]);
    expect(grouped.get("needsYou")?.map((row) => row.key)).toEqual([
      "workflow:env-captain:captain-paused",
    ]);
    expect(grouped.get("done")).toEqual([]);
    const nested = groupBackgroundWorkflowsByParent(overview.rows);
    expect(nested.get("thread:lead-local")?.map((entry) => entry.node.run.runId)).toEqual([
      "local-running",
    ]);
    expect(
      nested.get(`remote:${remoteEnv}:${remoteLeadId}`)?.map((entry) => entry.node.run.runId),
    ).toEqual(["remote-waiting"]);
    expect(orderCaptainRows(overview.rows, [], captainEnv).map((row) => row.key)).toEqual([
      "workflow:env-captain:captain-paused",
      `remote:${remoteEnv}:${remoteLeadId}`,
      "workflow:env-remote:remote-waiting",
      "thread:lead-local",
      "workflow:env-captain:local-running",
    ]);

    // Once runs become terminal they clear away and the leads settle back to Done.
    const cleared = indexActiveBackgroundWorkflowsByThread([
      {
        environmentId: captainEnv,
        snapshot: {
          workflows: [{ name: "pr-lane", version: 1, triggers: [] }],
          questions: [],
          runs: [wfRun("local-running", "completed", { threadIds: [localLeadId] })],
        },
      },
    ]);
    const settled = deriveThreadSubagentsOverview({
      currentThreadId: captainId,
      environmentId: captainEnv,
      projection: {
        runs: [run("run-1", "completed")],
        subagents: [
          subagent({
            id: "local-lead",
            threadId: captainId,
            childThreadId: localLeadId,
            status: "completed",
            title: "Local lead",
          }),
        ],
      },
      shells: [],
      activeWorkflowsByThread: cleared,
    });
    expect(settled.backgroundWorkflowCount).toBe(0);
    expect(settled.rows.map((row) => row.key)).toEqual(["thread:lead-local"]);
    expect(groupCaptainThreads(settled.rows, [], captainEnv).get("done")?.length).toBe(1);
    expect(
      hasAnyThreadSubagents({
        currentThreadId: captainId,
        environmentId: captainEnv,
        projection: null,
        shells: [],
        activeWorkflowsByThread: cleared,
      }),
    ).toBe(false);
  });

  it("keeps depth-1 owners visible for nested workflows, deduplicates shared runs onto their subject, and attaches runs on workflow members", () => {
    const env = EnvironmentId.make("env-1");
    const captainId = ThreadId.make("captain-1");
    const leadA = ThreadId.make("lead-a");
    const leadB = ThreadId.make("lead-b");
    const leadC = ThreadId.make("lead-c");
    const workerId = ThreadId.make("worker-1");
    const memberId = ThreadId.make("member-1");

    const wfRun = (
      runId: string,
      status: WorkflowRun["status"],
      overrides: Partial<WorkflowRun> = {},
    ): WorkflowRun => ({
      runId,
      workflow: "review",
      version: 1,
      title: `Run ${runId}`,
      status,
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
      ...overrides,
    });

    const activeByThread = indexActiveBackgroundWorkflowsByThread([
      {
        environmentId: env,
        snapshot: {
          workflows: [{ name: "review", version: 1, triggers: [] }],
          questions: [],
          runs: [
            // Started by leadC with --subject leadB: must appear once under leadB only.
            wfRun("shared-run", "running", {
              subject: {
                kind: "thread",
                key: leadB,
                address: { threadId: leadB },
                title: "",
                url: null,
              },
              threadIds: [leadB, leadC],
            }),
            // Started by a completed worker beneath a completed lead.
            wfRun("worker-run", "running", {
              subject: {
                kind: "thread",
                key: workerId,
                address: { threadId: workerId },
                title: "",
                url: null,
              },
              threadIds: [workerId],
            }),
            // Started by captain with --subject pointing at a Claude workflow member.
            wfRun("member-run", "running", {
              subject: {
                kind: "thread",
                key: memberId,
                address: { threadId: memberId },
                title: "",
                url: null,
              },
              threadIds: [memberId, captainId],
            }),
          ],
        },
      },
    ]);

    const workerShell = {
      id: workerId,
      title: "Worker",
      status: "idle",
      activityRunStatus: "completed",
      lineage: {
        rootThreadId: captainId,
        parentThreadId: leadA,
        relationshipToParent: "subagent",
      },
      createdAt: at("2026-06-20T00:00:00.000Z"),
      updatedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:00:00.000Z"),
      latestRunCompletedAt: at("2026-06-20T00:05:00.000Z"),
      activityRunStartedAt: null,
      runningSubagentCount: 0,
      forkedFrom: null,
    } as unknown as OrchestrationV2ThreadShell;

    const overview = deriveThreadSubagentsOverview({
      currentThreadId: captainId,
      environmentId: env,
      projection: {
        runs: [run("run-1", "completed")],
        subagents: [
          subagent({
            id: "lead-a-node",
            threadId: captainId,
            childThreadId: leadA,
            status: "completed",
            title: "Lead A",
          }),
          subagent({
            id: "lead-b-node",
            threadId: captainId,
            childThreadId: leadB,
            status: "completed",
            title: "Lead B",
          }),
          subagent({
            id: "lead-c-node",
            threadId: captainId,
            childThreadId: leadC,
            status: "completed",
            title: "Lead C",
          }),
          subagent({
            id: "claude-wf",
            threadId: captainId,
            childThreadId: null,
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "completed",
            workflow: {
              phases: [],
              agents: [
                { index: 0, childThreadId: memberId, label: "Reviewer", state: "completed" },
              ],
            },
          }),
        ],
      },
      shells: [workerShell],
      activeWorkflowsByThread: activeByThread,
    });

    // No duplicate row keys across overview rows and member descendants.
    const allRows = [...overview.rows, ...[...overview.workflowMemberDescendants.values()].flat()];
    const allKeys = allRows.map((row) => row.key);
    expect(new Set(allKeys).size).toBe(allKeys.length);
    expect(overview.backgroundWorkflowCount).toBe(3);
    expect(overview.liveCount).toBe(3);

    // shared-run attaches to leadB (its subject), not leadC; worker-run stays under workerId.
    const byParent = groupBackgroundWorkflowsByParent(overview.rows);
    expect(byParent.get("thread:lead-c") ?? []).toEqual([]);
    expect(byParent.get("thread:lead-b")?.map((entry) => entry.node.run.runId)).toEqual([
      "shared-run",
    ]);
    expect(byParent.get(`thread:${workerId}`)?.map((entry) => entry.node.run.runId)).toEqual([
      "worker-run",
    ]);

    // Depth-1 completed worker stays in working so CaptainThreadsPanel still renders worker-run,
    // while owner-only sibling leadC stays in done.
    const grouped = groupCaptainThreads(overview.rows, [], env);
    const workingKeys = grouped.get("working")?.map((row) => row.key);
    expect(workingKeys).toContain(`thread:${workerId}`);
    expect(workingKeys).toContain("thread:lead-a");
    expect(workingKeys).toContain("thread:lead-b");
    expect(grouped.get("done")?.map((row) => row.key)).toContain("thread:lead-c");

    // An idle captain with only a background workflow row is not stoppable via thread.stop.
    expect(captainHasStoppableWork(overview.rows, [])).toBe(false);
    expect(
      captainHasStoppableWork(
        overview.rows.filter((row) => row.backgroundWorkflow !== undefined),
        [{ status: "completed" }],
      ),
    ).toBe(false);
    expect(captainHasStoppableWork(overview.rows, [{ status: "running" }])).toBe(true);

    // member-run attaches to the Claude workflow member in the full tree, and in captain grouping
    // it surfaces once under the visible Claude workflow row (which moves to working).
    expect(overview.rows.some((row) => row.key === `workflow:${env}:member-run`)).toBe(false);
    expect(overview.workflowMemberDescendants.get(memberId)?.map((row) => row.key)).toEqual([
      `workflow:${env}:member-run`,
    ]);
    expect(overview.rows.find((row) => row.key === "subagent:claude-wf")?.subtreeActive).toBe(true);
    const captainByParent = groupBackgroundWorkflowsByParent(
      overview.rows,
      overview.workflowMemberDescendants,
    );
    expect(captainByParent.get("subagent:claude-wf")?.map((entry) => entry.node.run.runId)).toEqual(
      ["member-run"],
    );
    const captainGrouped = groupCaptainThreads(
      overview.rows,
      [],
      env,
      overview.workflowMemberDescendants,
    );
    expect(captainGrouped.get("working")?.map((row) => row.key)).toContain("subagent:claude-wf");
    expect(captainGrouped.get("done")?.map((row) => row.key) ?? []).not.toContain(
      "subagent:claude-wf",
    );
    const captainOrdered = orderCaptainRows(
      overview.rows,
      [],
      env,
      overview.workflowMemberDescendants,
    ).map((row) => row.key);
    expect(captainOrdered.indexOf("subagent:claude-wf")).toBeLessThan(
      captainOrdered.indexOf("thread:lead-c"),
    );
    expect(
      collectDisplayedSubagentThreadIdsByEnvironment({
        environmentId: env,
        currentThreadId: captainId,
        projection: {
          runs: [],
          subagents: [
            subagent({
              id: "claude-wf",
              threadId: captainId,
              childThreadId: null,
              driver: ProviderDriverKind.make("claudeAgent"),
              status: "completed",
              workflow: {
                phases: [],
                agents: [
                  { index: 0, childThreadId: memberId, label: "Reviewer", state: "completed" },
                ],
              },
            }),
            subagent({
              id: "remote-worker",
              threadId: captainId,
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("env-remote"),
                threadId: ThreadId.make("remote-t1"),
                label: "Remote",
              },
            }),
          ],
        },
        shells: [workerShell],
      }),
    ).toEqual({
      [env]: [captainId, memberId, workerId].sort(),
      "env-remote": ["remote-t1"],
    });
  });

  it("ranks a lead whose nested workflow needs the user in needsYou above failed and working", () => {
    const env = EnvironmentId.make("env-a");
    const captainId = ThreadId.make("captain");
    const failedLeadId = ThreadId.make("lead-failed");
    const completedLeadId = ThreadId.make("lead-completed");
    const requestLeadId = ThreadId.make("lead-request");
    const wfRun = (
      runId: string,
      status: WorkflowRun["status"],
      threadId: ThreadId,
      parentRunId: string | null = null,
    ): WorkflowRun => ({
      runId,
      workflow: "review",
      version: 1,
      title: `Review ${runId}`,
      status,
      detail: null,
      result: null,
      pauses: status === "paused" ? 1 : 0,
      retired: false,
      resumesAt: null,
      parentRunId,
      parentStep: parentRunId === null ? null : "child",
      subject:
        parentRunId === null
          ? { kind: "thread", key: threadId, address: { threadId }, title: "", url: null }
          : undefined,
      threadIds: parentRunId === null ? [threadId] : undefined,
      startedAt: "2026-06-20T00:01:00.000Z",
      updatedAt: "2026-06-20T00:01:00.000Z",
      endedAt: null,
    });
    const activeByThread = indexActiveBackgroundWorkflowsByThread([
      {
        environmentId: env,
        snapshot: {
          workflows: [{ name: "review", version: 1, triggers: [] }],
          runs: [
            wfRun("paused-run", "paused", failedLeadId),
            wfRun("parent-waiting", "waiting", completedLeadId),
            wfRun("child-asking", "waiting", completedLeadId, "parent-waiting"),
          ],
          questions: [
            {
              runId: "child-asking",
              name: "approve",
              kind: "approval",
              request: { title: "Ship?", choices: ["Yes", "No"] },
              askedAt: "2026-06-20T00:02:00.000Z",
              thread: null,
            },
          ],
        },
      },
    ]);
    const overview = deriveThreadSubagentsOverview({
      currentThreadId: captainId,
      environmentId: env,
      projection: {
        runs: [run("run-1", "completed")],
        subagents: [
          subagent({
            id: "failed-node",
            threadId: captainId,
            childThreadId: failedLeadId,
            status: "failed",
            title: "Failed Lead",
          }),
          subagent({
            id: "completed-node",
            threadId: captainId,
            childThreadId: completedLeadId,
            status: "completed",
            title: "Completed Lead",
          }),
          subagent({
            id: "request-node",
            threadId: captainId,
            childThreadId: requestLeadId,
            status: "waiting",
            title: "Request Lead",
          }),
        ],
      },
      shells: [],
      activeWorkflowsByThread: activeByThread,
    });
    const grouped = groupCaptainThreads(
      overview.rows,
      [{ environmentId: env, id: requestLeadId }],
      env,
    );
    const needsYouKeys = grouped.get("needsYou")?.map((row) => row.key) ?? [];
    // Request card stays first; leads owning paused/asking nested workflows rank in needsYou above failed/working.
    expect(needsYouKeys[0]).toBe(`thread:${requestLeadId}`);
    expect(needsYouKeys).toContain(`thread:${failedLeadId}`);
    expect(needsYouKeys).toContain(`thread:${completedLeadId}`);
    expect(grouped.get("failed") ?? []).toEqual([]);
    expect(grouped.get("working") ?? []).toEqual([]);
  });

  it("places a URL-subject workflow under the deeper referencing worker regardless of sibling order", () => {
    const env = EnvironmentId.make("env-a");
    const captainId = ThreadId.make("captain");
    const leadA = ThreadId.make("lead-a");
    const leadB = ThreadId.make("lead-b");
    const workerW = ThreadId.make("worker-w");
    const activeByThread = indexActiveBackgroundWorkflowsByThread([
      {
        environmentId: env,
        snapshot: {
          workflows: [{ name: "review", version: 1, triggers: [] }],
          questions: [],
          runs: [
            {
              runId: "url-run",
              workflow: "review",
              version: 1,
              title: "Review URL",
              status: "waiting",
              detail: null,
              result: null,
              pauses: 0,
              retired: false,
              resumesAt: null,
              parentRunId: null,
              parentStep: null,
              subject: {
                kind: "url",
                key: "https://example.org",
                address: { url: "https://example.org" },
                title: "",
                url: "https://example.org",
              },
              threadIds: [leadA, workerW],
              startedAt: "2026-06-20T00:01:00.000Z",
              updatedAt: "2026-06-20T00:01:00.000Z",
              endedAt: null,
            },
          ],
        },
      },
    ]);
    const workerShell = {
      id: workerW,
      title: "Worker W",
      status: "idle",
      activityRunStatus: "completed",
      lineage: {
        rootThreadId: captainId,
        parentThreadId: leadB,
        relationshipToParent: "subagent",
      },
      createdAt: at("2026-06-20T00:00:00.000Z"),
      updatedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:00:00.000Z"),
      latestRunCompletedAt: at("2026-06-20T00:05:00.000Z"),
      activityRunStartedAt: null,
      runningSubagentCount: 0,
      forkedFrom: null,
    } as unknown as OrchestrationV2ThreadShell;
    const overview = deriveThreadSubagentsOverview({
      currentThreadId: captainId,
      environmentId: env,
      projection: {
        runs: [run("run-1", "completed")],
        subagents: [
          subagent({
            id: "lead-a-node",
            threadId: captainId,
            childThreadId: leadA,
            status: "completed",
            title: "Lead A",
            updatedAt: at("2026-06-20T00:06:00.000Z"),
          }),
          subagent({
            id: "lead-b-node",
            threadId: captainId,
            childThreadId: leadB,
            status: "completed",
            title: "Lead B",
            updatedAt: at("2026-06-20T00:04:00.000Z"),
          }),
        ],
      },
      shells: [workerShell],
      activeWorkflowsByThread: activeByThread,
    });
    const byParent = groupBackgroundWorkflowsByParent(overview.rows);
    expect(byParent.get(`thread:${leadA}`) ?? []).toEqual([]);
    expect(byParent.get(`thread:${workerW}`)?.map((entry) => entry.node.run.runId)).toEqual([
      "url-run",
    ]);
  });
});
