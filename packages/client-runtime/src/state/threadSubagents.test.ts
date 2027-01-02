import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  captainRowRemoval,
  captainRowThreadKey,
  groupCaptainThreads,
  hasCaptainStoppableWork,
} from "./captain.ts";
import { threadKey } from "./entities.ts";
import {
  createRemoteDescendantSubagentsAtom,
  createThreadActiveAgentCountAtom,
} from "./threadFamilies.ts";
import {
  collectRemoteChildRefs,
  deriveThreadSubagentsOverview,
  hasActiveRemoteDescendantSubagents,
  hasAnyThreadSubagents,
  remoteSubagentKey,
  resolveOverviewSubagentStopTarget,
  resolveSubagentStopTarget,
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

  const remoteShell = (
    id: string,
    parentId: string,
    overrides: Partial<{
      readonly title: string;
      readonly status: "idle" | "running" | "completed" | "failed";
      readonly activityRunStatus: "running" | "completed" | null;
      readonly creationSource: "app" | "provider";
      readonly sideChat: boolean;
      readonly relationshipToParent: "subagent" | "fork";
      readonly archivedAt: string | null;
      readonly updatedAt: string;
    }> = {},
  ) =>
    ({
      id: ThreadId.make(id),
      title: overrides.title ?? id,
      status: overrides.status ?? "running",
      activityRunStatus:
        overrides.activityRunStatus !== undefined
          ? overrides.activityRunStatus
          : (overrides.status ?? "running") === "running"
            ? "running"
            : null,
      activityRunStartedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunStartedAt: at("2026-06-20T00:05:00.000Z"),
      latestRunCompletedAt:
        (overrides.status ?? "running") === "running" ? null : at("2026-06-20T00:06:00.000Z"),
      archivedAt: overrides.archivedAt ?? null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      creationSource: overrides.creationSource ?? "app",
      lineage: {
        rootThreadId: ThreadId.make("remote-lead"),
        parentThreadId: ThreadId.make(parentId),
        relationshipToParent: overrides.relationshipToParent ?? "subagent",
        sideChat: overrides.sideChat ?? false,
      },
      updatedAt: at(overrides.updatedAt ?? "2026-06-20T00:05:10.000Z"),
      createdAt: at("2026-06-20T00:05:00.000Z"),
    }) as unknown as OrchestrationV2ThreadShell;

  const remoteClaim = (
    envId: string,
    threadId: string,
    claimId = "claim-1",
    label = "HX370DB1",
  ) => ({
    claimId,
    environmentId: EnvironmentId.make(envId),
    threadId: ThreadId.make(threadId),
    label,
    title: "Remote Lead",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  });

  it("nests active remote descendants (and settled parents of active grandchildren) under a remote claimed lead", () => {
    const remoteEnv = EnvironmentId.make("hx370db1");
    const remoteLeadId = ThreadId.make("remote-lead");
    const claim = remoteClaim("hx370db1", "remote-lead");
    const remoteKey = remoteSubagentKey({ environmentId: remoteEnv, threadId: remoteLeadId });
    const projection = {
      runs: [run("run-1", "running")],
      subagents: [],
      thread: {
        id: parentId,
        createdAt: at("2026-06-20T00:00:00.000Z"),
        linkedThreads: [claim],
      },
    };
    const remoteDescendantShells = new Map([
      [
        remoteKey,
        [
          remoteShell("remote-mid", "remote-lead", {
            title: "Settled Mid",
            status: "idle",
            activityRunStatus: null,
            updatedAt: "2026-06-20T00:06:00.000Z",
          }),
          remoteShell("remote-grandchild", "remote-mid", {
            title: "Live Grandchild",
            status: "running",
            updatedAt: "2026-06-20T00:06:10.000Z",
          }),
          remoteShell("remote-direct-native", "remote-lead", {
            title: "Native Worker",
            status: "running",
            creationSource: "provider",
            updatedAt: "2026-06-20T00:06:20.000Z",
          }),
          remoteShell("remote-settled-only", "remote-lead", {
            title: "Done Worker",
            status: "completed",
            activityRunStatus: null,
          }),
        ],
      ],
    ]);

    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection,
      shells: [],
      remoteDescendantShells,
    });

    expect(
      overview.rows.map((row) => ({
        key: row.key,
        depth: row.depth,
        childThreadId: row.childThreadId,
        remoteEnv: row.subagent?.remoteChild?.environmentId,
        remoteThread: row.subagent?.remoteChild?.threadId,
        claimId: row.subagent?.remoteChild?.claimId,
        active: row.active,
        subtreeActive: row.subtreeActive,
        childCount: row.childCount,
        stopTarget: row.stopTarget,
      })),
    ).toEqual([
      {
        key: `remote:${remoteKey}`,
        depth: 0,
        childThreadId: null,
        remoteEnv,
        remoteThread: remoteLeadId,
        claimId: "claim-1",
        active: false,
        subtreeActive: true,
        childCount: 2,
        stopTarget: null,
      },
      {
        key: `remote:${remoteEnv}:remote-direct-native`,
        depth: 1,
        childThreadId: null,
        remoteEnv,
        remoteThread: ThreadId.make("remote-direct-native"),
        claimId: undefined,
        active: true,
        subtreeActive: true,
        childCount: 0,
        stopTarget: null,
      },
      {
        key: `remote:${remoteEnv}:remote-mid`,
        depth: 1,
        childThreadId: null,
        remoteEnv,
        remoteThread: ThreadId.make("remote-mid"),
        claimId: undefined,
        active: false,
        subtreeActive: true,
        childCount: 1,
        stopTarget: null,
      },
      {
        key: `remote:${remoteEnv}:remote-grandchild`,
        depth: 2,
        childThreadId: null,
        remoteEnv,
        remoteThread: ThreadId.make("remote-grandchild"),
        claimId: undefined,
        active: true,
        subtreeActive: true,
        childCount: 0,
        stopTarget: {
          kind: "thread",
          environmentId: remoteEnv,
          input: { threadId: ThreadId.make("remote-grandchild") },
        },
      },
    ]);
    expect(overview.liveCount).toBe(2);
    expect(overview.totalCount).toBe(4);

    // Captain grouping keeps active nested remote descendants in Working while refusing removal.
    const groups = groupCaptainThreads(overview.rows, [], EnvironmentId.make("local"));
    expect(groups.get("working")?.map((row) => row.subagent?.remoteChild?.threadId)).toEqual([
      "remote-direct-native",
      "remote-grandchild",
    ]);
    expect(groups.get("done")?.map((row) => row.subagent?.remoteChild?.threadId)).toEqual([
      "remote-lead",
    ]);
    const captainRef = { environmentId: EnvironmentId.make("local"), threadId: parentId };
    expect(captainRowRemoval(overview.rows[0]!, captainRef)).toEqual({
      environmentId: remoteEnv,
      threadId: remoteLeadId,
    });
    expect(captainRowRemoval(overview.rows[3]!, captainRef)).toBeNull();
    expect(captainRowThreadKey(overview.rows[3]!, captainRef.environmentId)).toBe(
      `${remoteEnv}\u0000remote-grandchild`,
    );
  });

  it("degrades cleanly when remote shells are missing and guards cycles, hidden, archived, and side chats", () => {
    const remoteEnv = EnvironmentId.make("hx370db2");
    const remoteLeadId = ThreadId.make("remote-lead");
    const claim = remoteClaim("hx370db2", "remote-lead", "claim-2", "HX370DB2");
    const remoteKey = remoteSubagentKey({ environmentId: remoteEnv, threadId: remoteLeadId });
    const projection = {
      runs: [run("run-1", "running")],
      subagents: [],
      thread: {
        id: parentId,
        createdAt: at("2026-06-20T00:00:00.000Z"),
        linkedThreads: [claim],
      },
    };

    const disconnected = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection,
      shells: [],
    });
    expect(disconnected.rows).toHaveLength(1);
    expect(disconnected.rows[0]?.childCount).toBe(0);
    expect(disconnected.rows[0]?.subtreeActive).toBe(false);

    const guarded = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection,
      shells: [],
      remoteDescendantShells: new Map([
        [
          remoteKey,
          [
            remoteShell("remote-lead", "remote-lead"),
            remoteShell("self-parent", "self-parent"),
            remoteShell("cycle-a", "remote-lead"),
            remoteShell("cycle-b", "cycle-a"),
            remoteShell("cycle-a", "cycle-b"),
            remoteShell("mutual-a", "mutual-b"),
            remoteShell("mutual-b", "mutual-a"),
            remoteShell("hidden-sub", "remote-lead"),
            remoteShell("archived-sub", "remote-lead", { archivedAt: "2026-06-20T00:06:00.000Z" }),
            remoteShell("side-chat", "remote-lead", { sideChat: true }),
            remoteShell("fork-child", "remote-lead", { relationshipToParent: "fork" }),
            remoteShell("archived-parent", "remote-lead", {
              archivedAt: "2026-06-20T00:06:00.000Z",
            }),
            remoteShell("orphan-under-archived", "archived-parent"),
          ],
        ],
      ]),
      isRemoteThreadHidden: (envId, threadId) =>
        envId === remoteEnv && threadId === ThreadId.make("hidden-sub"),
    });
    expect(guarded.rows.map((row) => row.subagent?.remoteChild?.threadId)).toEqual([
      "remote-lead",
      "cycle-a",
      "cycle-b",
    ]);
  });

  it("collectRemoteChildRefs deduplicates claims and tasks and excludes rolled-back tasks", () => {
    const remoteEnv = EnvironmentId.make("hx370db1");
    const claim = remoteClaim("hx370db1", "remote-lead", "claim-1");
    const refs = collectRemoteChildRefs({
      runs: [run("run-1", "rolled_back"), run("run-2", "running")],
      subagents: [
        subagent({
          id: "rolled-back-remote",
          runId: RunId.make("run-1"),
          childThreadId: null,
          remoteChild: {
            environmentId: remoteEnv,
            threadId: ThreadId.make("gone-lead"),
            label: "HX370DB1",
          },
        }),
        subagent({
          id: "live-remote",
          runId: RunId.make("run-2"),
          childThreadId: null,
          remoteChild: { ...claim, claimId: "claim-1" },
        }),
        subagent({
          id: "extra-remote",
          runId: RunId.make("run-2"),
          childThreadId: null,
          remoteChild: {
            environmentId: remoteEnv,
            threadId: ThreadId.make("other-lead"),
            label: "HX370DB1",
          },
        }),
      ],
      thread: {
        id: parentId,
        createdAt: at("2026-06-20T00:00:00.000Z"),
        linkedThreads: [claim],
      },
    });
    expect(refs).toEqual([
      { environmentId: remoteEnv, threadId: ThreadId.make("remote-lead"), claimId: "claim-1" },
      { environmentId: remoteEnv, threadId: ThreadId.make("other-lead") },
    ]);
  });

  it("resolveOverviewSubagentStopTarget includes environmentId only for remote thread targets", () => {
    const remoteEnv = EnvironmentId.make("hx370db1");
    const shell = remoteShell("sub-1", "remote-lead");
    expect(
      resolveOverviewSubagentStopTarget({
        subagent: null,
        childThreadId: ThreadId.make("sub-1"),
        childShell: shell,
        active: true,
      }),
    ).toEqual({
      kind: "thread",
      input: { threadId: ThreadId.make("sub-1") },
    });
    expect(
      resolveOverviewSubagentStopTarget({
        subagent: subagent({
          id: "remote-1",
          childThreadId: null,
          origin: "app_owned",
          driver: ProviderDriverKind.make("remote"),
          remoteChild: {
            environmentId: remoteEnv,
            threadId: ThreadId.make("sub-1"),
            label: "HX370DB1",
          },
        }),
        childThreadId: null,
        childShell: shell,
        active: true,
        remoteEnvironmentId: remoteEnv,
      }),
    ).toEqual({
      kind: "thread",
      environmentId: remoteEnv,
      input: { threadId: ThreadId.make("sub-1") },
    });
  });

  it("createRemoteDescendantSubagentsAtom skips idle threads, disconnected environments, and stale claims", () => {
    const registry = AtomRegistry.make();
    const localEnv = EnvironmentId.make("local");
    const remoteEnv = EnvironmentId.make("hx370db1");
    const remoteLeadId = ThreadId.make("remote-lead");
    const child = remoteShell("remote-sub", "remote-lead");
    const phaseAtom = Atom.make<"connected" | "offline" | undefined>("offline");
    const leadShellAtom = Atom.make<{
      readonly source: Pick<OrchestrationV2ThreadShell, "delegatedFrom">;
    } | null>({
      source: {
        delegatedFrom: {
          environmentId: localEnv,
          threadId: parentId,
          title: "Parent",
          claimId: "claim-1",
        },
      },
    });
    let descendantReads = 0;
    const sourceAtom = Atom.make<{
      runs: ReturnType<typeof run>[];
      subagents: OrchestrationV2Subagent[];
      thread: {
        id: ThreadId;
        createdAt: ReturnType<typeof at>;
        linkedThreads?: ReturnType<typeof remoteClaim>[];
      };
    } | null>({
      runs: [run("run-1", "running")],
      subagents: [],
      thread: {
        id: parentId,
        createdAt: at("2026-06-20T00:00:00.000Z"),
        linkedThreads: [],
      },
    });
    const remoteAtom = createRemoteDescendantSubagentsAtom({
      subagentsSourceAtom: () => sourceAtom,
      connectionPhaseAtom: () => phaseAtom,
      threadShellAtom: () => leadShellAtom,
      descendantSubagentsAtom: () =>
        Atom.make(() => {
          descendantReads += 1;
          return [child];
        }),
    });
    const targetAtom = remoteAtom({ environmentId: localEnv, threadId: parentId });
    const unmount = registry.mount(targetAtom);
    try {
      expect(registry.get(targetAtom).size).toBe(0);
      expect(descendantReads).toBe(0);

      registry.set(sourceAtom, {
        runs: [run("run-1", "running")],
        subagents: [],
        thread: {
          id: parentId,
          createdAt: at("2026-06-20T00:00:00.000Z"),
          linkedThreads: [remoteClaim("hx370db1", "remote-lead")],
        },
      });
      expect(registry.get(targetAtom).size).toBe(0);
      expect(descendantReads).toBe(0);

      // Lead taken back on remote env clears delegatedFrom; must not attach descendants.
      registry.set(leadShellAtom, { source: {} });
      registry.set(phaseAtom, "connected");
      expect(registry.get(targetAtom).size).toBe(0);
      expect(descendantReads).toBe(0);

      // Mismatched claimId must also be rejected.
      registry.set(leadShellAtom, {
        source: {
          delegatedFrom: {
            environmentId: localEnv,
            threadId: parentId,
            title: "Parent",
            claimId: "claim-2",
          },
        },
      });
      expect(registry.get(targetAtom).size).toBe(0);
      expect(descendantReads).toBe(0);

      // Matching owner and claimId attaches descendants.
      registry.set(leadShellAtom, {
        source: {
          delegatedFrom: {
            environmentId: localEnv,
            threadId: parentId,
            title: "Parent",
            claimId: "claim-1",
          },
        },
      });
      const connectedMap = registry.get(targetAtom);
      expect(descendantReads).toBe(1);
      expect(
        connectedMap.get(remoteSubagentKey({ environmentId: remoteEnv, threadId: remoteLeadId })),
      ).toEqual([child]);

      // Clearing ownership invalidates attached descendants immediately.
      registry.set(leadShellAtom, { source: {} });
      expect(registry.get(targetAtom).size).toBe(0);

      registry.set(leadShellAtom, {
        source: {
          delegatedFrom: {
            environmentId: localEnv,
            threadId: parentId,
            title: "Parent",
            claimId: "claim-1",
          },
        },
      });
      registry.set(phaseAtom, "offline");
      expect(registry.get(targetAtom).size).toBe(0);
    } finally {
      unmount();
      registry.dispose();
    }
  });

  it("createThreadActiveAgentCountAtom matches overview liveCount with remote descendants and hidden filter", () => {
    const registry = AtomRegistry.make();
    const localEnv = EnvironmentId.make("local");
    const remoteEnv = EnvironmentId.make("hx370db1");
    const remoteLeadId = ThreadId.make("remote-lead");
    const activeChild = remoteShell("remote-sub", "remote-lead");
    const hiddenChildKey = threadKey({
      environmentId: remoteEnv,
      threadId: ThreadId.make("remote-sub"),
    });
    const remoteTask = subagent({
      id: "remote-task",
      childThreadId: null,
      status: "completed",
      remoteChild: {
        environmentId: remoteEnv,
        threadId: remoteLeadId,
        label: "HX370DB1",
      },
    });
    const projectionAtom = Atom.make<{
      runs: ReturnType<typeof run>[];
      subagents: OrchestrationV2Subagent[];
    }>({
      runs: [run("run-1", "completed")],
      subagents: [remoteTask],
    });
    const remoteShellsAtom = Atom.make(
      new Map([
        [remoteSubagentKey({ environmentId: remoteEnv, threadId: remoteLeadId }), [activeChild]],
      ]),
    );
    const hiddenKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
    const countAtom = createThreadActiveAgentCountAtom({
      subagentsSourceAtom: () => projectionAtom,
      descendantSubagentsAtom: () => Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([]),
      remoteDescendantSubagentsAtom: () => remoteShellsAtom,
      hiddenThreadKeysAtom: hiddenKeysAtom,
      excludedSubagentIdsAtom: () => Atom.make<ReadonlySet<ThreadId> | null>(null),
    });
    const targetAtom = countAtom({ environmentId: localEnv, threadId: parentId });
    const unmount = registry.mount(targetAtom);
    try {
      const projection = registry.get(projectionAtom);
      const remoteDescendantShells = registry.get(remoteShellsAtom);
      expect(registry.get(targetAtom)).toBe(
        deriveThreadSubagentsOverview({
          currentThreadId: parentId,
          projection,
          shells: [],
          remoteDescendantShells,
        }).liveCount,
      );
      expect(registry.get(targetAtom)).toBe(1);

      // Running remote task + active remote descendant => 2
      registry.set(projectionAtom, {
        runs: [run("run-1", "running")],
        subagents: [{ ...remoteTask, status: "running" }],
      });
      expect(registry.get(targetAtom)).toBe(2);

      // Hiding the remote descendant drops it from both count and tab active helper
      registry.set(hiddenKeysAtom, new Set([hiddenChildKey]));
      expect(registry.get(targetAtom)).toBe(1);
      expect(
        hasActiveRemoteDescendantSubagents({
          projection,
          remoteDescendantShells,
          isRemoteThreadHidden: (envId, tid) =>
            registry.get(hiddenKeysAtom).has(threadKey({ environmentId: envId, threadId: tid })),
        }),
      ).toBe(false);
    } finally {
      unmount();
      registry.dispose();
    }
  });

  it("hasActiveRemoteDescendantSubagents ignores archived and hidden remote descendants", () => {
    const remoteEnv = EnvironmentId.make("hx370db1");
    const remoteLeadId = ThreadId.make("remote-lead");
    const key = remoteSubagentKey({ environmentId: remoteEnv, threadId: remoteLeadId });
    const projection = {
      runs: [run("run-1", "completed")],
      subagents: [],
      thread: {
        id: parentId,
        createdAt: at("2026-06-20T00:00:00.000Z"),
        linkedThreads: [remoteClaim("hx370db1", "remote-lead")],
      },
    };
    const activeChild = remoteShell("remote-sub", "remote-lead");
    const archivedChild: OrchestrationV2ThreadShell = {
      ...activeChild,
      archivedAt: at("2026-06-20T00:01:00.000Z"),
    };
    expect(
      hasActiveRemoteDescendantSubagents({
        projection,
        remoteDescendantShells: new Map([[key, [activeChild]]]),
      }),
    ).toBe(true);
    expect(
      hasActiveRemoteDescendantSubagents({
        projection,
        remoteDescendantShells: new Map([[key, [archivedChild]]]),
      }),
    ).toBe(false);
    expect(
      hasActiveRemoteDescendantSubagents({
        projection,
        remoteDescendantShells: new Map([[key, [activeChild]]]),
        isRemoteThreadHidden: (envId, id) => envId === remoteEnv && id === activeChild.id,
      }),
    ).toBe(false);
  });

  it("excludes claim-only remote descendants from Stop all threads on servers without claimOnlyThreadStop", () => {
    const remoteEnv = EnvironmentId.make("hx370db2");
    const remoteLeadId = ThreadId.make("remote-lead");
    const claim = remoteClaim("hx370db2", "remote-lead", "claim-only", "HX370DB2");
    const remoteKey = remoteSubagentKey({ environmentId: remoteEnv, threadId: remoteLeadId });
    const worker = remoteShell("remote-worker", "remote-lead", {
      activityRunStatus: "running",
      title: "Direct worker",
    });
    const idleRuns = [run("run-1", "completed")];
    const claimOnlyProjection = {
      runs: idleRuns,
      subagents: [],
      thread: {
        id: parentId,
        createdAt: at("2026-06-20T00:00:00.000Z"),
        linkedThreads: [claim],
      },
    };
    const overview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: claimOnlyProjection,
      shells: [],
      remoteDescendantShells: new Map([[remoteKey, [worker]]]),
    });

    // The worker stays visible under the idle captain's Threads panel.
    const groups = groupCaptainThreads(overview.rows, [], EnvironmentId.make("local"));
    expect(groups.get("working")?.map((row) => row.subagent?.remoteChild?.threadId)).toEqual([
      "remote-worker",
    ]);
    // Older servers only forward remote stops for recorded tasks.
    expect(
      hasCaptainStoppableWork({
        rows: overview.rows,
        runs: idleRuns,
        supportsClaimOnlyThreadStop: false,
      }),
    ).toBe(false);
    expect(hasCaptainStoppableWork({ rows: overview.rows, runs: idleRuns })).toBe(false);
    // Servers that advertise claimOnlyThreadStop queue and deliver the claim-only stop.
    expect(
      hasCaptainStoppableWork({
        rows: overview.rows,
        runs: idleRuns,
        supportsClaimOnlyThreadStop: true,
      }),
    ).toBe(true);
    // An active captain run still enables Stop all threads regardless of capability.
    expect(
      hasCaptainStoppableWork({
        rows: overview.rows,
        runs: [run("run-2", "running")],
        supportsClaimOnlyThreadStop: false,
      }),
    ).toBe(true);

    // Grandchildren under a claim-only lead remain excluded on older servers too.
    const mid = remoteShell("remote-mid", "remote-lead", {
      status: "completed",
      activityRunStatus: null,
      title: "Mid",
    });
    const grandchild = remoteShell("remote-grandchild", "remote-mid", {
      activityRunStatus: "running",
      title: "Grandchild",
    });
    const nestedOverview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: claimOnlyProjection,
      shells: [],
      remoteDescendantShells: new Map([[remoteKey, [mid, grandchild]]]),
    });
    expect(
      hasCaptainStoppableWork({
        rows: nestedOverview.rows,
        runs: idleRuns,
        supportsClaimOnlyThreadStop: false,
      }),
    ).toBe(false);
    expect(
      hasCaptainStoppableWork({
        rows: nestedOverview.rows,
        runs: idleRuns,
        supportsClaimOnlyThreadStop: true,
      }),
    ).toBe(true);

    // A recorded task for the same claim remains stoppable even on older servers.
    const taskedOverview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: {
        ...claimOnlyProjection,
        subagents: [
          subagent({
            id: "task-1",
            runId: RunId.make("run-1"),
            childThreadId: null,
            status: "completed",
            remoteChild: {
              environmentId: remoteEnv,
              threadId: remoteLeadId,
              label: "HX370DB2",
              title: "Remote lead",
              claimId: "claim-only",
            },
          }),
        ],
      },
      shells: [],
      remoteDescendantShells: new Map([[remoteKey, [worker]]]),
    });
    expect(
      hasCaptainStoppableWork({
        rows: taskedOverview.rows,
        runs: idleRuns,
        supportsClaimOnlyThreadStop: false,
      }),
    ).toBe(true);

    // A finished recorded claim with a runId can fall outside the base server's recent 50 runs,
    // so descendants under it are only guaranteed stoppable on servers with claimOnlyThreadStop.
    const finishedRunIdOverview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: {
        ...claimOnlyProjection,
        subagents: [
          subagent({
            id: "task-old-run",
            runId: RunId.make("run-1"),
            childThreadId: null,
            status: "completed",
            remoteChild: {
              environmentId: remoteEnv,
              threadId: remoteLeadId,
              label: "HX370DB2",
              title: "Remote lead",
              claimId: "claim-only",
              runId: RunId.make("old-remote-run"),
            },
          }),
        ],
      },
      shells: [],
      remoteDescendantShells: new Map([[remoteKey, [worker]]]),
    });
    expect(
      hasCaptainStoppableWork({
        rows: finishedRunIdOverview.rows,
        runs: idleRuns,
        supportsClaimOnlyThreadStop: false,
      }),
    ).toBe(false);
    expect(
      hasCaptainStoppableWork({
        rows: finishedRunIdOverview.rows,
        runs: idleRuns,
        supportsClaimOnlyThreadStop: true,
      }),
    ).toBe(true);

    // A finished recorded claim reopened by a connected web client must keep its raw projected
    // status so older servers still treat descendants under it as unstoppable.
    const reopenedFinishedOverview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: {
        ...claimOnlyProjection,
        subagents: [
          subagent({
            id: "task-old-run",
            runId: RunId.make("run-1"),
            childThreadId: null,
            status: "completed",
            remoteChild: {
              environmentId: remoteEnv,
              threadId: remoteLeadId,
              label: "HX370DB2",
              title: "Remote lead",
              claimId: "claim-only",
              runId: RunId.make("old-remote-run"),
            },
          }),
        ],
      },
      shells: [],
      remoteDescendantShells: new Map([[remoteKey, [worker]]]),
      reopenedRemoteTaskIds: new Set([NodeId.make("task-old-run")]),
    });
    expect(reopenedFinishedOverview.rows[0]?.status).toBe("running");
    expect(reopenedFinishedOverview.rows[0]?.rawSubagent?.status).toBe("completed");
    expect(
      hasCaptainStoppableWork({
        rows: reopenedFinishedOverview.rows,
        runs: idleRuns,
        supportsClaimOnlyThreadStop: false,
      }),
    ).toBe(false);
    expect(
      hasCaptainStoppableWork({
        rows: reopenedFinishedOverview.rows,
        runs: idleRuns,
        supportsClaimOnlyThreadStop: true,
      }),
    ).toBe(true);

    // An active recorded claim with a runId remains stoppable even on older servers.
    const activeRunIdOverview = deriveThreadSubagentsOverview({
      currentThreadId: parentId,
      projection: {
        ...claimOnlyProjection,
        subagents: [
          subagent({
            id: "task-active-run",
            runId: RunId.make("run-1"),
            childThreadId: null,
            status: "running",
            remoteChild: {
              environmentId: remoteEnv,
              threadId: remoteLeadId,
              label: "HX370DB2",
              title: "Remote lead",
              claimId: "claim-only",
              runId: RunId.make("active-remote-run"),
            },
          }),
        ],
      },
      shells: [],
      remoteDescendantShells: new Map([[remoteKey, [worker]]]),
    });
    expect(
      hasCaptainStoppableWork({
        rows: activeRunIdOverview.rows,
        runs: idleRuns,
        supportsClaimOnlyThreadStop: false,
      }),
    ).toBe(true);
  });
});
