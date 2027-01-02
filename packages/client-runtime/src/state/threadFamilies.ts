import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { NodeId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { EnvironmentRpcUnavailableError, request } from "../rpc/client.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import {
  delegatedChildIsHeld,
  delegatedChildIsWaitingOnThread,
  delegatedChildIsWorking,
  subagentRequest,
  type EnvironmentThreadShell,
} from "./models.ts";
import { createEnvironmentQueryAtomFamily, selectEnvironmentQueryData } from "./runtime.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { getShellArrayReplacementIndex, replaceShellArrayAt } from "./shellReducer.ts";
import { deriveThreadSubagentsOverview, partitionProjectionSubagents } from "./threadSubagents.ts";

const EMPTY_FAMILY: OrchestrationV2ThreadFamily = { snapshotSequence: 0, threads: [] };
const EMPTY_READS: ReadonlyArray<OrchestrationV2ThreadFamily> = [];

interface MountedRows {
  readonly rows: Atom.Atom<ReadonlyArray<OrchestrationV2ThreadFamily> | null>;
  readonly count: number;
}
const EMPTY_MOUNTS: ReadonlyMap<string, MountedRows> = new Map();
// Generation 0 is the cached shell from before this session's first authoritative snapshot. A read
// for it would be thrown away once that snapshot lands, so it waits instead.
const AWAITING_AUTHORITATIVE_SHELL = AsyncResult.initial<never, never>(true);

/** Whether a family read can decide anything yet. Only a settled read can prove a thread is gone. */
export type ThreadFamilyRead = "pending" | "failed" | "settled";

export function threadFamilyRead(
  result: AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>,
): ThreadFamilyRead {
  // A failure whose retry is in flight is pending, so callers do not restart that retry.
  if (result.waiting) return "pending";
  // Replacing the session can interrupt the old read before the new one starts.
  if (AsyncResult.isFailure(result))
    return Cause.hasInterruptsOnly(result.cause) ? "pending" : "failed";
  return AsyncResult.isSuccess(result) ? "settled" : "pending";
}

/** How many agents run in a thread, whichever turn or agent started them, as the Agents sheet counts. */
export function createThreadActiveAgentCountAtom(input: {
  readonly subagentsSourceAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Parameters<typeof deriveThreadSubagentsOverview>[0]["projection"]>;
  readonly descendantSubagentsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<OrchestrationV2ThreadShell>>;
  readonly excludedSubagentIdsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlySet<ThreadId> | null>;
  readonly reopenedRemoteTaskIdsAtom: (ref: ScopedThreadRef) => Atom.Atom<ReadonlySet<NodeId>>;
}) {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make(
      (get) =>
        deriveThreadSubagentsOverview({
          currentThreadId: ref.threadId,
          projection: get(input.subagentsSourceAtom(ref)),
          shells: get(input.descendantSubagentsAtom(ref)),
          reopenedRemoteTaskIds: get(input.reopenedRemoteTaskIdsAtom(ref)),
          excludedChildIds: get(input.excludedSubagentIdsAtom(ref)),
        }).liveCount,
    ).pipe(Atom.withLabel(`environment-thread-active-agents:${key}`));
  });
  const none = Atom.make(0);
  return (ref: ScopedThreadRef | null) => (ref === null ? none : family(threadKey(ref)));
}

function sameSet<T>(previous: ReadonlySet<T>, next: ReadonlySet<T>): boolean {
  if (previous.size !== next.size) return false;
  for (const item of next) {
    if (!previous.has(item)) return false;
  }
  return true;
}

type RemoteSubagentsSource =
  | (Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> & {
      readonly thread?: {
        readonly linkedThreads?: OrchestrationV2ThreadProjection["thread"]["linkedThreads"];
      };
    })
  | null;

/**
 * Remote tasks that finished, or held captain claims without a task, whose thread on a connected
 * environment is at work again.
 */
