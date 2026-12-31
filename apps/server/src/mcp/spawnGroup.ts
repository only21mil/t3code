// oxlint-disable effecttsgo/node-builtin-import -- randomUUID only makes dispatch command ids unique; nothing replays or seeds them
import * as NodeCrypto from "node:crypto";

import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { sameThreadGroup, type ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import { canShareGroup, newGroupFor } from "../orchestration-v2/threadGroups.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { LaunchGroupHeaderStatus, McpInvocationScope } from "./McpInvocationContext.ts";

type Threads = ThreadManagement.ThreadManagementService["Service"];

/**
 * The launches in flight for one parent. A launch enters before it reads the parent, so one that
 * still waits on its claim counts. The parent leaves a group made here only when the last launch
 * ends and no thread joined that group. A launch that succeeds beside one that fails keeps the
 * parent with its thread. A cancelled join may have landed, so it counts as one that did.
 */
type Batch = {
  launches: number;
  made: ThreadGroup[];
  readonly joined: Set<string>;
  /** Set while the parent leaves an empty group. A launch that starts meanwhile waits for it. */
  undoing: Deferred.Deferred<void> | undefined;
};
const batches = new Map<ThreadId, Batch>();

const enterBatch = (parentId: ThreadId) =>
  Effect.sync(() => {
    const batch: Batch = batches.get(parentId) ?? {
      launches: 0,
      made: [],
      joined: new Set<string>(),
      undoing: undefined,
    };
    batches.set(parentId, batch);
    batch.launches += 1;
    return batch;
  });

const leaveBatch = (threads: Threads, parentId: ThreadId, batch: Batch) =>
  Effect.suspend(() => {
    batch.launches -= 1;
    if (batch.launches > 0 || batch.undoing !== undefined) return Effect.void;
    const empty = batch.made.filter((group) => !batch.joined.has(group.id));
    batch.made = [];
    batch.joined.clear();
    if (empty.length === 0) {
      batches.delete(parentId);
      return Effect.void;
    }
    const undoing = Deferred.makeUnsafe<void>();
    batch.undoing = undoing;
    // `expectedGroup` refuses the undo when the user or a later launch moved the parent.
    return Effect.forEach(
      empty,
      (group) =>
        // A launch here can save its thread and still fail, so `joined` may miss one.
        threads.getShellSnapshot({ groupId: group.id }).pipe(
          Effect.flatMap(({ threads: members }) =>
            members.some((member) => member.id !== parentId)
              ? Effect.void
              : threads.dispatch({
                  type: "thread.group.set",
                  commandId: CommandId.make(`spawn-group:undo:${NodeCrypto.randomUUID()}`),
                  threadId: parentId,
                  group: null,
                  expectedGroup: group,
                }),
          ),
          Effect.ignore,
        ),
      { discard: true },
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          batch.undoing = undefined;
          if (batch.launches === 0) batches.delete(parentId);
          Deferred.doneUnsafe(undoing, Effect.void);
        }),
      ),
    );
  });

/**
 * Runs a launch on this machine, whose `thread.create` groups the thread. It counts as in flight,
 * so a linked launch that fails meanwhile cannot take the parent out of the group this one joins.
 */
export const besideLinkedLaunches = <A, E, R>(
  threads: Threads,
  parentId: ThreadId,
  launch: Effect.Effect<A, E, R>,
  joinedGroup: (result: A) => ThreadGroup | null | undefined,
) =>
  Effect.acquireUseRelease(
    enterBatch(parentId),
    (batch) =>
      (batch.undoing === undefined
        ? launch
        : Deferred.await(batch.undoing).pipe(Effect.andThen(launch))
      ).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            const group = joinedGroup(result);
            if (group) batch.joined.add(group.id);
          }),
        ),
      ),
    (batch) => leaveBatch(threads, parentId, batch),
  );

/**
 * Groups a thread launched on a linked machine by claiming the parent's group before forwarding
 * `t3_thread_launch` with `T3-Launch-Group`. Modern peers create the remote thread directly in
 * that group; older peers that omit the response header fall back to `fallbackJoin` once per
 * remote thread. An empty group minted for an ungrouped parent is undone when no launch joins it.
 */
