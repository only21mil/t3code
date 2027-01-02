import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  type OrchestrationV2OlderSettledThreadsPage,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";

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
import type { EnvironmentCatalogState } from "./connections.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
import { applyShellStreamEvent, type ShellStreamEvent } from "./shellReducer.ts";
import {
  createOlderSettledLoadedThreadsAtom,
  createOlderSettledThreadAtoms,
  isListedSettledThread,
  settledShelfFrontier,
  unloadedOlderSettledCount,
  wantedOlderSettledPages,
  type OlderSettled,
  type OlderSettledPages,
} from "./olderSettledThreads.ts";

const DAY = 24 * 60 * 60 * 1000;
const environmentId = EnvironmentId.make("env-a");
const project = ProjectId.make("project-a");
const before = DateTime.formatIso(DateTime.makeUnsafe(50 * DAY));
const older: OlderSettled = {
  before,
  beforeMs: 50 * DAY,
  counts: new Map([[project, 3]]),
};

const row = (
  id: string,
  input: {
    readonly settledDay?: number;
    readonly createdDay?: number;
    readonly subagent?: boolean;
  },
) =>
  ({
    id: ThreadId.make(id),
    projectId: project,
    lineage: {
      parentThreadId: input.subagent === true ? ThreadId.make("parent") : null,
      relationshipToParent: input.subagent === true ? "subagent" : null,
      rootThreadId: ThreadId.make(id),
    },
    settledOverride: input.settledDay === undefined ? null : "settled",
    settledAt: input.settledDay === undefined ? null : DateTime.makeUnsafe(input.settledDay * DAY),
    createdAt: DateTime.makeUnsafe((input.createdDay ?? 1) * DAY),
  }) as unknown as OrchestrationV2ThreadShell;

describe("settled shelf listing", () => {
  const pages = (frontier: OlderSettledPages["frontier"]): OlderSettledPages => ({
    reads: [],
    frontier,
    status: "ready",
  });
  const at = (day: number) => DateTime.formatIso(DateTime.makeUnsafe(day * DAY));

  it("lists rows at or above the highest frontier still loading", () => {
    // No page yet: the cut is the frontier, so only rows newer than it list.
    const one = settledShelfFrontier([{ older, pages: pages({ settledAt: before }) }]);
    expect(isListedSettledThread(row("recent", { settledDay: 60 }), one)).toBe(true);
    expect(isListedSettledThread(row("old", { settledDay: 30 }), one)).toBe(false);
    // A row that became older inside the loaded range lists at its place.
    const loaded = settledShelfFrontier([{ older, pages: pages({ settledAt: at(20) }) }]);
    expect(isListedSettledThread(row("old", { settledDay: 30 }), loaded)).toBe(true);
    expect(isListedSettledThread(row("older", { settledDay: 10 }), loaded)).toBe(false);
    // All loaded, or a shell that keeps every settled thread: everything lists.
    expect(settledShelfFrontier([{ older, pages: pages(null) }])).toBeNull();
    expect(settledShelfFrontier([{ older: null, pages: pages(null) }])).toBeNull();
  });
});

