import { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
import {
  applyShellStreamEvent,
  getShellArrayReplacementIndex,
  type ShellStreamEvent,
} from "./shellReducer.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  createRemoteSubagentWaitingKeysAtom,
  createReopenedRemoteTasksAtom,
  createThreadActiveAgentCountAtom,
  createThreadFamilyAtoms,
  threadFamilyRead,
} from "./threadFamilies.ts";
import { deriveThreadSubagentsOverview, partitionThreadSubagentRows } from "./threadSubagents.ts";

const row = (id: string, title = id) =>
  ({ id: ThreadId.make(id), title }) as unknown as OrchestrationV2ThreadShell;

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-family"),
  label: "Family environment",
  httpBaseUrl: "https://family.example.test",
  wsBaseUrl: "wss://family.example.test",
});

function mountedStreamHarness() {
  const runtime = Atom.runtime(
    Layer.succeed(
      EnvironmentRegistry.EnvironmentRegistry,
      {} as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"],
    ),
  );
  const removedAt: ReadonlyMap<ThreadId, number> = new Map([[ThreadId.make("removed"), 9]]);
  const stateFor = (snapshot: OrchestrationV2ShellSnapshot, removals = removedAt) =>
    AsyncResult.success<EnvironmentShellState>({
      ...EMPTY_SHELL_STATE,
      status: "live",
      generation: 1,
      snapshot: Option.some(snapshot),
      removedAt: removals,
    });
  let snapshot = {
    schemaVersion: 1,
    snapshotSequence: 9,
    projects: [],
    threads: [row("a"), row("b"), row("c")],
    archivedThreads: [],
    olderSettled: { before: "2026-10-01T00:00:00.000Z", asOfSequence: 4, counts: [] },
  } as OrchestrationV2ShellSnapshot;
  const shellState = Atom.make(stateFor(snapshot));
  const families = createThreadFamilyAtoms(runtime, () => shellState);
  const registry = AtomRegistry.make();
  const atom = families.snapshotAtom(TARGET.environmentId);
  registry.mount(atom);
  const merged = () => registry.get(atom)!;
  const page = Atom.make<ReadonlyArray<OrchestrationV2ThreadFamily>>([
    { snapshotSequence: 5, threads: [row("b", "page copy"), row("old"), row("removed")] },
    { snapshotSequence: 3, threads: [row("stale-search-row")] },
  ]);
  return {
    registry,
    page,
    merged,
    mount: () => families.mountRows(registry, TARGET.environmentId, "older-settled:page", page),
    apply: (event: ShellStreamEvent, removals?: ReadonlyMap<ThreadId, number>) => {
      snapshot = applyShellStreamEvent(snapshot, {
        ...event,
        sequence: snapshot.snapshotSequence + 1,
      });
      registry.set(shellState, stateFor(snapshot, removals));
      return merged();
    },
    // The merge as `main` builds it: shell rows, then unseen rows of current, unremoved reads.
    expected: (removals: ReadonlyMap<ThreadId, number> = removedAt) => {
      const seen = new Set(snapshot.threads.map(({ id }) => id));
      const extras = registry
        .get(page)
        .filter((read) => read.snapshotSequence >= 4)
        .flatMap((read) =>
          read.threads.filter((thread) => {
            if (seen.has(thread.id)) return false;
            if ((removals.get(thread.id) ?? -1) > read.snapshotSequence) return false;
            seen.add(thread.id);
            return true;
          }),
        );
      return [...snapshot.threads, ...extras];
    },
  };
}

const patch = (id: string, title: string): ShellStreamEvent => ({
  kind: "thread.patched",
  sequence: 0,
  location: "active",
  threadId: ThreadId.make(id),
  patch: { title },
});