export const aroundLinkedLaunch = Effect.fn("SpawnGroup.aroundLinkedLaunch")(function* <
  A,
  E,
  R,
  E2 = never,
  R2 = never,
>(
  scope: McpInvocationScope,
  threads: Threads,
  parentId: ThreadId,
  launch: (
    group: ThreadGroup | undefined,
    onLaunchGroupRequest?: () => void,
  ) => Effect.Effect<
    {
      readonly result: A;
      readonly joinedGroupId?: string | undefined;
      readonly launchGroupStatus?: LaunchGroupHeaderStatus | undefined;
      readonly fallbackJoin?: (
        group: ThreadGroup,
        onLaunchGroupRequest?: () => void,
      ) => Effect.Effect<unknown, E2, R2>;
      readonly fallbackOnce?: string | undefined;
    },
    E,
    R
  >,
  mayHaveJoinedOnError: (error: NoInfer<E> | NoInfer<E2>) => boolean,
): Effect.fn.Return<A, E, R | R2> {
  if (scope.threadGroups !== true) {
    return (yield* launch(undefined)).result;
  }
  return yield* Effect.acquireUseRelease(
    enterBatch(parentId),
    (batch) => launchInBatch(batch, threads, parentId, launch, mayHaveJoinedOnError),
    (batch) => leaveBatch(threads, parentId, batch),
  );
});

const claimParentGroup = Effect.fnUntraced(function* (
  batch: Batch,
  threads: Threads,
  parentId: ThreadId,
  once: string | undefined,
) {
  if (batch.undoing !== undefined) yield* Deferred.await(batch.undoing);
  const groupOfParent = threads.getThreadShell(parentId).pipe(
    Effect.map((parent) => parent?.group ?? undefined),
    Effect.orElseSucceed(() => undefined),
  );
  const parent = yield* threads.getThreadShell(parentId).pipe(Effect.orElseSucceed(() => null));
  // A subagent made before subagents stopped inheriting groups still carries its parent's.
  if (parent === null || !canShareGroup(parent)) return undefined;
  const made = parent.group ? undefined : newGroupFor(parent);
  let group = parent.group ?? made;
  if (group === undefined) return undefined;
  if (made !== undefined || once !== undefined) {
    // Not interruptible, so a cancelled launch still records the group that it made.
    const claim = yield* threads
      .dispatch({
        type: "thread.group.set",
        commandId: CommandId.make(`spawn-group:launch:${once ?? NodeCrypto.randomUUID()}`),
        threadId: parentId,
        group,
        expectedGroup: parent.group ?? null,
      })
      .pipe(
        Effect.match({
          onSuccess: (result) => (result.replayed ? "seen" : "claimed"),
          onFailure: (error) =>
            error._tag === "OrchestratorCommandPreviouslyRejectedError" ? "seen" : "lost",
        }),
        Effect.tap((claim) =>
          Effect.sync(() => {
            if (claim === "claimed" && made !== undefined) batch.made.push(made);
          }),
        ),
        Effect.uninterruptible,
      );
    if (claim === "seen") return undefined;
    if (claim === "lost") {
      // Another launch or the user changed the parent's group first. The new thread follows it.
      // An unchanged group was refused for another reason, such as Thread groups turned off.
      const current = yield* groupOfParent;
      if (sameThreadGroup(current, parent.group)) return undefined;
      group = current;
    }
  }
  return group;
});

