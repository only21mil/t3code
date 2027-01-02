import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import { threadKey } from "./entities.ts";
import {
  deriveThreadSubagentsOverview,
  hasAnyThreadSubagents,
  isFinishedSubagentsExpanded,
  partitionThreadSubagentRows,
  resolveSubagentStopTarget,
  type ThreadSubagentOverviewRow,
} from "./threadSubagents.ts";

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
});

describe("partitionThreadSubagentRows", () => {
  const row = (
    key: string,
    overrides: Partial<ThreadSubagentOverviewRow> = {},
  ): ThreadSubagentOverviewRow =>
    ({
      key,
      depth: 0,
      parentThreadId: ThreadId.make("parent"),
      childThreadId: ThreadId.make(key),
      subagent: null,
      rawSubagent: null,
      childShell: null,
      workflowGroup: null,
      stopTarget: null,
      status: "completed",
      active: false,
      subtreeActive: false,
      childCount: 0,
      startedAt: null,
      completedAt: null,
      updatedAt: null,
      sortTimeMs: 0,
      ...overrides,
    }) as ThreadSubagentOverviewRow;

  it("keeps active subtrees at the top and groups idle/done trees with nested descendants in finished", () => {
    const rows = [
      row("active-root", { status: "running", active: true, subtreeActive: true }),
      row("parent-with-live-child", { status: "completed", active: false, subtreeActive: true }),
      row("live-grandchild", {
        depth: 1,
        parentThreadId: ThreadId.make("parent-with-live-child"),
        status: "running",
        active: true,
        subtreeActive: true,
      }),
      row("done-root", { status: "completed", active: false, subtreeActive: false }),
      row("done-child", {
        depth: 1,
        parentThreadId: ThreadId.make("done-root"),
        status: "completed",
        active: false,
        subtreeActive: false,
      }),
      row("done-grandchild", {
        depth: 2,
        parentThreadId: ThreadId.make("done-child"),
        status: "cancelled",
        active: false,
        subtreeActive: false,
      }),
      row("failed-root", { status: "failed", active: false, subtreeActive: false }),
    ];

    const partition = partitionThreadSubagentRows(rows);
    expect(partition.active.map((entry) => entry.key)).toEqual([
      "active-root",
      "parent-with-live-child",
      "live-grandchild",
    ]);
    expect(partition.finished.map((entry) => entry.key)).toEqual([
      "done-root",
      "done-child",
      "done-grandchild",
      "failed-root",
    ]);
    expect(partition.finishedRootCount).toBe(2);
  });

  it("keeps a tree in active when a descendant matches isRowActive", () => {
    const rows = [
      row("idle-captain-child", { status: "completed", active: false, subtreeActive: false }),
      row("asking-grandchild", {
        depth: 1,
        parentThreadId: ThreadId.make("idle-captain-child"),
        status: "completed",
        active: false,
        subtreeActive: false,
      }),
      row("quiet-child", { status: "completed", active: false, subtreeActive: false }),
    ];

    const partition = partitionThreadSubagentRows(rows, {
      isRowActive: (entry) => entry.key === "asking-grandchild",
    });
    expect(partition.active.map((entry) => entry.key)).toEqual([
      "idle-captain-child",
      "asking-grandchild",
    ]);
    expect(partition.finished.map((entry) => entry.key)).toEqual(["quiet-child"]);
    expect(partition.finishedRootCount).toBe(1);
  });

  it("keeps subagents whose requests outlive their run and their ancestors in active", () => {
    const childShell = (overrides: Record<string, unknown>) =>
      ({
        id: ThreadId.make("child"),
        lineage: { relationshipToParent: "subagent", parentThreadId: ThreadId.make("parent") },
        status: "completed",
        activityRunStatus: null,
        pendingRuntimeRequest: null,
        ...overrides,
      }) as unknown as OrchestrationV2ThreadShell;

    const rows = [
      row("user-only-parent", { status: "completed", active: false, subtreeActive: false }),
      row("user-only-child", {
        depth: 1,
        parentThreadId: ThreadId.make("user-only-parent"),
        status: "completed",
        active: false,
        subtreeActive: false,
        childShell: childShell({
          pendingRuntimeRequest: {
            requestId: "req-1",
            kind: "user_input",
            userOnly: true,
            createdAt: at("2026-06-20T00:00:00.000Z"),
          },
        }),
      }),
      row("needs-action-child", {
        status: "completed",
        active: false,
        subtreeActive: false,
        childShell: childShell({
          id: ThreadId.make("needs-action-child"),
          pendingBackgroundTasks: [
            { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
          ],
        }),
      }),
      row("stale-request-child", {
        status: "completed",
        active: false,
        subtreeActive: false,
        childShell: childShell({
          id: ThreadId.make("stale-request-child"),
          pendingRuntimeRequest: {
            requestId: "req-2",
            kind: "user_input",
            createdAt: at("2026-06-20T00:00:00.000Z"),
          },
        }),
      }),
      row("provider-native-request-child", {
        status: "completed",
        active: false,
        subtreeActive: false,
        childShell: childShell({
          id: ThreadId.make("provider-native-request-child"),
          creationSource: "provider",
          pendingRuntimeRequest: {
            requestId: "req-3",
            kind: "user_input",
            userOnly: true,
            createdAt: at("2026-06-20T00:00:00.000Z"),
          },
        }),
      }),
    ];

    const partition = partitionThreadSubagentRows(rows);
    expect(partition.active.map((entry) => entry.key)).toEqual([
      "user-only-parent",
      "user-only-child",
      "needs-action-child",
    ]);
    expect(partition.finished.map((entry) => entry.key)).toEqual([
      "stale-request-child",
      "provider-native-request-child",
    ]);
    expect(partition.finishedRootCount).toBe(2);
  });

  it("keeps parked idle subagents and their ancestors outside finished", () => {
    const parkedRaw = subagent({
      id: "parked-raw",
      origin: "provider_native",
      status: "idle",
      parked: true,
      completedAt: null,
    });
    const parkedReconciled = subagent({
      id: "parked-reconciled",
      origin: "provider_native",
      status: "idle",
      parked: true,
      completedAt: null,
    });
    const rows = [
      row("swarm-lead", { status: "completed", active: false, subtreeActive: false }),
      row("parked-raw-child", {
        depth: 1,
        parentThreadId: ThreadId.make("swarm-lead"),
        status: "idle",
        active: false,
        subtreeActive: false,
        rawSubagent: parkedRaw,
      }),
      row("parked-reconciled-root", {
        status: "idle",
        active: false,
        subtreeActive: false,
        subagent: parkedReconciled,
      }),
      row("plain-idle-root", { status: "idle", active: false, subtreeActive: false }),
      row("completed-parked-flag-root", {
        status: "completed",
        active: false,
        subtreeActive: false,
        rawSubagent: { ...parkedRaw, status: "completed" },
      }),
    ];

    const partition = partitionThreadSubagentRows(rows);
    expect(partition.active.map((entry) => entry.key)).toEqual([
      "swarm-lead",
      "parked-raw-child",
      "parked-reconciled-root",
    ]);
    expect(partition.finished.map((entry) => entry.key)).toEqual([
      "plain-idle-root",
      "completed-parked-flag-root",
    ]);
    expect(partition.finishedRootCount).toBe(2);
  });

  it("keeps a completed remote delegation visible next to a running sibling when its environment and thread are waiting", () => {
    const remoteEnv = EnvironmentId.make("remote-a");
    const otherEnv = EnvironmentId.make("remote-b");
    const remoteThreadId = ThreadId.make("remote-child");
    const remoteTask = subagent({
      id: "remote-task",
      childThreadId: null,
      remoteChild: {
        environmentId: remoteEnv,
        threadId: remoteThreadId,
        label: "Remote A",
        title: "Remote worker",
      },
      status: "completed",
      completedAt: at("2026-06-20T00:00:01.000Z"),
    });
    const runningSibling = row("running-sibling", {
      status: "running",
      active: true,
      subtreeActive: true,
    });
    const completedRemoteRow = row(`remote:${remoteEnv}:${remoteThreadId}`, {
      childThreadId: null,
      subagent: remoteTask,
      rawSubagent: remoteTask,
      childShell: null,
      status: "completed",
      active: false,
      subtreeActive: false,
    });

    const withMatchingWait = partitionThreadSubagentRows([runningSibling, completedRemoteRow], {
      remoteWaitingThreadKeys: new Set([
        threadKey({ environmentId: remoteEnv, threadId: remoteThreadId }),
      ]),
    });
    expect(withMatchingWait.active.map((entry) => entry.key)).toEqual([
      "running-sibling",
      completedRemoteRow.key,
    ]);
    expect(withMatchingWait.active[1]?.status).toBe("completed");
    expect(withMatchingWait.active[1]?.active).toBe(false);
    expect(withMatchingWait.finished).toEqual([]);
    expect(withMatchingWait.finishedRootCount).toBe(0);

    const withOtherEnvWait = partitionThreadSubagentRows([runningSibling, completedRemoteRow], {
      remoteWaitingThreadKeys: new Set([
        threadKey({ environmentId: otherEnv, threadId: remoteThreadId }),
      ]),
    });
    expect(withOtherEnvWait.active.map((entry) => entry.key)).toEqual(["running-sibling"]);
    expect(withOtherEnvWait.finished.map((entry) => entry.key)).toEqual([completedRemoteRow.key]);
    expect(withOtherEnvWait.finishedRootCount).toBe(1);

    const withoutWait = partitionThreadSubagentRows([runningSibling, completedRemoteRow]);
    expect(withoutWait.active.map((entry) => entry.key)).toEqual(["running-sibling"]);
    expect(withoutWait.finished.map((entry) => entry.key)).toEqual([completedRemoteRow.key]);
    expect(withoutWait.finishedRootCount).toBe(1);
  });

  it("keeps a completed local descendant tree visible when remoteActiveThreadIds marks a row", () => {
    const rows = [
      row("running-sibling", { status: "running", active: true, subtreeActive: true }),
      row("local-parent", { status: "completed", active: false, subtreeActive: false }),
      row("local-grandchild", {
        depth: 1,
        parentThreadId: ThreadId.make("local-parent"),
        status: "completed",
        active: false,
        subtreeActive: false,
      }),
      row("idle-local-child", { status: "completed", active: false, subtreeActive: false }),
    ];

    const withRemoteActivity = partitionThreadSubagentRows(rows, {
      remoteActiveThreadIds: new Set([ThreadId.make("local-grandchild")]),
    });
    expect(withRemoteActivity.active.map((entry) => entry.key)).toEqual([
      "running-sibling",
      "local-parent",
      "local-grandchild",
    ]);
    expect(withRemoteActivity.finished.map((entry) => entry.key)).toEqual(["idle-local-child"]);
    expect(withRemoteActivity.finishedRootCount).toBe(1);
  });

  it("keeps a completed local subagent shell held on awaited background work in active", () => {
    const heldShell = {
      id: ThreadId.make("held-local"),
      lineage: { relationshipToParent: "subagent", parentThreadId: ThreadId.make("parent") },
      status: "completed",
      activityRunStatus: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command", awaited: true }],
    } as unknown as OrchestrationV2ThreadShell;
    const unawaitedShell = {
      id: ThreadId.make("unawaited-local"),
      lineage: { relationshipToParent: "subagent", parentThreadId: ThreadId.make("parent") },
      status: "completed",
      activityRunStatus: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [{ taskId: "dev", kind: "command", awaited: false }],
    } as unknown as OrchestrationV2ThreadShell;

    const partition = partitionThreadSubagentRows([
      row("running-sibling", { status: "running", active: true, subtreeActive: true }),
      row("held-local", { childShell: heldShell }),
      row("unawaited-local", { childShell: unawaitedShell }),
    ]);
    expect(partition.active.map((entry) => entry.key)).toEqual(["running-sibling", "held-local"]);
    expect(partition.finished.map((entry) => entry.key)).toEqual(["unawaited-local"]);
  });

  it("keeps a completed workflow row in active while a member or descendant needs attention or waits", () => {
    const memberId = ThreadId.make("wf-member");
    const workflowRow = row("workflow-w", {
      childThreadId: null,
      childShell: null,
      workflowGroup: {
        workflow: { id: "wf", status: "completed", childThreadId: null },
        phases: [
          {
            index: 0,
            title: "Phase 1",
            state: "done",
            settledCount: 1,
            members: [{ id: "m1", status: "completed", childThreadId: memberId }],
          },
        ],
        unphasedMembers: [],
      } as unknown as ThreadSubagentOverviewRow["workflowGroup"],
    });
    const sibling = row("running-sibling", {
      status: "running",
      active: true,
      subtreeActive: true,
    });
    const idleMemberShell = {
      id: memberId,
      lineage: { relationshipToParent: "subagent", parentThreadId: ThreadId.make("parent") },
      status: "completed",
      activityRunStatus: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
    } as unknown as OrchestrationV2ThreadShell;

    // Quiet workflow folds into finished.
    expect(
      partitionThreadSubagentRows([sibling, workflowRow], {
        shellsById: new Map([[memberId, idleMemberShell]]),
      }).finished.map((entry) => entry.key),
    ).toEqual(["workflow-w"]);

    // Member with a pending user/approval request on its shell keeps the workflow active.
    const askingMemberShell = {
      ...idleMemberShell,
      pendingRuntimeRequest: {
        requestId: "req-1",
        kind: "user_input",
        userOnly: true,
        createdAt: at("2026-06-20T00:00:02.000Z"),
      },
    } as unknown as OrchestrationV2ThreadShell;
    expect(
      partitionThreadSubagentRows([sibling, workflowRow], {
        shellsById: new Map([[memberId, askingMemberShell]]),
      }).finished,
    ).toEqual([]);

    // Member held on awaited background work keeps the workflow active.
    const heldMemberShell = {
      ...idleMemberShell,
      pendingBackgroundTasks: [{ taskId: "sub-1", kind: "subagent" }],
    } as unknown as OrchestrationV2ThreadShell;
    expect(
      partitionThreadSubagentRows([sibling, workflowRow], {
        shellsById: new Map([[memberId, heldMemberShell]]),
      }).finished,
    ).toEqual([]);

    // Member in pendingSubagentRequests or remoteActiveThreadIds keeps the workflow active.
    expect(
      partitionThreadSubagentRows([sibling, workflowRow], {
        pendingSubagentRequests: new Map([[memberId, "approval"]]),
      }).finished,
    ).toEqual([]);
    expect(
      partitionThreadSubagentRows([sibling, workflowRow], {
        remoteActiveThreadIds: new Set([memberId]),
      }).finished,
    ).toEqual([]);

    // Member descendant with a pending request or live remote activity keeps the workflow active.
    const descendantId = ThreadId.make("wf-member-child");
    const descendantRow = row("wf-member-child", {
      depth: 1,
      parentThreadId: memberId,
      childThreadId: descendantId,
    });
    expect(
      partitionThreadSubagentRows([sibling, workflowRow], {
        remoteActiveThreadIds: new Set([descendantId]),
        workflowMemberDescendants: new Map([[memberId, [descendantRow]]]),
      }).finished,
    ).toEqual([]);
  });
});

describe("isFinishedSubagentsExpanded", () => {
  it("folds when active work exists, expands when idle, and preserves explicit user choice", () => {
    expect(isFinishedSubagentsExpanded({ hasActive: true, userChoice: null })).toBe(false);
    expect(isFinishedSubagentsExpanded({ hasActive: false, userChoice: null })).toBe(true);
    expect(isFinishedSubagentsExpanded({ hasActive: true, userChoice: true })).toBe(true);
    expect(isFinishedSubagentsExpanded({ hasActive: false, userChoice: true })).toBe(true);
    expect(isFinishedSubagentsExpanded({ hasActive: true, userChoice: false })).toBe(false);
    expect(isFinishedSubagentsExpanded({ hasActive: false, userChoice: false })).toBe(false);
  });
});