describe("createThreadFamilyAtoms", () => {
  it("keeps mounted rows equal to a full merge across streaming, structural and removal updates", () => {
    const h = mountedStreamHarness();
    const release = h.mount();
    const check = (removals?: ReadonlyMap<ThreadId, number>) => {
      const merged = h.merged().threads;
      const expected = h.expected(removals);
      expect(merged).toHaveLength(expected.length);
      expected.forEach((thread, index) => expect(merged[index]).toBe(thread));
    };
    check();
    const before = h.merged().threads;
    const streamed = h.apply(patch("b", "shell b")).threads;
    expect(streamed.map(({ title }) => title)).toEqual(["a", "shell b", "c", "old"]);
    // Thread lists rescan only row 1 when the merge keeps the reducer's replacement record.
    expect(getShellArrayReplacementIndex(before, streamed)).toBe(1);
    check();
    h.apply({ kind: "cursor", sequence: 0 });
    check();
    h.apply({
      kind: "thread.updated",
      sequence: 0,
      location: "active",
      thread: row("old", "live"),
    });
    check();
    h.apply(patch("old", "live again"));
    check();
    h.apply({
      kind: "thread.removed",
      sequence: 0,
      location: "active",
      threadId: ThreadId.make("old"),
    });
    check();
    const removals = new Map([
      [ThreadId.make("removed"), 9],
      [ThreadId.make("old"), 12],
    ]);
    h.apply(patch("a", "after removal"), removals);
    check(removals);
    h.registry.set(h.page, [
      { snapshotSequence: 20, threads: [row("old", "reread"), row("fresh")] },
    ]);
    h.apply(patch("c", "after reread"), removals);
    check(removals);
    release();
    h.apply(patch("a", "released"), removals);
    expect(h.merged().threads.map(({ id }) => id)).toEqual(["a", "b", "c"]);
    h.registry.dispose();
  });

  it("merges mounted rows behind shell rows until released", () => {
    const runtime = Atom.runtime(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        {} as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"],
      ),
    );
    const shellState = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
      AsyncResult.success<EnvironmentShellState>({
        ...EMPTY_SHELL_STATE,
        status: "live",
        generation: 1,
        snapshot: Option.some({
          schemaVersion: 1,
          snapshotSequence: 9,
          projects: [],
          threads: [row("kept")],
          archivedThreads: [],
          olderSettled: { before: "2026-10-01T00:00:00.000Z", asOfSequence: 4, counts: [] },
        } as OrchestrationV2ShellSnapshot),
        removedAt: new Map([[ThreadId.make("removed"), 9]]),
      }),
    );
    const families = createThreadFamilyAtoms(runtime, () => shellState);
    const registry = AtomRegistry.make();
    const merged = () => registry.get(families.snapshotAtom(TARGET.environmentId))?.threads;
    registry.mount(families.snapshotAtom(TARGET.environmentId));
    // A settled shelf page read at sequence 5: the shell's copy wins, a later removal drops a row.
    const page = Atom.make<ReadonlyArray<OrchestrationV2ThreadFamily>>([
      { snapshotSequence: 5, threads: [row("kept", "page copy"), row("old"), row("removed")] },
      // Read before the latest authoritative snapshot (sequence 4), whose removals it cleared.
      { snapshotSequence: 3, threads: [row("stale-search-row")] },
    ]);
    const release = families.mountRows(registry, TARGET.environmentId, "older-settled:page", page);
    expect(merged()?.map(({ id, title }) => [id, title])).toEqual([
      ["kept", "kept"],
      ["old", "old"],
    ]);
    release();
    expect(merged()?.map(({ id }) => id)).toEqual(["kept"]);
    registry.dispose();
  });

  it.effect("reads a family per shell generation and retries a failed read", () =>
    Effect.gen(function* () {
      const replies =
        yield* Queue.unbounded<
          Effect.Effect<OrchestrationV2ThreadFamily, OrchestrationV2GetShellSnapshotError>
        >();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: () => Effect.flatten(Queue.take(replies)),
      } as unknown as WsRpcProtocolClient;
      const session = {
        client,
        initialConfig: Effect.succeed({ shellThreadFamilies: true } as never),
        ready: Effect.void,
        probe: Effect.void,
        closed: Effect.never,
      } as unknown as RpcSession.RpcSession;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        _environmentId,
        effect,
      ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        _environmentId,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const runtime = Atom.runtime(
        Layer.succeed(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            run,
            followStream,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        ),
      );
      const parent = row("parent");
      const child = row("idle-child");
      const shellSnapshot = {
        schemaVersion: 1,
        snapshotSequence: 3,
        projects: [],
        threads: [parent],
        archivedThreads: [],
      } as OrchestrationV2ShellSnapshot;
      const shellAt = (generation: number): EnvironmentShellState => ({
        ...EMPTY_SHELL_STATE,
        status: "live",
        snapshot: Option.some(shellSnapshot),
        generation,
      });
      const shellState = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
        AsyncResult.success(shellAt(0)),
      );
      const families = createThreadFamilyAtoms(runtime, () => shellState);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const family = families.familyAtom(TARGET.environmentId, parent.id);
      const mergedIds = () =>
        registry.get(families.snapshotAtom(TARGET.environmentId))?.threads.map(({ id }) => id);
      // Waits for the read to finish either way; the assertions read its outcome.
      const settle = AtomRegistry.getResult(registry, family, { suspendOnWaiting: true }).pipe(
        Effect.ignore,
        Effect.tap(() => Effect.yieldNow),
      );
      registry.mount(families.snapshotAtom(TARGET.environmentId));
      families.mount(registry, TARGET.environmentId, parent.id);

      // A cached shell from before this session's first snapshot reads nothing.
      expect(threadFamilyRead(registry.get(family))).toBe("pending");
      expect(yield* Queue.size(replies)).toBe(0);

      registry.set(shellState, AsyncResult.success(shellAt(1)));
      yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 3, threads: [child] }));
      yield* settle;
      expect(threadFamilyRead(registry.get(family))).toBe("settled");
      expect(mergedIds()).toEqual(["parent", "idle-child"]);

      // A new authoritative snapshot never reuses the old read, even while the next one waits
      // or fails.
      registry.set(shellState, AsyncResult.success(shellAt(2)));
      expect(threadFamilyRead(registry.get(family))).toBe("pending");
      expect(mergedIds()).toEqual(["parent"]);
      yield* Queue.offer(
        replies,
        Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "read failed" })),
      );
      yield* settle;
      expect(threadFamilyRead(registry.get(family))).toBe("failed");
      expect(mergedIds()).toEqual(["parent"]);

      families.refresh(registry, TARGET.environmentId, parent.id);
      expect(threadFamilyRead(registry.get(family))).toBe("pending");
      yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 5, threads: [child] }));
      yield* settle;
      expect(threadFamilyRead(registry.get(family))).toBe("settled");
      expect(mergedIds()).toEqual(["parent", "idle-child"]);
    }),
  );

  it("marks only the newest completed remote task whose connected child is working again", () => {
    const parentRef = {
      environmentId: EnvironmentId.make("local"),
      threadId: ThreadId.make("parent"),
    };
    const remoteChild = {
      environmentId: EnvironmentId.make("remote"),
      threadId: ThreadId.make("child"),
      label: "Remote",
      title: "Worker",
    };
    const makeTask = (id: string, completedAt: DateTime.Utc | null) =>
      ({
        id: NodeId.make(id),
        completedAt,
        remoteChild,
      }) as Pick<OrchestrationV2Subagent, "id" | "completedAt" | "remoteChild">;
    const workingShell = {
      connectionPhase: "connected" as const,
      source: {
        latestRunId: "run-2",
        activeRunId: "run-2",
        status: "running",
        activityRunStatus: "running",
        providerInstanceId: "codex",
        updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:02.000Z"),
      },
    } as unknown as EnvironmentThreadShell;

    const tasksAtom = Atom.make<{
      readonly runs: ReadonlyArray<{ readonly id: string; readonly status: string }>;
      readonly subagents: ReadonlyArray<
        Pick<OrchestrationV2Subagent, "id" | "completedAt" | "remoteChild">
      >;
    } | null>({
      runs: [],
      subagents: [
        makeTask("old-task", DateTime.makeUnsafe("2026-06-20T00:00:00.000Z")),
        makeTask("latest-task", DateTime.makeUnsafe("2026-06-20T00:00:01.000Z")),
      ],
    });
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(workingShell);
    const reopenedAtom = createReopenedRemoteTasksAtom({
      subagentsSourceAtom: () => tasksAtom as never,
      quietThreadShellAtom: () => shellAtom,
    });
    const registry = AtomRegistry.make();

    expect([...registry.get(reopenedAtom(parentRef))]).toEqual([NodeId.make("latest-task")]);

    registry.set(shellAtom, { ...workingShell, connectionPhase: "offline" });
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);

    registry.set(shellAtom, {
      ...workingShell,
      connectionPhase: "connected",
      source: {
        ...workingShell.source,
        status: "idle",
        activityRunStatus: null,
        activeRunId: null,
      },
    });
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);

    registry.set(shellAtom, workingShell);
    registry.set(tasksAtom, { runs: [], subagents: [makeTask("still-running", null)] });
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);

    registry.dispose();
  });

  it("tracks completed or idle remote subagents with pending requests or thread waits separately from running status", () => {
    const parentRef = {
      environmentId: EnvironmentId.make("here"),
      threadId: ThreadId.make("parent"),
    };
    const remoteEnv = EnvironmentId.make("remote");
    const remoteThreadId = ThreadId.make("remote-child");
    const remoteChild = {
      environmentId: remoteEnv,
      threadId: remoteThreadId,
      label: "Remote",
      title: "Remote worker",
    };
    const remoteChildKey = threadKey(remoteChild);
    const makeTask = (id: string, completedAt: DateTime.Utc | null) =>
      ({
        id: NodeId.make(id),
        completedAt,
        remoteChild,
      }) as Pick<OrchestrationV2Subagent, "id" | "completedAt" | "remoteChild">;
    const baseSource = {
      latestRunId: "run-2",
      activeRunId: null,
      status: "completed",
      activityRunStatus: null,
      lineage: { relationshipToParent: "root", parentThreadId: null },
      delegatedFrom: parentRef,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      providerInstanceId: "codex",
      updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:02.000Z"),
    };
    // Match scopedThread in threadShell.ts: idle/completed shells omit connectionPhase.
    const baseShell = {
      pendingSubagentRequest: null,
      source: baseSource,
    } as unknown as EnvironmentThreadShell;

    const tasksAtom = Atom.make<{
      readonly runs: ReadonlyArray<{ readonly id: string; readonly status: string }>;
      readonly subagents: ReadonlyArray<
        Pick<OrchestrationV2Subagent, "id" | "completedAt" | "remoteChild">
      >;
    } | null>({
      runs: [],
      subagents: [makeTask("remote-task", DateTime.makeUnsafe("2026-06-20T00:00:01.000Z"))],
    });
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(baseShell);
    const phaseAtom = Atom.make<EnvironmentConnectionPhase | undefined>("connected");
    const remoteActiveKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
    const reopenedAtom = createReopenedRemoteTasksAtom({
      subagentsSourceAtom: () => tasksAtom as never,
      quietThreadShellAtom: () => shellAtom,
    });
    const waitingKeysAtom = createRemoteSubagentWaitingKeysAtom({
      subagentsSourceAtom: () => tasksAtom as never,
      connectionPhaseAtom: () => phaseAtom,
      quietThreadShellAtom: () => shellAtom,
      remoteActiveKeysAtom,
    });
    const registry = AtomRegistry.make();

    // User-only link/input request after run ends stays in waiting keys even when shell omits connectionPhase.
    registry.set(shellAtom, {
      ...baseShell,
      source: {
        ...baseSource,
        pendingRuntimeRequest: {
          requestId: "req-user-only",
          kind: "user_input",
          userOnly: true,
          createdAt: DateTime.makeUnsafe("2026-06-20T00:00:02.000Z"),
        },
      },
    } as unknown as EnvironmentThreadShell);
    expect([...registry.get(waitingKeysAtom(parentRef))]).toEqual([remoteChildKey]);
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);

    // Awaited background task needing user action after run ends stays in waiting keys.
    registry.set(shellAtom, {
      ...baseShell,
      source: {
        ...baseSource,
        pendingBackgroundTasks: [
          { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
        ],
      },
    } as unknown as EnvironmentThreadShell);
    expect([...registry.get(waitingKeysAtom(parentRef))]).toEqual([remoteChildKey]);
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);

    // Rolled-up request inherited by an idle remote child stays in waiting keys even without connectionPhase.
    registry.set(shellAtom, {
      ...baseShell,
      pendingSubagentRequest: "user_input",
      source: {
        ...baseSource,
        status: "idle",
      },
    } as unknown as EnvironmentThreadShell);
    expect([...registry.get(waitingKeysAtom(parentRef))]).toEqual([remoteChildKey]);
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);

    // Stale non-user-only request after run ends is ignored.
    registry.set(shellAtom, {
      ...baseShell,
      source: {
        ...baseSource,
        pendingRuntimeRequest: {
          requestId: "req-stale",
          kind: "user_input",
          createdAt: DateTime.makeUnsafe("2026-06-20T00:00:02.000Z"),
        },
      },
    } as unknown as EnvironmentThreadShell);
    expect(registry.get(waitingKeysAtom(parentRef)).size).toBe(0);

    // Resumed remote child blocked on t3_thread_wait or blocking delegate_task stays visible without counting as working.
    const blockedWaitShell = {
      ...baseShell,
      connectionPhase: "connected" as const,
      source: {
        ...baseSource,
        activeRunId: "run-3",
        status: "running",
        activityRunStatus: "running",
        blockedOnThreadWait: true,
      },
    } as unknown as EnvironmentThreadShell;
    registry.set(shellAtom, blockedWaitShell);
    expect([...registry.get(waitingKeysAtom(parentRef))]).toEqual([remoteChildKey]);
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);

    // Stale blockedOnThreadWait after the run ends is ignored.
    registry.set(shellAtom, {
      ...baseShell,
      source: {
        ...baseSource,
        blockedOnThreadWait: true,
      },
    } as unknown as EnvironmentThreadShell);
    expect(registry.get(waitingKeysAtom(parentRef)).size).toBe(0);

    // Offline environment drops both requests and thread waits.
    registry.set(phaseAtom, "offline");
    registry.set(shellAtom, {
      ...blockedWaitShell,
      pendingSubagentRequest: "user_input",
      source: {
        ...blockedWaitShell.source,
        pendingBackgroundTasks: [
          { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
        ],
      },
    } as unknown as EnvironmentThreadShell);
    expect(registry.get(waitingKeysAtom(parentRef)).size).toBe(0);

    // Connected remote shell delegating live work stays visible via remoteWorking.
    registry.set(phaseAtom, "connected");
    registry.set(shellAtom, {
      ...baseShell,
      remoteWorking: true,
    } as unknown as EnvironmentThreadShell);
    expect([...registry.get(waitingKeysAtom(parentRef))]).toEqual([remoteChildKey]);
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);

    // Offline environment drops remoteWorking too.
    registry.set(phaseAtom, "offline");
    expect(registry.get(waitingKeysAtom(parentRef)).size).toBe(0);

    // remoteActiveKeysAtom keeps connected remote shells visible even when remoteWorking is false
    // (for example, a failed remote parent or a live remote grandchild blocked on t3_thread_wait).
    registry.set(phaseAtom, "connected");
    registry.set(shellAtom, {
      ...baseShell,
      remoteWorking: false,
    } as unknown as EnvironmentThreadShell);
    registry.set(remoteActiveKeysAtom, new Set([remoteChildKey]));
    expect([...registry.get(waitingKeysAtom(parentRef))]).toEqual([remoteChildKey]);
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);
    registry.set(phaseAtom, "offline");
    expect(registry.get(waitingKeysAtom(parentRef)).size).toBe(0);
    registry.set(remoteActiveKeysAtom, new Set<string>());

    // Running child without a pending request or thread wait belongs only in reopened running tasks.
    registry.set(phaseAtom, "connected");
    registry.set(shellAtom, {
      ...baseShell,
      connectionPhase: "connected" as const,
      source: {
        ...baseSource,
        activeRunId: "run-3",
        status: "running",
        activityRunStatus: "running",
      },
    } as unknown as EnvironmentThreadShell);
    expect(registry.get(waitingKeysAtom(parentRef)).size).toBe(0);
    expect([...registry.get(reopenedAtom(parentRef))]).toEqual([NodeId.make("remote-task")]);

    // Idle captain-claimed linkedThreads without a recorded task are still checked, while
    // tasks belonging to released claims are ignored.
    const claimedTask = {
      ...makeTask("claimed-task", DateTime.makeUnsafe("2026-06-20T00:00:01.000Z")),
      remoteChild: {
        ...remoteChild,
        claimId: "released-claim",
      },
    };
    registry.set(shellAtom, {
      ...baseShell,
      remoteWorking: true,
    } as unknown as EnvironmentThreadShell);
    registry.set(tasksAtom, {
      runs: [],
      subagents: [claimedTask],
      thread: { linkedThreads: [] },
    } as never);
    expect(registry.get(waitingKeysAtom(parentRef)).size).toBe(0);

    registry.set(tasksAtom, {
      runs: [],
      subagents: [],
      thread: {
        linkedThreads: [
          {
            claimId: "held-claim",
            environmentId: remoteEnv,
            threadId: remoteThreadId,
          },
        ],
      },
    } as never);
    expect([...registry.get(waitingKeysAtom(parentRef))]).toEqual([remoteChildKey]);

    // Held remote child (awaited background work or runningSubagentCount) stays in waiting keys
    // without being marked as reopened/working; unawaited commands fold.
    registry.set(shellAtom, {
      ...baseShell,
      source: {
        ...baseSource,
        pendingBackgroundTasks: [{ taskId: "bg-sub", kind: "subagent" }],
      },
    } as unknown as EnvironmentThreadShell);
    expect([...registry.get(waitingKeysAtom(parentRef))]).toEqual([remoteChildKey]);
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);

    registry.set(shellAtom, {
      ...baseShell,
      source: {
        ...baseSource,
        pendingBackgroundTasks: [],
        runningSubagentCount: 1,
      },
    } as unknown as EnvironmentThreadShell);
    expect([...registry.get(waitingKeysAtom(parentRef))]).toEqual([remoteChildKey]);
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);

    registry.set(shellAtom, {
      ...baseShell,
      source: {
        ...baseSource,
        pendingBackgroundTasks: [{ taskId: "dev-server", kind: "command", awaited: false }],
        runningSubagentCount: 0,
      },
    } as unknown as EnvironmentThreadShell);
    expect(registry.get(waitingKeysAtom(parentRef)).size).toBe(0);

    // Held captain claim without a task (or reclaimed after an earlier released task) is reopened
    // when the claimed remote thread itself runs on a connected environment.
    registry.set(shellAtom, {
      ...baseShell,
      connectionPhase: "connected" as const,
      source: {
        ...baseSource,
        activeRunId: "run-4",
        status: "running",
        activityRunStatus: "running",
      },
    } as unknown as EnvironmentThreadShell);
    registry.set(tasksAtom, {
      runs: [],
      subagents: [claimedTask],
      thread: {
        linkedThreads: [
          {
            claimId: "new-claim",
            environmentId: remoteEnv,
            threadId: remoteThreadId,
          },
        ],
      },
    } as never);
    expect([...registry.get(reopenedAtom(parentRef))]).toEqual([
      NodeId.make("linked-thread:new-claim"),
    ]);

    // Disconnecting drops the reopened synthetic linked-thread task.
    registry.set(shellAtom, {
      ...baseShell,
      connectionPhase: "offline" as const,
      source: {
        ...baseSource,
        activeRunId: "run-4",
        status: "running",
        activityRunStatus: "running",
      },
    } as unknown as EnvironmentThreadShell);
    expect(registry.get(reopenedAtom(parentRef)).size).toBe(0);

    registry.dispose();
  });

  it("ignores tasks from rolled-back runs when reopening remote children or captain claims", () => {
    const t0 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");
    const t2 = DateTime.makeUnsafe("2026-06-20T00:00:02.000Z");
    const parentEnv = EnvironmentId.make("here");
    const remoteEnv = EnvironmentId.make("remote");
    const parentRef = { environmentId: parentEnv, threadId: ThreadId.make("parent") };
    const remoteThreadId = ThreadId.make("remote-child");
    const remoteChild = {
      environmentId: remoteEnv,
      threadId: remoteThreadId,
      label: "Remote",
      title: "Remote worker",
    };
    const makeProjectedTask = (input: {
      readonly id: string;
      readonly runId: string;
      readonly status: "completed" | "running";
      readonly completedAt: DateTime.Utc | null;
      readonly updatedAt: DateTime.Utc;
      readonly claimId?: string;
    }) => ({
      id: NodeId.make(input.id),
      threadId: parentRef.threadId,
      runId: input.runId,
      parentNodeId: NodeId.make(`root-${input.runId}`),
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: "codex",
      providerThreadId: null,
      childThreadId: null,
      remoteChild:
        input.claimId === undefined ? remoteChild : { ...remoteChild, claimId: input.claimId },
      nativeTaskRef: null,
      prompt: input.id,
      title: input.id,
      model: "gpt-5",
      status: input.status,
      result: null,
      startedAt: t0,
      completedAt: input.completedAt,
      updatedAt: input.updatedAt,
    });
    const workingShell = {
      connectionPhase: "connected" as const,
      pendingSubagentRequest: null,
      remoteWorking: false,
      source: {
        latestRunId: "run-2",
        activeRunId: "run-2",
        status: "running",
        activityRunStatus: "running",
        lineage: { relationshipToParent: "root", parentThreadId: null },
        delegatedFrom: parentRef,
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: [],
        providerInstanceId: "codex",
        updatedAt: t2,
      },
    } as unknown as EnvironmentThreadShell;

    const projectionAtom = Atom.make<unknown>(null);
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(workingShell);
    const phaseAtom = Atom.make<EnvironmentConnectionPhase | undefined>("connected");
    const reopenedAtom = createReopenedRemoteTasksAtom({
      subagentsSourceAtom: () => projectionAtom as never,
      quietThreadShellAtom: () => shellAtom,
    });
    const waitingKeysAtom = createRemoteSubagentWaitingKeysAtom({
      subagentsSourceAtom: () => projectionAtom as never,
      connectionPhaseAtom: () => phaseAtom,
      quietThreadShellAtom: () => shellAtom,
    });
    const registry = AtomRegistry.make();
    const partition = () => {
      const projection = registry.get(projectionAtom);
      const reopenedRemoteTaskIds = registry.get(reopenedAtom(parentRef));
      const overview = deriveThreadSubagentsOverview({
        currentThreadId: parentRef.threadId,
        projection: projection as never,
        shells: [],
        reopenedRemoteTaskIds,
      });
      return {
        reopened: [...reopenedRemoteTaskIds],
        waiting: [...registry.get(waitingKeysAtom(parentRef))],
        ...partitionThreadSubagentRows(overview.rows, {
          remoteWaitingThreadKeys: registry.get(waitingKeysAtom(parentRef)),
        }),
      };
    };

    // Trigger A (rewound follow-up completed): run-1 task is kept and reopened, not run-2.
    registry.set(projectionAtom, {
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", startedAt: t0 },
        { id: "run-2", ordinal: 2, status: "rolled_back", startedAt: t1 },
      ],
      subagents: [
        makeProjectedTask({
          id: "run-1-task",
          runId: "run-1",
          status: "completed",
          completedAt: t0,
          updatedAt: t0,
        }),
        makeProjectedTask({
          id: "run-2-task",
          runId: "run-2",
          status: "completed",
          completedAt: t1,
          updatedAt: t1,
        }),
      ],
    });
    const completedFollowUp = partition();
    expect(completedFollowUp.reopened).toEqual([NodeId.make("run-1-task")]);
    expect(completedFollowUp.active.map((row) => [row.subagent?.id, row.status])).toEqual([
      [NodeId.make("run-1-task"), "running"],
    ]);
    expect(completedFollowUp.finished).toEqual([]);

    // Trigger A (rewound follow-up still running in projection): run-1 task is still reopened.
    registry.set(projectionAtom, {
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", startedAt: t0 },
        { id: "run-2", ordinal: 2, status: "rolled_back", startedAt: t1 },
      ],
      subagents: [
        makeProjectedTask({
          id: "run-1-task",
          runId: "run-1",
          status: "completed",
          completedAt: t0,
          updatedAt: t0,
        }),
        makeProjectedTask({
          id: "run-2-task",
          runId: "run-2",
          status: "running",
          completedAt: null,
          updatedAt: t1,
        }),
      ],
    });
    const runningFollowUp = partition();
    expect(runningFollowUp.reopened).toEqual([NodeId.make("run-1-task")]);
    expect(runningFollowUp.active.map((row) => [row.subagent?.id, row.status])).toEqual([
      [NodeId.make("run-1-task"), "running"],
    ]);
    expect(runningFollowUp.finished).toEqual([]);

    // Trigger B (captain held claim whose only task was in a rolled-back run): synthetic row is reopened.
    registry.set(projectionAtom, {
      runs: [{ id: "run-1", ordinal: 1, status: "rolled_back", startedAt: t0 }],
      subagents: [
        makeProjectedTask({
          id: "rolled-back-claim-task",
          runId: "run-1",
          status: "completed",
          completedAt: t1,
          updatedAt: t1,
          claimId: "claim-1",
        }),
      ],
      thread: {
        id: parentRef.threadId,
        createdAt: t0,
        linkedThreads: [
          {
            claimId: "claim-1",
            environmentId: remoteEnv,
            threadId: remoteThreadId,
            label: "Remote",
            title: "Remote worker",
            modelSelection: { provider: "codex", instanceId: "codex", model: "gpt-5" },
          },
        ],
      },
    });
    const claimResult = partition();
    expect(claimResult.reopened).toEqual([NodeId.make("linked-thread:claim-1")]);
    expect(claimResult.active.map((row) => [row.subagent?.id, row.status])).toEqual([
      [NodeId.make("linked-thread:claim-1"), "running"],
    ]);
    expect(claimResult.finished).toEqual([]);

    // Rolled-back-only remote task (no held claim) does not enter waiting keys.
    registry.set(shellAtom, {
      ...workingShell,
      remoteWorking: true,
    } as unknown as EnvironmentThreadShell);
    registry.set(projectionAtom, {
      runs: [{ id: "run-1", ordinal: 1, status: "rolled_back", startedAt: t0 }],
      subagents: [
        makeProjectedTask({
          id: "rolled-back-only",
          runId: "run-1",
          status: "completed",
          completedAt: t1,
          updatedAt: t1,
        }),
      ],
    });
    expect(registry.get(waitingKeysAtom(parentRef)).size).toBe(0);

    registry.dispose();
  });

  it("counts reopened remote tasks in createThreadActiveAgentCountAtom alongside running local children", () => {
    const t0 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");
    const t2 = DateTime.makeUnsafe("2026-06-20T00:00:02.000Z");
    const parentRef = {
      environmentId: EnvironmentId.make("local"),
      threadId: ThreadId.make("parent"),
    };
    const localChildId = ThreadId.make("local-child");
    const remoteChild = {
      environmentId: EnvironmentId.make("remote"),
      threadId: ThreadId.make("remote-child"),
      label: "Remote",
      title: "Remote worker",
    };
    const projection = {
      runs: [{ id: "run-1", ordinal: 1, status: "completed", startedAt: t0 }],
      subagents: [
        {
          id: NodeId.make("remote-task"),
          threadId: parentRef.threadId,
          runId: "run-1",
          parentNodeId: NodeId.make("root-run-1"),
          origin: "app_owned",
          createdBy: "agent",
          driver: "codex",
          providerInstanceId: "codex",
          providerThreadId: null,
          childThreadId: null,
          remoteChild,
          nativeTaskRef: null,
          prompt: "remote work",
          title: "Remote work",
          model: "gpt-5",
          status: "completed",
          result: null,
          startedAt: t0,
          completedAt: t1,
          updatedAt: t1,
        },
      ],
    };
    const localChildShell = {
      id: localChildId,
      status: "running",
      activityRunStatus: "running",
      activeRunId: "run-local",
      latestRunId: "run-local",
      lineage: { relationshipToParent: "subagent", parentThreadId: parentRef.threadId },
      createdAt: t0,
      updatedAt: t2,
    } as unknown as OrchestrationV2ThreadShell;
    const workingRemoteShell = {
      connectionPhase: "connected" as const,
      source: {
        latestRunId: "run-remote-2",
        activeRunId: "run-remote-2",
        status: "running",
        activityRunStatus: "running",
        providerInstanceId: "codex",
        updatedAt: t2,
      },
    } as unknown as EnvironmentThreadShell;

    const projectionAtom = Atom.make(projection);
    const descendantsAtom = Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([]);
    const excludedIdsAtom = Atom.make<ReadonlySet<ThreadId> | null>(null);
    const remoteShellAtom = Atom.make<EnvironmentThreadShell | null>(workingRemoteShell);
    const reopenedAtom = createReopenedRemoteTasksAtom({
      subagentsSourceAtom: () => projectionAtom as never,
      quietThreadShellAtom: () => remoteShellAtom,
    });
    const activeCountAtom = createThreadActiveAgentCountAtom({
      subagentsSourceAtom: () => projectionAtom as never,
      descendantSubagentsAtom: () => descendantsAtom,
      excludedSubagentIdsAtom: () => excludedIdsAtom,
      reopenedRemoteTaskIdsAtom: reopenedAtom,
    });
    const registry = AtomRegistry.make();

    expect(registry.get(activeCountAtom(null))).toBe(0);
    expect(registry.get(activeCountAtom(parentRef))).toBe(1);

    registry.set(descendantsAtom, [localChildShell]);
    expect(registry.get(activeCountAtom(parentRef))).toBe(2);

    registry.set(remoteShellAtom, { ...workingRemoteShell, connectionPhase: "offline" });
    expect(registry.get(activeCountAtom(parentRef))).toBe(1);

    registry.set(remoteShellAtom, {
      ...workingRemoteShell,
      source: {
        ...workingRemoteShell.source,
        status: "idle",
        activityRunStatus: null,
        activeRunId: null,
      },
    });
    expect(registry.get(activeCountAtom(parentRef))).toBe(1);

    registry.dispose();
  });
});