it("counts older threads the client does not hold, once", () => {
  const local = [
    // Kept by the snapshot (snoozed) and loaded by a page: the server counts both.
    { source: row("snoozed-old", { settledDay: 10 }), environmentId },
    { source: row("paged-old", { settledDay: 20 }), environmentId },
    { source: row("recent", { settledDay: 60 }), environmentId },
  ];
  const olderSettled = () => older;
  expect(
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: null }],
      threads: local,
    }),
  ).toBe(1);
  expect(
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: [ProjectId.make("other")] }],
      threads: local,
    }),
  ).toBe(0);
  // Two projects in one environment: each subtracts only its own loaded rows.
  const other = ProjectId.make("project-b");
  const twoProjects = (): OlderSettled => ({
    ...older,
    counts: new Map([
      [project, 10],
      [other, 10],
    ]),
  });
  expect(
    unloadedOlderSettledCount({
      olderSettled: twoProjects,
      scopes: [{ environmentId, projectIds: [project, other] }],
      threads: [
        { source: row("a-old", { settledDay: 10 }), environmentId },
        { source: { ...row("b-old", { settledDay: 10 }), projectId: other }, environmentId },
      ],
    }),
  ).toBe(18);
  // A suppressed row present in loadedThreads subtracts once, while entries in threads win.
  expect(
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: null }],
      threads: [{ source: row("snoozed-old", { settledDay: 10 }), environmentId }],
      loadedThreads: [
        { source: row("snoozed-old", { settledDay: 10 }), environmentId },
        { source: row("moved-source", { settledDay: 20 }), environmentId },
        { source: row("moved-source", { settledDay: 20 }), environmentId },
        { source: row("recent", { settledDay: 60 }), environmentId },
      ],
    }),
  ).toBe(1);
  // If threads holds an unsettled copy of the same id, loadedThreads does not subtract it.
  expect(
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: null }],
      threads: [{ source: row("moved-source", { createdDay: 10 }), environmentId }],
      loadedThreads: [{ source: row("moved-source", { settledDay: 20 }), environmentId }],
    }),
  ).toBe(3);
  // Clamps per project and environment so a lagging count in B cannot erase A's remaining row.
  const otherEnv = EnvironmentId.make("env-b");
  const projectB = other;
  const hiddenB = {
    source: { ...row("hidden-b", { settledDay: 20 }), projectId: projectB },
    environmentId,
  };
  expect(
    unloadedOlderSettledCount({
      olderSettled: () => ({
        before,
        beforeMs: 50 * DAY,
        counts: new Map([
          [project, 1],
          [projectB, 0],
        ]),
      }),
      scopes: [{ environmentId, projectIds: null }],
      threads: [],
      loadedThreads: [hiddenB],
    }),
  ).toBe(1);
  // Same when project B is absent from counts or over-subtracted in an explicit project scope.
  expect(
    unloadedOlderSettledCount({
      olderSettled: () => ({
        before,
        beforeMs: 50 * DAY,
        counts: new Map([[project, 1]]),
      }),
      scopes: [{ environmentId, projectIds: null }],
      threads: [],
      loadedThreads: [hiddenB],
    }),
  ).toBe(1);
  expect(
    unloadedOlderSettledCount({
      olderSettled: () => ({
        before,
        beforeMs: 50 * DAY,
        counts: new Map([
          [project, 2],
          [projectB, 1],
        ]),
      }),
      scopes: [{ environmentId, projectIds: [project, projectB] }],
      threads: [
        { source: { ...row("b-1", { settledDay: 20 }), projectId: projectB }, environmentId },
      ],
      loadedThreads: [
        { source: { ...row("b-2", { settledDay: 19 }), projectId: projectB }, environmentId },
      ],
    }),
  ).toBe(2);
  // Cross-environment isolation and duplicate rows in threads.
  expect(
    unloadedOlderSettledCount({
      olderSettled: (id) =>
        id === environmentId
          ? { before, beforeMs: 50 * DAY, counts: new Map([[project, 1]]) }
          : { before, beforeMs: 50 * DAY, counts: new Map([[projectB, 0]]) },
      scopes: [
        { environmentId, projectIds: null },
        { environmentId: otherEnv, projectIds: null },
      ],
      threads: [],
      loadedThreads: [
        {
          source: { ...row("hidden-env-b", { settledDay: 20 }), projectId: projectB },
          environmentId: otherEnv,
        },
      ],
    }),
  ).toBe(1);
  expect(
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: null }],
      threads: [
        { source: row("dup-a", { settledDay: 10 }), environmentId },
        { source: row("dup-a", { settledDay: 10 }), environmentId },
        {
          source: { ...row("moved-unsettled", { createdDay: 10 }), projectId: projectB },
          environmentId,
        },
      ],
      loadedThreads: [{ source: row("moved-unsettled", { settledDay: 20 }), environmentId }],
    }),
  ).toBe(2);
});

const departed = (
  targetEnv: EnvironmentId,
  targetId: string,
): OrchestrationV2ThreadShell["handoff"] => ({
  state: "departed",
  handoffId: "handoff-1",
  environmentId: targetEnv,
  label: "Machine B",
  threadId: ThreadId.make(targetId),
});