export function createReopenedRemoteTasksAtom(input: {
  readonly subagentsSourceAtom: (ref: ScopedThreadRef) => Atom.Atom<RemoteSubagentsSource>;
  readonly quietThreadShellAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Pick<EnvironmentThreadShell, "connectionPhase" | "source"> | null>;
}) {
  const empty: ReadonlySet<NodeId> = new Set();
  const emptyAtom = Atom.make(empty);
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous: ReadonlySet<NodeId> = empty;
    return Atom.make((get) => {
      const reopened = new Set<NodeId>();
      const seen = new Set<string>();
      const source = get(input.subagentsSourceAtom(ref));
      const held = source?.thread?.linkedThreads ?? [];
      const claimIds = new Set(held.map((claim) => claim.claimId));
      const taskedClaimIds = new Set<string>();
      const tasks = partitionProjectionSubagents(source).eligible;
      // Follow-ups share a child thread, so only its newest task shows the live work.
      for (let i = tasks.length - 1; i >= 0; i -= 1) {
        const task = tasks[i]!;
        const child = task.remoteChild;
        if (child === undefined) continue;
        if (child.claimId !== undefined) {
          if (!claimIds.has(child.claimId)) continue;
          taskedClaimIds.add(child.claimId);
        }
        const childKey = threadKey(child);
        if (seen.has(childKey)) continue;
        seen.add(childKey);
        const shell = get(input.quietThreadShellAtom(child));
        if (
          task.completedAt !== null &&
          shell?.connectionPhase === "connected" &&
          delegatedChildIsWorking(shell.source)
        ) {
          reopened.add(task.id);
        }
      }
      for (const claim of held) {
        if (taskedClaimIds.has(claim.claimId)) continue;
        const childKey = threadKey(claim);
        if (seen.has(childKey)) continue;
        seen.add(childKey);
        const shell = get(input.quietThreadShellAtom(claim));
        if (shell?.connectionPhase === "connected" && delegatedChildIsWorking(shell.source)) {
          reopened.add(NodeId.make(`linked-thread:${claim.claimId}`));
        }
      }
      const next = reopened.size === 0 ? empty : reopened;
      if (sameSet(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`reopened-remote-tasks:${key}`));
  });
  return (ref: ScopedThreadRef | null) => (ref === null ? emptyAtom : family(threadKey(ref)));
}

function isRemoteChildWaiting(
  shell: Pick<EnvironmentThreadShell, "remoteWorking" | "source"> & {
    readonly pendingSubagentRequest?: EnvironmentThreadShell["pendingSubagentRequest"];
  },
): boolean {
  return (
    subagentRequest(shell.source) !== null ||
    shell.pendingSubagentRequest != null ||
    shell.remoteWorking === true ||
    delegatedChildIsWaitingOnThread(shell.source) ||
    delegatedChildIsHeld(shell.source)
  );
}

/**
 * Remote subagent thread keys on connected environments waiting on a request, waiting on another
 * thread, held idle on background work, or delegating live remote work/wait, kept visible
 * independently of the working count.
 */