const launchInBatch = Effect.fnUntraced(function* <A, E, R, E2, R2>(
  batch: Batch,
  threads: Threads,
  parentId: ThreadId,
  launch: (
    group: ThreadGroup | undefined,
    onLaunchGroupRequest?: () => void,
  ) => Effect.Effect<
    {
      readonly result: A;
      readonly joinedGroupId?: string | undefined;
      readonly launchGroupStatus?: LaunchGroupHeaderStatus | undefined;
      readonly fallbackJoin?: (
        group: ThreadGroup,
        onLaunchGroupRequest?: () => void,
      ) => Effect.Effect<unknown, E2, R2>;
      readonly fallbackOnce?: string | undefined;
    },
    E,
    R
  >,
  mayHaveJoinedOnError: (error: NoInfer<E> | NoInfer<E2>) => boolean,
): Effect.fn.Return<A, E, R | R2> {
  const group = yield* claimParentGroup(batch, threads, parentId, undefined);
  let launchRequestSent = false;
  const launched = yield* launch(group, () => {
    launchRequestSent = true;
  }).pipe(
    Effect.onExit((exit) => {
      if (group === undefined || Exit.isSuccess(exit)) return Effect.void;
      const failure = Cause.findErrorOption(exit.cause);
      if (
        (launchRequestSent && Exit.hasInterrupts(exit)) ||
        (Option.isSome(failure) && mayHaveJoinedOnError(failure.value))
      ) {
        return Effect.sync(() => {
          batch.joined.add(group.id);
        });
      }
      return Effect.void;
    }),
  );
  if (group === undefined) return launched.result;
  if (launched.launchGroupStatus === "enabled") {
    if (launched.joinedGroupId === group.id) batch.joined.add(group.id);
    return launched.result;
  }
  if (launched.launchGroupStatus === "disabled") {
    return launched.result;
  }
  // Older peer omitted the T3-Launch-Group response header: fall back once per launched thread.
  if (launched.fallbackJoin !== undefined) {
    let fallbackGroup: ThreadGroup | undefined = group;
    if (launched.fallbackOnce !== undefined) {
      const claim = yield* threads
        .dispatch({
          type: "thread.group.set",
          commandId: CommandId.make(`spawn-group:launch:${launched.fallbackOnce}`),
          threadId: parentId,
          group,
          expectedGroup: group,
        })
        .pipe(
          Effect.match({
            onSuccess: (result) => (result.replayed ? "seen" : "claimed"),
            onFailure: (error) =>
              error._tag === "OrchestratorCommandPreviouslyRejectedError" ? "seen" : "lost",
          }),
          Effect.uninterruptible,
        );
      if (claim === "seen") return launched.result;
      if (claim === "lost") {
        const current = yield* threads.getThreadShell(parentId).pipe(
          Effect.map((parent) => parent?.group ?? undefined),
          Effect.orElseSucceed(() => undefined),
        );
        if (sameThreadGroup(current, group)) return launched.result;
        fallbackGroup = current;
      }
    }
    if (fallbackGroup !== undefined) {
      const used = fallbackGroup;
      let fallbackRequestSent = false;
      yield* launched
        .fallbackJoin(used, () => {
          fallbackRequestSent = true;
        })
        .pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (Exit.isSuccess(exit)) {
                batch.joined.add(used.id);
                return;
              }
              const failure = Cause.findErrorOption(exit.cause);
              if (
                fallbackRequestSent &&
                (Exit.hasInterrupts(exit) ||
                  (Option.isSome(failure) && mayHaveJoinedOnError(failure.value)))
              ) {
                batch.joined.add(used.id);
              }
            }),
          ),
          Effect.ignore,
        );
    }
  }
  return launched.result;
});

/**
 * Groups a thread launched on a linked machine. An ungrouped parent joins a new group first, so
 * racing launches share it. A retry looks like a first launch, so `once` is one key per thread.
 */
export const groupSpawnedThread = Effect.fn("SpawnGroup.groupSpawnedThread")(function* <E, R>(
  scope: McpInvocationScope,
  threads: Threads,
  parentId: ThreadId,
  joinChild: (group: ThreadGroup) => Effect.Effect<unknown, E, R>,
  once?: string,
) {
  if (scope.threadGroups !== true) return;
  yield* Effect.acquireUseRelease(
    enterBatch(parentId),
    (batch) => groupInBatch(batch, threads, parentId, joinChild, once),
    (batch) => leaveBatch(threads, parentId, batch),
  );
});

const groupInBatch = Effect.fnUntraced(function* <E, R>(
  batch: Batch,
  threads: Threads,
  parentId: ThreadId,
  joinChild: (group: ThreadGroup) => Effect.Effect<unknown, E, R>,
  once: string | undefined,
) {
  const used = yield* claimParentGroup(batch, threads, parentId, once);
  if (used === undefined) return;
  yield* joinChild(used).pipe(
    Effect.onExit((exit) =>
      Effect.sync(() => {
        if (Exit.isSuccess(exit) || Exit.hasInterrupts(exit)) batch.joined.add(used.id);
      }),
    ),
    Effect.ignore,
  );
});