it("tracks suppressed moved copies across streaming updates, removals, and rule changes", () => {
  const registry = AtomRegistry.make();
  try {
    const envB = EnvironmentId.make("env-b");
    const olderAtom = Atom.make<OlderSettled | null>(older);
    const movedSource = {
      ...row("moved-source", { settledDay: 20 }),
      handoff: departed(envB, "moved-dest"),
    };
    const hiddenIdle = row("hidden-idle", { createdDay: 10 });
    const snapshotAtom = Atom.make<OrchestrationV2ShellSnapshot | null>(
      liveSnapshot([row("active", { createdDay: 60 }), movedSource, hiddenIdle]),
    );
    const snapshotBAtom = Atom.make<OrchestrationV2ShellSnapshot | null>(
      liveSnapshot([
        {
          ...row("moved-dest", { createdDay: 60 }),
          archivedAt: null,
          movedFrom: { environmentId, threadId: ThreadId.make("stale-source") },
        },
        row("stale-source-ignored", { createdDay: 60 }),
      ]),
    );
    const staleSource = row("stale-source", { settledDay: 15 });
    const loadedAtomFor = createOlderSettledLoadedThreadsAtom({
      snapshotAtom: (id) =>
        id === environmentId ? snapshotAtom : id === envB ? snapshotBAtom : Atom.make(null),
      olderSettledAtom: (id) => (id === environmentId ? olderAtom : Atom.make(null)),
    });
    const scopes = [
      { environmentId, projectIds: [project] },
      { environmentId: envB, projectIds: null },
      { environmentId, projectIds: null },
    ];
    const loadedAtom = loadedAtomFor(scopes);
    registry.mount(loadedAtom);

    const first = registry.get(loadedAtom);
    expect(first).toHaveLength(1);
    expect(first[0]?.source.id).toBe("moved-source");

    // A streaming patch on an unrelated active thread keeps the same reference.
    const nextSnapshot = applyShellStreamEvent(
      registry.get(snapshotAtom)!,
      patched("active", 4, { itemCount: 2 }),
    );
    registry.set(snapshotAtom, nextSnapshot);
    expect(registry.get(loadedAtom)).toBe(first);

    // Changing only counts (same cut and delegators) also keeps the same reference.
    registry.set(olderAtom, { ...older, counts: new Map([[project, 4]]) });
    expect(registry.get(loadedAtom)).toBe(first);

    // A non-moved tag-hidden idle thread auto-settling before the cut must not be subtracted
    // while the server count is still stale (keeps the previous reference).
    const afterHiddenSettle = applyShellStreamEvent(
      nextSnapshot,
      patched("hidden-idle", 5, {
        settledOverride: "settled",
        settledAt: DateTime.makeUnsafe(15 * DAY),
      }),
    );
    registry.set(snapshotAtom, afterHiddenSettle);
    expect(registry.get(loadedAtom)).toBe(first);

    // Unsettling the moved source drops it from loadedThreads.
    registry.set(
      snapshotAtom,
      applyShellStreamEvent(
        afterHiddenSettle,
        patched("moved-source", 6, {
          settledOverride: null,
          settledAt: null,
        }),
      ),
    );
    expect(registry.get(loadedAtom)).toHaveLength(0);

    // Re-adding a moved source and changing the cut below its settle time drops it too.
    registry.set(snapshotAtom, liveSnapshot([movedSource], 7));
    expect(registry.get(loadedAtom)).toHaveLength(1);
    registry.set(olderAtom, { ...older, beforeMs: 10 * DAY });
    expect(registry.get(loadedAtom)).toHaveLength(0);

    // A stale source lacking `handoff` is included while an unarchived continuation names it.
    registry.set(olderAtom, older);
    registry.set(snapshotAtom, liveSnapshot([staleSource], 8));
    expect(registry.get(loadedAtom).map((t) => t.source.id)).toEqual(["stale-source"]);

    // Archiving that continuation stops treating the stale source as a suppressed moved copy.
    registry.set(
      snapshotBAtom,
      liveSnapshot([
        {
          ...row("moved-dest", { createdDay: 60 }),
          archivedAt: DateTime.makeUnsafe(61 * DAY),
          movedFrom: { environmentId, threadId: ThreadId.make("stale-source") },
        },
      ]),
    );
    expect(registry.get(loadedAtom)).toHaveLength(0);
  } finally {
    registry.dispose();
  }
});

it("keeps unloaded count when a non-moved tag-hidden idle thread auto-settles before a count refresh", () => {
  const registry = AtomRegistry.make();
  try {
    const staleOlder: OlderSettled = {
      before,
      beforeMs: 50 * DAY,
      counts: new Map([[project, 1]]),
    };
    const visibleNewest = Array.from({ length: 10 }, (_, index) =>
      row(`visible-${index}`, { settledDay: 60 + index }),
    );
    const hiddenNewest = Array.from({ length: 15 }, (_, index) =>
      row(`hidden-${index}`, { settledDay: 60 + index }),
    );
    const hiddenIdle = row("hidden-idle", { createdDay: 10 });
    const olderAtom = Atom.make<OlderSettled | null>(staleOlder);
    const snapshotAtom = Atom.make<OrchestrationV2ShellSnapshot | null>(
      liveSnapshot([...visibleNewest, ...hiddenNewest, hiddenIdle]),
    );
    const loadedAtomFor = createOlderSettledLoadedThreadsAtom({
      snapshotAtom: (id) => (id === environmentId ? snapshotAtom : Atom.make(null)),
      olderSettledAtom: (id) => (id === environmentId ? olderAtom : Atom.make(null)),
    });
    const scopes = [{ environmentId, projectIds: [project] }];
    const loadedAtom = loadedAtomFor(scopes);
    registry.mount(loadedAtom);

    // Auto-settle the tag-hidden idle thread before the cutoff while staleOlder still reports 1.
    registry.set(
      snapshotAtom,
      applyShellStreamEvent(
        registry.get(snapshotAtom)!,
        patched("hidden-idle", 4, {
          settledOverride: "settled",
          settledAt: DateTime.makeUnsafe(20 * DAY),
        }),
      ),
    );
    const loadedThreads = registry.get(loadedAtom);
    expect(loadedThreads).toHaveLength(0);
    expect(
      unloadedOlderSettledCount({
        olderSettled: () => staleOlder,
        scopes,
        threads: visibleNewest.map((source) => ({ environmentId, source })),
        loadedThreads,
      }),
    ).toBe(1);
  } finally {
    registry.dispose();
  }
});