export function createRemoteSubagentWaitingKeysAtom(input: {
  readonly subagentsSourceAtom: (ref: ScopedThreadRef) => Atom.Atom<RemoteSubagentsSource>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly quietThreadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<
    | (Pick<EnvironmentThreadShell, "remoteWorking" | "source"> & {
        readonly pendingSubagentRequest?: EnvironmentThreadShell["pendingSubagentRequest"];
      })
    | null
  >;
  readonly remoteActiveKeysAtom?: Atom.Atom<ReadonlySet<string>>;
}) {
  const empty: ReadonlySet<string> = new Set();
  const emptyAtom = Atom.make(empty);
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous: ReadonlySet<string> = empty;
    return Atom.make((get) => {
      const waiting = new Set<string>();
      const seen = new Set<string>();
      let remoteActiveKeys: ReadonlySet<string> | undefined;
      const source = get(input.subagentsSourceAtom(ref));
      const held = source?.thread?.linkedThreads ?? [];
      const claimIds = new Set(held.map((claim) => claim.claimId));
      const visit = (child: Pick<ScopedThreadRef, "environmentId" | "threadId"> | undefined) => {
        if (child === undefined) return;
        const childKey = threadKey(child);
        if (seen.has(childKey)) return;
        seen.add(childKey);
        // Idle/completed shells omit connectionPhase, so read the environment phase directly.
        if (get(input.connectionPhaseAtom(child.environmentId)) !== "connected") return;
        const shell = get(input.quietThreadShellAtom(child));
        if (shell !== null && isRemoteChildWaiting(shell)) {
          waiting.add(childKey);
          return;
        }
        if (input.remoteActiveKeysAtom !== undefined) {
          remoteActiveKeys ??= get(input.remoteActiveKeysAtom);
          if (remoteActiveKeys.has(childKey)) {
            waiting.add(childKey);
          }
        }
      };
      const tasks = partitionProjectionSubagents(source).eligible;
      for (let i = tasks.length - 1; i >= 0; i -= 1) {
        const child = tasks[i]!.remoteChild;
        if (child?.claimId !== undefined && !claimIds.has(child.claimId)) continue;
        visit(child);
      }
      for (const claim of held) {
        visit(claim);
      }
      const next = waiting.size === 0 ? empty : waiting;
      if (sameSet(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`remote-subagent-waiting-keys:${key}`));
  });
  return (ref: ScopedThreadRef | null) => (ref === null ? emptyAtom : family(threadKey(ref)));
}

/**
 * Family rows the shell does not have. A shell row is at least as new as any family copy, since
 * shell deltas carry every change; a family copy read before the shell removed that thread is
 * stale.
 */
function threadFamilyRowsMissingFromShell(input: {
  readonly shellThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly families: ReadonlyArray<OrchestrationV2ThreadFamily>;
  readonly removedAt: ReadonlyMap<ThreadId, number>;
}): ReadonlyArray<OrchestrationV2ThreadShell> {
  const present = new Set<ThreadId>(input.shellThreads.map((thread) => thread.id));
  const missing: OrchestrationV2ThreadShell[] = [];
  for (const family of input.families) {
    for (const thread of family.threads) {
      if (present.has(thread.id)) continue;
      if ((input.removedAt.get(thread.id) ?? -1) > family.snapshotSequence) continue;
      present.add(thread.id);
      missing.push(thread);
    }
  }
  return missing;
}

/**
 * Shells with `omitIdleSubagents` or `omitOlderSettled` leave rows to on-demand reads: a family is
 * every active thread sharing a `lineage.rootThreadId`, read once per shell generation; shelf pages
 * and search rows mount through `mountRows`. All merge behind shell rows, which win (deltas carry
 * every change), and are never persisted.
 */