it("defers subtracting a newly qualifying moved source until counts include its settlement", () => {
  const registry = AtomRegistry.make();
  try {
    const envB = EnvironmentId.make("env-b");
    const initialOlder: OlderSettled = {
      before,
      beforeMs: 50 * DAY,
      counts: new Map([[project, 1]]),
      asOfSequence: 10,
    };
    const visibleNewest = Array.from({ length: 10 }, (_, index) =>
      row(`visible-${index}`, { settledDay: 60 + index }),
    );
    const hiddenNewest = Array.from({ length: 15 }, (_, index) =>
      row(`hidden-${index}`, { settledDay: 60 + index }),
    );
    const departedSource = {
      ...row("departed-source", { createdDay: 10 }),
      handoff: departed(envB, "continuation-b"),
    };
    const olderAtom = Atom.make<OlderSettled | null>(initialOlder);
    const snapshotAtom = Atom.make<OrchestrationV2ShellSnapshot | null>(
      liveSnapshot([...visibleNewest, ...hiddenNewest, departedSource], 10),
    );
    const snapshotBAtom = Atom.make<OrchestrationV2ShellSnapshot | null>(
      liveSnapshot([
        {
          ...row("continuation-b", { createdDay: 60 }),
          archivedAt: null,
          movedFrom: { environmentId, threadId: ThreadId.make("departed-source") },
        },
      ]),
    );
    const loadedAtomFor = createOlderSettledLoadedThreadsAtom({
      snapshotAtom: (id) =>
        id === environmentId ? snapshotAtom : id === envB ? snapshotBAtom : Atom.make(null),
      olderSettledAtom: (id) => (id === environmentId ? olderAtom : Atom.make(null)),
    });
    const scopes = [
      { environmentId, projectIds: [project] },
      { environmentId: envB, projectIds: null },
    ];
    const loadedAtom = loadedAtomFor(scopes);
    registry.mount(loadedAtom);

    const unloaded = () =>
      unloadedOlderSettledCount({
        olderSettled: (id) => (id === environmentId ? registry.get(olderAtom) : null),
        scopes,
        threads: visibleNewest.map((source) => ({ environmentId, source })),
        loadedThreads: registry.get(loadedAtom),
      });

    expect(registry.get(loadedAtom)).toHaveLength(0);
    expect(unloaded()).toBe(1);

    // Backdated inactivity settlement arrives at sequence 12 while older counts reflect sequence 10.
    const settledSnapshot = applyShellStreamEvent(
      registry.get(snapshotAtom)!,
      patched("departed-source", 12, {
        settledOverride: "settled",
        settledAt: DateTime.makeUnsafe(20 * DAY),
      }),
    );
    registry.set(snapshotAtom, settledSnapshot);
    expect(registry.get(loadedAtom)).toHaveLength(0);
    expect(unloaded()).toBe(1);

    // A streaming patch on an unrelated row or a stale refresh before sequence 12 keeps it deferred.
    registry.set(
      snapshotAtom,
      applyShellStreamEvent(settledSnapshot, patched("visible-0", 13, { itemCount: 2 })),
    );
    registry.set(olderAtom, {
      ...initialOlder,
      counts: new Map([[project, 1]]),
      asOfSequence: 11,
    });
    expect(registry.get(loadedAtom)).toHaveLength(0);
    expect(unloaded()).toBe(1);

    // Once counts reflect sequence >= 12, the moved source subtracts against the updated count.
    registry.set(olderAtom, {
      ...initialOlder,
      counts: new Map([[project, 2]]),
      asOfSequence: 12,
    });
    expect(registry.get(loadedAtom).map((t) => t.source.id)).toEqual(["departed-source"]);
    expect(unloaded()).toBe(1);

    // Without asOfSequence, deferral holds until a new counts map arrives.
    const noSeqOlder: OlderSettled = {
      before,
      beforeMs: 50 * DAY,
      counts: new Map([[project, 1]]),
    };
    const noSeqOlderAtom = Atom.make<OlderSettled | null>(noSeqOlder);
    const noSeqSource = {
      ...row("no-seq-source", { createdDay: 10 }),
      handoff: departed(envB, "continuation-c"),
    };
    const noSeqSnapshotAtom = Atom.make<OrchestrationV2ShellSnapshot | null>(
      liveSnapshot([noSeqSource], 1),
    );
    const noSeqLoadedAtom = createOlderSettledLoadedThreadsAtom({
      snapshotAtom: (id) => (id === environmentId ? noSeqSnapshotAtom : Atom.make(null)),
      olderSettledAtom: (id) => (id === environmentId ? noSeqOlderAtom : Atom.make(null)),
    })([{ environmentId, projectIds: [project] }]);
    registry.mount(noSeqLoadedAtom);
    registry.set(
      noSeqSnapshotAtom,
      applyShellStreamEvent(
        registry.get(noSeqSnapshotAtom)!,
        patched("no-seq-source", 2, {
          settledOverride: "settled",
          settledAt: DateTime.makeUnsafe(20 * DAY),
        }),
      ),
    );
    expect(registry.get(noSeqLoadedAtom)).toHaveLength(0);
    registry.set(noSeqOlderAtom, { ...noSeqOlder, counts: new Map([[project, 2]]) });
    expect(registry.get(noSeqLoadedAtom).map((t) => t.source.id)).toEqual(["no-seq-source"]);
  } finally {
    registry.dispose();
  }
});

describe("wantedOlderSettledPages", () => {
  const otherEnvironment = EnvironmentId.make("env-b");
  const full = (settledAt: string): OlderSettledPages => ({
    reads: [],
    frontier: { settledAt, threadId: ThreadId.make("t") },
    status: "ready",
  });
  const wanted = (input: {
    readonly requested?: ReadonlyMap<EnvironmentId, number>;
    readonly environments: ReadonlyMap<EnvironmentId, { readonly pages: OlderSettledPages }>;
    readonly listed: number;
    readonly visible: number;
  }) =>
    wantedOlderSettledPages({
      requested: input.requested ?? new Map(),
      environments: new Map(
        [...input.environments].map(([id, { pages }]) => [id, { older, pages }] as const),
      ),
      listedCount: input.listed,
      visibleCount: input.visible,
    });

  it("reads the next page of the environment holding the shelf back", () => {
    const environments = new Map([
      [environmentId, { pages: full("2026-01-10T00:00:00.000Z") }],
      [otherEnvironment, { pages: full("2026-01-20T00:00:00.000Z") }],
    ]);
    expect(wanted({ environments, listed: 9, visible: 10 })).toEqual(
      new Map([[otherEnvironment, 1]]),
    );
    // A deleted row drops the listed count again.
    expect(
      wanted({ requested: new Map([[environmentId, 1]]), environments, listed: 34, visible: 35 }),
    ).toEqual(
      new Map([
        [environmentId, 1],
        [otherEnvironment, 1],
      ]),
    );
  });

  it("waits for pending pages and stops at a short page or a closed shelf", () => {
    const one = (pages: OlderSettledPages) => new Map([[environmentId, { pages }]]);
    const pending = { ...full(before), status: "pending" as const };
    const requested = new Map([[environmentId, 1]]);
    expect(wanted({ requested, environments: one(pending), listed: 0, visible: 10 })).toBe(
      requested,
    );
    const done = { ...full(before), frontier: null };
    expect(wanted({ requested, environments: one(done), listed: 3, visible: 10 })).toBe(requested);
    expect(wanted({ requested, environments: one(full(before)), listed: 10, visible: 10 })).toBe(
      requested,
    );
    expect(wanted({ requested, environments: one(full(before)), listed: 0, visible: 0 })).toBe(
      requested,
    );
  });
});

const TARGET = new PrimaryConnectionTarget({
  environmentId,
  label: "Older settled environment",
  httpBaseUrl: "https://older.example.test",
  wsBaseUrl: "wss://older.example.test",
});