export function createThreadFamilyAtoms<R, ER, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, E>>,
) {
  const shellStateValue = (state: AsyncResult.AsyncResult<EnvironmentShellState, E>) =>
    AsyncResult.getOrElse(state, () => null);
  const generationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => shellStateValue(get(shellStateAtom(environmentId)))?.generation ?? 0).pipe(
      Atom.withLabel(`environment-shell-generation:${environmentId}`),
    ),
  );

  // Read again after both a full snapshot and a cache resume.
  const familyQueryAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:thread-family",
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 60_000,
    execute: Effect.fn("ThreadFamilies.read")(function* (input: {
      readonly threadId: ThreadId;
      readonly generation: number;
    }) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const session = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(session)) {
        return yield* new EnvironmentRpcUnavailableError({
          environmentId: supervisor.target.environmentId,
          ...translatableMessage(msg("The environment has no session.")),
        });
      }
      // A config failure fails the read: an empty family would read as "the thread is gone".
      const config = yield* session.value.initialConfig;
      // Servers without families send every child in the shell, so absent means gone.
      if (config.shellThreadFamilies !== true) return EMPTY_FAMILY;
      return yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
        threadId: input.threadId,
        compactShell: true,
        compactIds: true,
      });
    }),
  });
  const queryFor = (environmentId: EnvironmentId, threadId: ThreadId, generation: number) =>
    familyQueryAtom({ environmentId, input: { threadId, generation } });

  const familyAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get) => {
      const generation = get(generationAtom(environmentId));
      return generation === 0
        ? AWAITING_AUTHORITATIVE_SHELL
        : get(queryFor(environmentId, threadId, generation));
    }).pipe(Atom.withLabel(`environment-thread-family:${key}`));
  });
  const familyKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
    JSON.stringify([environmentId, threadId]);

  /** Reads the current generation's family again, so a failed read does not last the session. */
  const refresh = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => {
    const generation = registry.get(generationAtom(environmentId));
    if (generation !== 0) registry.refresh(queryFor(environmentId, threadId, generation));
  };

  // Mounts can precede the first list subscriber. A debug label on this long-lived
  // atom can retain the last merged snapshot through its captured stack.
  const mountsAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(EMPTY_MOUNTS).pipe(Atom.keepAlive),
  );

  const familyRowsAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const family = selectEnvironmentQueryData(get(familyAtom(key)));
      return family === null ? null : [family];
    }).pipe(Atom.withLabel(`environment-thread-family-rows:${key}`)),
  );

  /**
   * Merges `rows` behind the shell rows until the returned release runs. Reads read under `key`
   * share one entry; each read's `snapshotSequence` decides which removals drop its rows.
   */
  const mountRows = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    key: string,
    rows: MountedRows["rows"],
  ): (() => void) => {
    const atom = mountsAtom(environmentId);
    const mounts = registry.get(atom);
    const entry = mounts.get(key);
    registry.set(
      atom,
      new Map(mounts).set(key, { rows: entry?.rows ?? rows, count: (entry?.count ?? 0) + 1 }),
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (!registry.getNodes().has(atom)) return;
      const next = new Map(registry.get(atom));
      const entry = next.get(key);
      if (entry !== undefined && entry.count > 1)
        next.set(key, { ...entry, count: entry.count - 1 });
      else next.delete(key);
      registry.set(atom, next);
    };
  };

  /** Keeps a thread's family in the merged rows until the returned release runs. */
  const mount = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): (() => void) => {
    const key = familyKey(environmentId, threadId);
    const release = mountRows(registry, environmentId, `family:${key}`, familyRowsAtom(key));
    // Mounting again after a failure retries instead of keeping the failure until reconnect.
    if (threadFamilyRead(registry.get(familyAtom(key))) === "failed") {
      refresh(registry, environmentId, threadId);
    }
    return release;
  };

  /**
   * `read()` once the thread's family is merged in, or once its read fails or `timeoutMs` passes,
   * for a handler that needs a row the shell left out (a finished subagent) once.
   */
  const readWithFamily = <A>(
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    read: () => A,
    timeoutMs = 5_000,
    signal?: AbortSignal,
  ): Promise<A> => {
    if (signal?.aborted) {
      return Promise.resolve().then(read);
    }
    const release = mount(registry, environmentId, threadId);
    return new Promise<A>((resolve, reject) => {
      let done = false;
      let unsubscribe: (() => void) | undefined;
      let timeoutFiber: Fiber.Fiber<void> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", finish);
        if (timeoutFiber !== undefined) {
          Effect.runFork(Fiber.interrupt(timeoutFiber));
        }
        unsubscribe?.();
        try {
          resolve(read());
        } catch (error) {
          reject(error);
        } finally {
          release();
        }
      };
      signal?.addEventListener("abort", finish, { once: true });
      timeoutFiber = Effect.runFork(
        Effect.sleep(timeoutMs).pipe(Effect.andThen(Effect.sync(finish))),
      );
      unsubscribe = registry.subscribe(
        familyAtom(familyKey(environmentId, threadId)),
        (result) => {
          if (threadFamilyRead(result) !== "pending") finish();
        },
        { immediate: true },
      );
      if (done) unsubscribe();
    });
  };

  const mountAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId, string];
    return Atom.make((get) => {
      const release = mount(get.registry, environmentId, threadId);
      get.addFinalizer(release);
      return null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-family-mount:${key}`));
  });

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) => {
    interface FamilySnapshot {
      readonly mounts: ReadonlyMap<string, MountedRows>;
      readonly reads: ReadonlyMap<MountedRows["rows"], typeof EMPTY_READS> | null;
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly removedAt: ReadonlyMap<ThreadId, number>;
      readonly families: ReadonlyArray<OrchestrationV2ThreadFamily>;
      readonly merged: OrchestrationV2ShellSnapshot;
    }
    const view = Atom.make((get): FamilySnapshot | null => {
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      const snapshot = state === null ? null : Option.getOrNull(state.snapshot);
      const mounts = get(mountsAtom(environmentId));
      if (snapshot === null || state === null) return null;
      const previous = Option.getOrNull(get.self<FamilySnapshot | null>());
      // A cache resume retains removal history. A full snapshot clears it and invalidates old reads.
      const retained = state.generation === 0 || state.resumedFromCache ? previous : null;
      // A read from before the latest authoritative snapshot can hold threads removed before it,
      // and that snapshot cleared those removals; such reads (a cached search) wait for new ones.
      const cut = snapshot.olderSettled?.asOfSequence ?? 0;
      const reads = mounts.size === 0 ? null : new Map<MountedRows["rows"], typeof EMPTY_READS>();
      const families =
        reads === null
          ? EMPTY_READS
          : [...mounts.values()].flatMap(({ rows }) => {
              const current = get(rows) ?? retained?.reads?.get(rows) ?? EMPTY_READS;
              const valid = current.filter((read) => read.snapshotSequence >= cut);
              reads.set(rows, valid);
              return valid;
            });
      // Most shell updates move only the cursor. With the same rows, removals and families, keep
      // the merged rows so thread lists skip their rebuild.
      let merged = snapshot;
      if (
        previous !== null &&
        previous.snapshot.threads === snapshot.threads &&
        previous.removedAt === state.removedAt &&
        arrayElementsEqual(previous.families, families)
      ) {
        if (previous.snapshot === snapshot && previous.mounts === mounts) return previous;
        if (previous.merged !== previous.snapshot) {
          merged = { ...snapshot, threads: previous.merged.threads };
        }
      } else if (families.length > 0) {
        // A streaming tick replaces one shell row in place: the shell's ids, and so the extras,
        // stay the same. Replace that row in the merged rows and keep the replacement visible.
        const replaced =
          previous !== null &&
          previous.removedAt === state.removedAt &&
          arrayElementsEqual(previous.families, families)
            ? getShellArrayReplacementIndex(previous.snapshot.threads, snapshot.threads)
            : undefined;
        if (previous !== null && replaced !== undefined) {
          if (previous.merged !== previous.snapshot) {
            merged = {
              ...snapshot,
              threads: replaceShellArrayAt(
                previous.merged.threads,
                replaced,
                snapshot.threads[replaced]!,
              ),
            };
          }
          return { snapshot, removedAt: state.removedAt, families, merged, mounts, reads };
        }
        const extras = threadFamilyRowsMissingFromShell({
          shellThreads: snapshot.threads,
          removedAt: state.removedAt,
          families,
        });
        if (extras.length > 0) merged = { ...snapshot, threads: [...snapshot.threads, ...extras] };
      }
      return { snapshot, removedAt: state.removedAt, families, merged, mounts, reads };
    });
    return view.pipe(
      Atom.map((value) => value?.merged ?? null),
      Atom.withLabel(`environment-snapshot-with-families:${environmentId}`),
    );
  });

  return {
    /** The shell snapshot plus the rows of every mounted family. */
    snapshotAtom,
    /** The current generation's family read, for decisions that need a settled answer. */
    familyAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      familyAtom(familyKey(environmentId, threadId)),
    /** Atom that mounts a thread's family for as long as it has a subscriber (for `useAtomMount`). */
    mountAtom: (environmentId: EnvironmentId, threadId: ThreadId, scope = "default") =>
      mountAtom(JSON.stringify([environmentId, threadId, scope])),
    mount,
    mountRows,
    readWithFamily,
    refresh,
  };
}