// The atoms over a fake connected environment whose `getOlderSettledThreads` and `searchThreads`
// take their replies, in order, from `replies`.
const makeAtoms = Effect.fn(function* () {
  const replies =
    yield* Queue.unbounded<
      Effect.Effect<
        OrchestrationV2OlderSettledThreadsPage | OrchestrationV2SearchThreadsResult,
        OrchestrationV2GetShellSnapshotError
      >
    >();
  const requests: unknown[] = [];
  // Each request, with a signal for when its read is stopped.
  const requestLog = yield* Queue.unbounded<{
    readonly input: unknown;
    readonly stopped: Deferred.Deferred<void>;
  }>();
  const reply = (input: unknown) =>
    Effect.gen(function* () {
      requests.push(input);
      const stopped = yield* Deferred.make<void>();
      yield* Queue.offer(requestLog, { input, stopped });
      return yield* Effect.flatten(Queue.take(replies)).pipe(
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      );
    });
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: reply,
    [ORCHESTRATION_V2_WS_METHODS.searchThreads]: reply,
  } as unknown as WsRpcProtocolClient;
  const session = {
    client,
    initialConfig: Effect.succeed({} as never),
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
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const hiddenTags = Atom.make<ReadonlyArray<string> | null>(null);
  const catalog = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([[environmentId, { target: TARGET, profile: Option.none(), enabled: true }]]),
  });
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
      // The test's clock, so the count re-read's wait moves with `TestClock.adjust`.
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    ),
  );
  const shellState = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
    AsyncResult.success(EMPTY_SHELL_STATE),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  return {
    replies,
    requests,
    requestLog,
    atoms: createOlderSettledThreadAtoms(runtime, () => shellState, {
      catalogValueAtom: catalog,
      hiddenThreadTagsAtom: () => hiddenTags,
    }),
    hiddenTags,
    registry,
    setShell: (state: Partial<EnvironmentShellState>) =>
      registry.set(shellState, AsyncResult.success({ ...EMPTY_SHELL_STATE, ...state })),
    // The first value that passes, from a subscription.
    until: <A>(atom: Atom.Atom<A>, done: (value: A) => boolean) =>
      AtomRegistry.toStream(registry, atom).pipe(
        Stream.filter(done),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ),
  };
});

const shellSnapshot = (input: {
  readonly sequence: number;
  readonly asOfSequence: number;
  readonly count: number;
}) =>
  Option.some({
    schemaVersion: 1,
    snapshotSequence: input.sequence,
    projects: [],
    threads: [row("recent", { settledDay: 60 })],
    archivedThreads: [],
    olderSettled: {
      before,
      asOfSequence: input.asOfSequence,
      counts: [{ projectId: project, count: input.count }],
    },
  } as unknown as OrchestrationV2ShellSnapshot);

// A live shell over `threads`, cut at day 50 with the snapshot's count of 30.
const liveSnapshot = (threads: ReadonlyArray<OrchestrationV2ThreadShell>, sequence = 3) =>
  ({
    schemaVersion: 1,
    snapshotSequence: sequence,
    projects: [],
    threads,
    archivedThreads: [],
    olderSettled: { before, asOfSequence: 3, counts: [{ projectId: project, count: 30 }] },
  }) as unknown as OrchestrationV2ShellSnapshot;

const patched = (
  threadId: string,
  sequence: number,
  patch: Record<string, unknown>,
): ShellStreamEvent =>
  ({
    kind: "thread.patched",
    sequence,
    location: "active",
    threadId: ThreadId.make(threadId),
    patch,
  }) as unknown as ShellStreamEvent;

describe("createOlderSettledThreadAtoms", () => {
  it.effect("counts and pages only the delegated tasks that thread lists show", () =>
    Effect.gen(function* () {
      const { replies, requests, atoms, registry, setShell, until, hiddenTags } =
        yield* makeAtoms();
      const elsewhere = EnvironmentId.make("env-elsewhere");
      const orphan = {
        ...row("orphan", { settledDay: 20 }),
        delegatedFrom: { environmentId: elsewhere, threadId: ThreadId.make("parent"), title: "P" },
      };
      const snapshot = {
        ...liveSnapshot([]),
        olderSettled: {
          before,
          asOfSequence: 3,
          counts: [{ projectId: project, count: 1 }],
          delegatedCounts: [
            { environmentId, projectId: project, count: 5 },
            { environmentId: elsewhere, projectId: project, count: 2 },
          ],
        },
      };
      setShell({ generation: 1, snapshot: Option.some(snapshot) });
      const scope = { environmentId, projectIds: null };
      const unloaded = (value: OlderSettled | null) =>
        unloadedOlderSettledCount({
          olderSettled: () => value,
          scopes: [scope],
          threads: [{ environmentId, source: orphan }],
        });
      const listed = atoms.olderSettledAtom(environmentId);
      registry.mount(listed);
      expect(unloaded(registry.get(listed))).toBe(2);
      // Removing the project deletes the hidden tasks too.
      expect(unloaded(registry.get(atoms.withAllDelegatedAtom(environmentId)))).toBe(7);

      const pages = atoms.pagesAtom(scope, 1);
      yield* Queue.offer(
        replies,
        Effect.succeed({ snapshotSequence: 3, threads: [orphan], counts: [] }),
      );
      registry.mount(pages);
      yield* until(pages, (value) => value.reads.length === 1);

      // While tags are hidden, lists hide every task whose parent they lack.
      yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 3, threads: [], counts: [] }));
      registry.set(hiddenTags, ["private"]);
      expect(unloaded(registry.get(listed))).toBe(1);
      yield* until(pages, (value) => value.reads[0]?.threads.length === 0);
      const page = {
        before: { settledAt: before },
        limit: 25,
        compactShell: true,
        compactIds: true,
      };
      expect(requests).toEqual([{ ...page, delegatedFromEnvironmentIds: [elsewhere] }, page]);
    }),
  );

  it.effect("reads pages in order until a short one, and retries a failed page", () =>
    Effect.gen(function* () {
      const { replies, requests, atoms, registry, setShell, until } = yield* makeAtoms();
      const scope = { environmentId, projectIds: null };
      const snapshot = shellSnapshot({ sequence: 3, asOfSequence: 3, count: 30 });

      // A cached shell holds no other environment back: nothing can load yet.
      setShell({ snapshot });
      expect(registry.get(atoms.pagesAtom(scope, 1))).toEqual({
        reads: [],
        frontier: null,
        status: "ready",
      });

      setShell({ snapshot, generation: 1 });
      expect(registry.get(atoms.pagesAtom(scope, 0)).frontier).toEqual({ settledAt: before });
      const full = Array.from({ length: 25 }, (_, index) =>
        row(`full-${String(index).padStart(2, "0")}`, { settledDay: 40 - index }),
      );
      yield* Queue.offer(
        replies,
        Effect.succeed({ snapshotSequence: 3, threads: full, counts: [] }),
      );
      yield* Queue.offer(
        replies,
        Effect.succeed({
          snapshotSequence: 3,
          threads: [row("short", { settledDay: 10 })],
          counts: [],
        }),
      );
      const twoPages = atoms.pagesAtom(scope, 2);
      registry.mount(twoPages);
      const done = yield* until(twoPages, (pages) => pages.reads.length === 2);
      expect(done.frontier).toBeNull();
      expect(done.status).toBe("ready");
      // The second page continues from the first page's last row.
      expect(requests).toEqual([
        { before: { settledAt: before }, limit: 25, compactShell: true, compactIds: true },
        {
          before: { settledAt: DateTime.formatIso(full[24]!.settledAt!), threadId: full[24]!.id },
          limit: 25,
          compactShell: true,
          compactIds: true,
        },
      ]);

      // A new snapshot reads again; a failed page shows until a retry reads it.
      const onePage = atoms.pagesAtom(scope, 1);
      registry.mount(onePage);
      setShell({ snapshot, generation: 2 });
      expect(registry.get(onePage).status).toBe("pending");
      yield* Queue.offer(
        replies,
        Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "read failed" })),
      );
      expect((yield* until(onePage, (pages) => pages.status === "failed")).frontier).toEqual({
        settledAt: before,
      });
      atoms.retryPages(registry, scope, 1);
      expect(registry.get(onePage).status).toBe("pending");
      yield* Queue.offer(
        replies,
        Effect.succeed({ snapshotSequence: 3, threads: full.slice(0, 3), counts: [] }),
      );
      const retried = yield* until(onePage, (pages) => pages.status === "ready");
      expect(retried.reads).toHaveLength(1);
      expect(retried.frontier).toBeNull();
    }),
  );

  it.effect("searches read once per generation, and nothing before the first snapshot", () =>
    Effect.gen(function* () {
      const { replies, requests, atoms, registry, setShell, until } = yield* makeAtoms();
      const snapshot = shellSnapshot({ sequence: 3, asOfSequence: 3, count: 30 });
      const input = { query: "old", olderSettledBefore: before, titlesOnly: true };
      const search = atoms.searchAtom(environmentId, input);

      // That snapshot would drop the rows: loading while it is on its way, idle while offline.
      setShell({ snapshot, status: "synchronizing" });
      registry.mount(search);
      expect(registry.get(search).waiting).toBe(true);
      setShell({ snapshot, status: "cached" });
      expect(registry.get(search).waiting).toBe(false);

      const found = { matches: [], snapshotSequence: 3, threads: [row("old", { settledDay: 9 })] };
      setShell({ snapshot, status: "live", generation: 1 });
      yield* Queue.offer(replies, Effect.succeed(found));
      yield* until(search, AsyncResult.isSuccess);
      // A new snapshot reads the rows again.
      setShell({ snapshot, status: "live", generation: 2 });
      yield* Queue.offer(replies, Effect.succeed({ ...found, snapshotSequence: 8 }));
      yield* until(
        search,
        (result) => AsyncResult.getOrElse(result, () => null)?.snapshotSequence === 8,
      );
      expect(requests).toEqual([input, input]);
    }),
  );

  it.effect("re-reads counts when a single-row patch moves a thread into the older set", () =>
    Effect.gen(function* () {
      const { atoms, registry, setShell, requests } = yield* makeAtoms();
      let snapshot = liveSnapshot([
        row("running", { createdDay: 60 }),
        row("pre-cut", { createdDay: 10 }),
      ]);
      const patch = (threadId: string, sequence: number, fields: Record<string, unknown>) => {
        snapshot = applyShellStreamEvent(snapshot, patched(threadId, sequence, fields));
        setShell({ snapshot: Option.some(snapshot), generation: 1 });
      };
      setShell({ snapshot: Option.some(snapshot), generation: 1 });
      const olderSettled = atoms.olderSettledAtom(environmentId);
      registry.mount(olderSettled);
      const fromSnapshot = registry.get(olderSettled);

      patch("running", 4, { itemCount: 1 });
      patch("pre-cut", 5, { itemCount: 1 });
      yield* TestClock.adjust("500 millis");
      expect(registry.get(olderSettled)).toBe(fromSnapshot);
      expect(requests).toHaveLength(0);

      patch("pre-cut", 6, { settledOverride: "settled", settledAt: DateTime.makeUnsafe(20 * DAY) });
      yield* TestClock.adjust("500 millis");
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect("keeps a newly settled moved source deferred while count refresh waits or fails", () =>
    Effect.gen(function* () {
      const { atoms, registry, setShell, replies, until } = yield* makeAtoms();
      const envB = EnvironmentId.make("env-b");
      const visibleNewest = Array.from({ length: 10 }, (_, index) =>
        row(`visible-${index}`, { settledDay: 60 + index }),
      );
      const hiddenNewest = Array.from({ length: 15 }, (_, index) =>
        row(`hidden-${index}`, { settledDay: 60 + index }),
      );
      const departedSource = {
        ...row("departed-source", { createdDay: 10 }),
        handoff: departed(envB, "continuation-b"),
      };
      let snapshot: OrchestrationV2ShellSnapshot = {
        ...liveSnapshot([...visibleNewest, ...hiddenNewest, departedSource], 10),
        olderSettled: {
          before,
          asOfSequence: 10,
          counts: [{ projectId: project, count: 1 }],
        },
      };
      const snapshotAtom = Atom.make<OrchestrationV2ShellSnapshot | null>(snapshot);
      const olderSettled = atoms.olderSettledAtom(environmentId);
      const scopes = [{ environmentId, projectIds: [project] }];
      const loadedAtom = createOlderSettledLoadedThreadsAtom({
        snapshotAtom: (id) => (id === environmentId ? snapshotAtom : Atom.make(null)),
        olderSettledAtom: (id) => (id === environmentId ? olderSettled : Atom.make(null)),
      })(scopes);
      setShell({ snapshot: Option.some(snapshot), generation: 1 });
      registry.mount(olderSettled);
      registry.mount(loadedAtom);

      const unloaded = () =>
        unloadedOlderSettledCount({
          olderSettled: (id) => (id === environmentId ? registry.get(olderSettled) : null),
          scopes,
          threads: visibleNewest.map((source) => ({ environmentId, source })),
          loadedThreads: registry.get(loadedAtom),
        });

      expect(unloaded()).toBe(1);

      snapshot = applyShellStreamEvent(
        snapshot,
        patched("departed-source", 12, {
          settledOverride: "settled",
          settledAt: DateTime.makeUnsafe(20 * DAY),
        }),
      );
      setShell({ snapshot: Option.some(snapshot), generation: 1 });
      registry.set(snapshotAtom, snapshot);

      // Waiting during debounce keeps the real older row reachable.
      expect(registry.get(loadedAtom)).toHaveLength(0);
      expect(unloaded()).toBe(1);

      // A failed refresh retains the stale count and keeps the moved source deferred.
      yield* Queue.offer(
        replies,
        Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "read failed" })),
      );
      yield* TestClock.adjust("500 millis");
      expect(registry.get(olderSettled)?.asOfSequence).toBe(10);
      expect(registry.get(loadedAtom)).toHaveLength(0);
      expect(unloaded()).toBe(1);

      // A subsequent refresh that includes sequence 12 resolves the deferral cleanly.
      yield* Queue.offer(
        replies,
        Effect.succeed({
          snapshotSequence: 12,
          threads: [],
          counts: [{ projectId: project, count: 2 }],
        }),
      );
      snapshot = applyShellStreamEvent(
        snapshot,
        patched("departed-source", 13, { projectId: project }),
      );
      // Force a fresh count key after the failure by moving another old thread into the older set.
      snapshot = {
        ...snapshot,
        threads: [...snapshot.threads, row("other-old", { settledDay: 15 })],
      };
      setShell({ snapshot: Option.some(snapshot), generation: 1 });
      registry.set(snapshotAtom, snapshot);
      yield* TestClock.adjust("500 millis");
      yield* until(olderSettled, (value) => value?.asOfSequence === 12);
      expect(registry.get(loadedAtom).map((t) => t.source.id)).toEqual(["departed-source"]);
      expect(unloaded()).toBe(1);
    }),
  );
});
