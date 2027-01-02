import {
  CommandId,
  type EnvironmentId,
  type NodeId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2LinkedThreadClaim,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  MAX_CAPTAIN_CLAIM_PIN_WATCH_CLAIMS,
  OrchestratorMcpCaptainClaimInput,
  OrchestratorMcpCaptainClaimPinsInput,
  OrchestratorMcpCaptainClaimPinsResult,
  OrchestratorMcpCaptainClaimResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  CaptainLinkedThreadError,
  type CaptainLinkedThreadInput,
  type CaptainLinkedThreadResult,
} from "@t3tools/contracts/peerLink";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { assertSameLink } from "../mcp/linkOrigin.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  assertTargetWithinLimits,
  dispatchFailure,
  readCaller,
  unavailable,
} from "../mcp/threadAccess.ts";
import { isCaptainHere, readLastRunEnd, readRunsForCaptain } from "../orchestration-v2/captain.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

/**
 * Captains that run threads in linked environments they did not start. The thread stays and runs
 * there: that side notes which captain has it, and this side notes it on the captain. A takeover
 * that fails on the way is an error, with one try at undoing it.
 */
export class CaptainClaims extends Context.Service<
  CaptainClaims,
  {
    /** Hands a linked thread to a captain here, or takes it back. */
    readonly move: (
      input: CaptainLinkedThreadInput & { readonly byCaptain?: boolean },
    ) => Effect.Effect<CaptainLinkedThreadResult, CaptainLinkedThreadError>;
    /** The other side: a linked environment's captain takes over a thread here, or releases it. */
    readonly claim: (
      input: OrchestratorMcpCaptainClaimInput,
    ) => Effect.Effect<
      OrchestratorMcpCaptainClaimResult,
      OrchestratorMcpFailure,
      McpInvocationContext.McpInvocationContext | ThreadManagement.ThreadManagementService
    >;
    /** The other side: waits for pin changes on threads claimed by the calling environment. */
    readonly watchPins: (
      input: OrchestratorMcpCaptainClaimPinsInput,
    ) => Effect.Effect<
      OrchestratorMcpCaptainClaimPinsResult,
      OrchestratorMcpFailure,
      McpInvocationContext.McpInvocationContext | ThreadManagement.ThreadManagementService
    >;
    /** Records that the user took the thread back there. */
    readonly lost: (captainThreadId: ThreadId, claimId: string) => Effect.Effect<void>;
    /** Releases the linked threads of captains that end, and keeps their pin state current. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/CaptainClaims") {}

/** `t3_thread_captain_claim` there. Its toolkit imports this module, so it is described here. */
const RemoteCaptainClaimTool = Tool.make("t3_thread_captain_claim", {
  parameters: OrchestratorMcpCaptainClaimInput,
  success: OrchestratorMcpCaptainClaimResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

/** `t3_thread_captain_claim_pins` there, described here for the same reason. */
const RemoteCaptainClaimPinsTool = Tool.make("t3_thread_captain_claim_pins", {
  parameters: OrchestratorMcpCaptainClaimPinsInput,
  success: OrchestratorMcpCaptainClaimPinsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

const PIN_WATCH_TIMEOUT_MS = 60_000;
const PIN_WATCH_MAX_TIMEOUT_MS = 5 * 60_000;
const PIN_WATCH_RETRY_INITIAL_MS = 2_000;
const PIN_WATCH_RETRY_MAX_MS = 5 * 60_000;

interface TrackedClaimEntry {
  readonly captainThreadId: ThreadId;
  readonly claim: OrchestrationV2LinkedThreadClaim;
}

interface TrackedDelegatedEntry {
  readonly captainThreadId: ThreadId;
  readonly taskId: NodeId;
  readonly remoteChild: OrchestrationV2RemoteTaskChild;
}

type TrackedWatchEntry =
  | { readonly kind: "claim"; readonly entry: TrackedClaimEntry }
  | { readonly kind: "delegated"; readonly entry: TrackedDelegatedEntry };

type WatchBatchGroup =
  | {
      readonly kind: "claim";
      readonly claimId: string;
      readonly entries: ReadonlyArray<TrackedClaimEntry>;
      readonly initialPinned: boolean | undefined;
    }
  | {
      readonly kind: "delegated";
      readonly key: string;
      readonly entries: ReadonlyArray<TrackedDelegatedEntry>;
      readonly initialPinned: boolean | undefined;
    };

const delegatedPinKey = (captainThreadId: ThreadId, threadId: ThreadId): string =>
  JSON.stringify([captainThreadId, threadId]);

const foldKnownPin = (pins: ReadonlyArray<boolean | undefined>): boolean | undefined => {
  if (pins.length === 0) return undefined;
  const first = pins[0];
  if (first === undefined) return undefined;
  return pins.every((pin) => pin === first) ? first : undefined;
};

const watchEntryId = (item: TrackedWatchEntry): string =>
  item.kind === "claim"
    ? `c:${item.entry.captainThreadId}:${item.entry.claim.claimId}:${item.entry.claim.threadId}`
    : `d:${item.entry.captainThreadId}:${item.entry.taskId}:${item.entry.remoteChild.threadId}`;

const formatWatchKey = (
  entries: ReadonlyArray<TrackedWatchEntry>,
  rowPins?: ReadonlyMap<string, boolean | undefined>,
): string =>
  entries
    .map((item) => {
      const id = watchEntryId(item);
      const fallback =
        item.kind === "claim" ? item.entry.claim.pinned : item.entry.remoteChild.pinned;
      const pinned = rowPins !== undefined && rowPins.has(id) ? rowPins.get(id) : fallback;
      return `${id}:${pinned === undefined ? "u" : pinned ? "1" : "0"}`;
    })
    .toSorted()
    .join("|");

const moveError = (
  reason: CaptainLinkedThreadError["reason"],
  message: string,
  cause?: unknown,
): CaptainLinkedThreadError =>
  new CaptainLinkedThreadError({ reason, message, ...(cause === undefined ? {} : { cause }) });

const remoteMoveError = (error: OrchestratorMcpFailure): CaptainLinkedThreadError =>
  PeerMcpClient.isPeerTransportFailure(error)
    ? moveError("unreachable", error.diagnosis, error)
    : moveError("refused", error.message, error);

const make = Effect.gen(function* () {
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** This environment itself: the user moves the thread, and a captain can be gone by a release. */
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: hereId,
    requestNamespace: "captain-claim",
    thread: undefined,
    client: { sessionId: "captain-claim", label: "T3 Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  };

  const readCaptain = (captainThreadId: ThreadId) =>
    threads.getThreadRecords(captainThreadId, []).pipe(
      Effect.map(({ thread }) => thread),
      Effect.mapError((cause) => moveError("refused", "The captain was not found.", cause)),
    );

  const record = Effect.fnUntraced(function* (
    captainThreadId: ThreadId,
    change: Extract<
      Parameters<typeof threads.dispatch>[0],
      { readonly type: "thread.linked-thread.set" }
    >["change"],
    {
      byCaptain,
      releasedAt,
      workedUntil,
    }: Pick<OrchestratorMcpCaptainClaimResult, "releasedAt" | "workedUntil"> & {
      readonly byCaptain?: boolean | undefined;
    } = {},
  ) {
    yield* threads
      .dispatch({
        type: "thread.linked-thread.set",
        commandId: CommandId.make(`command:linked-thread:${yield* random.uuidV4()}`),
        threadId: captainThreadId,
        change,
        ...(byCaptain === undefined ? {} : { byCaptain }),
        ...(workedUntil === undefined ? {} : { workedUntil }),
        ...(releasedAt === undefined ? {} : { releasedAt }),
      })
      .pipe(
        Effect.mapError((cause) =>
          moveError(
            "refused",
            userFacingDispatchErrorMessage(cause) ?? "The captain could not be updated.",
            cause,
          ),
        ),
      );
  });

  const recordDelegatedPin = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    pinned: boolean,
  ) {
    yield* threads
      .dispatch({
        type: "delegated_task.remote.pin",
        commandId: CommandId.make(`command:remote-pin:${yield* random.uuidV4()}`),
        parentThreadId,
        taskId,
        pinned,
      })
      .pipe(
        Effect.mapError((cause) =>
          moveError(
            "refused",
            userFacingDispatchErrorMessage(cause) ?? "The delegated task could not be updated.",
            cause,
          ),
        ),
      );
  });

  const release = ({
    claimId,
    environmentId,
    threadId,
  }: Pick<OrchestrationV2LinkedThreadClaim, "claimId" | "environmentId" | "threadId">) =>
    forwarding.call(scope, RemoteCaptainClaimTool, environmentId, { threadId, claimId });

  /** The link to take a thread over, or what the user has to fix first. Writes nothing. */
  const checkLink = Effect.fn("CaptainClaims.checkLink")(function* (
    environmentId: CaptainLinkedThreadInput["environmentId"],
  ) {
    if (links.disabled !== undefined) return yield* moveError("refused", links.disabled);
    const link = Option.getOrUndefined(
      yield* links
        .get(environmentId)
        .pipe(Effect.mapError((cause) => moveError("refused", cause.message, cause))),
    );
    if (link === undefined) {
      return yield* moveError(
        "link_missing",
        "This captain's machine is not linked to the thread's machine.",
      );
    }
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
      return yield* moveError("link_expired", `The link to ${link.label} expired.`);
    }
    // Below full access a link may change only the threads it started.
    if (link.access !== "full-access") {
      return yield* moveError(
        "link_access",
        `The link to ${link.label} has ${link.access} access. A captain needs full access to run threads there.`,
      );
    }
    const peer = yield* links
      .resolve(environmentId)
      .pipe(
        Effect.mapError((cause) =>
          moveError(
            cause.reason === "expired"
              ? "link_expired"
              : cause.reason === "pairing_rejected" || cause.reason === "unknown_link"
                ? "link_missing"
                : cause.reason === "unreachable"
                  ? "unreachable"
                  : "refused",
            cause.message,
            cause,
          ),
        ),
      );
    if (peer.capabilities.captainClaims !== true) {
      return yield* moveError(
        "incompatible",
        `Update T3 Code on ${link.label} to move its threads to a captain on another machine.`,
      );
    }
    return link;
  });

  const take = Effect.fn("CaptainClaims.take")(function* ({
    byCaptain,
    captainThreadId,
    environmentId,
    threadId,
  }: Parameters<CaptainClaims["Service"]["move"]>[0]) {
    const captain = yield* readCaptain(captainThreadId);
    const { label } = yield* checkLink(environmentId);
    const claimId = yield* random.uuidV4();
    yield* Effect.gen(function* () {
      const { releasedAt, taken, workedUntil } = yield* forwarding
        .call(scope, RemoteCaptainClaimTool, environmentId, {
          threadId,
          claimId,
          captain: { environmentId: hereId, threadId: captain.id, title: captain.title },
        })
        .pipe(Effect.mapError(remoteMoveError));
      if (taken === undefined) {
        return yield* moveError("refused", "The thread's machine did not hand it over.");
      }
      const { modelSelection, pinned, runs, title } = taken;
      yield* record(
        captainThreadId,
        {
          type: "add",
          linked: {
            claimId,
            environmentId,
            threadId,
            label,
            title,
            modelSelection,
            ...(pinned === undefined ? {} : { pinned }),
          },
          runs,
        },
        { byCaptain, releasedAt, workedUntil },
      );
    }).pipe(Effect.tapError(() => Effect.ignore(release({ claimId, environmentId, threadId }))));
    return { settled: true };
  }, Effect.uninterruptible);

  const pendingGiveBacks = new Map<
    string,
    {
      count: number;
      removed: boolean;
      byCaptain: boolean;
      userAttempted: boolean;
      unreachableCaptainFailure: boolean;
      readonly done: Deferred.Deferred<{ readonly removed: boolean; readonly byCaptain: boolean }>;
    }
  >();
  // When a captain give_back fails with "unreachable", the peer may already have committed the
  // release and dropped the reply. Keep attribution until the claim clears or a watch started
  // afterward confirms the peer still holds it.
  let releaseSeq = 0;
  const unconfirmedCaptainReleases = new Map<string, number>();

  const giveBack = Effect.fn("CaptainClaims.giveBack")(function* ({
    byCaptain,
    captainThreadId,
    environmentId,
    threadId,
  }: Parameters<CaptainClaims["Service"]["move"]>[0]) {
    const claim = (yield* readCaptain(captainThreadId)).linkedThreads?.find(
      (candidate) => candidate.environmentId === environmentId && candidate.threadId === threadId,
    );
    if (claim === undefined) return { settled: false };
    const existing = pendingGiveBacks.get(claim.claimId);
    const pending =
      existing ??
      ({
        count: 0,
        removed: false,
        byCaptain: false,
        userAttempted: false,
        unreachableCaptainFailure: false,
        done: yield* Deferred.make<{ readonly removed: boolean; readonly byCaptain: boolean }>(),
      } satisfies {
        count: number;
        removed: boolean;
        byCaptain: boolean;
        userAttempted: boolean;
        unreachableCaptainFailure: boolean;
        readonly done: Deferred.Deferred<{
          readonly removed: boolean;
          readonly byCaptain: boolean;
        }>;
      });
    pending.count += 1;
    if (byCaptain === true) {
      pending.byCaptain = true;
    } else {
      pending.userAttempted = true;
      unconfirmedCaptainReleases.delete(claim.claimId);
    }
    pendingGiveBacks.set(claim.claimId, pending);
    return yield* Effect.gen(function* () {
      const released = yield* Effect.result(Effect.mapError(release(claim), remoteMoveError));
      // Its machine still has the thread as taken. Without the row here neither machine would list
      // it, so the row stays for another try. Without a link, the user's client asks there itself.
      if (
        Result.isFailure(released) &&
        (byCaptain === true || released.failure.reason === "unreachable")
      ) {
        if (
          byCaptain === true &&
          !pending.userAttempted &&
          released.failure.reason === "unreachable"
        ) {
          pending.unreachableCaptainFailure = true;
          releaseSeq += 1;
          unconfirmedCaptainReleases.set(claim.claimId, releaseSeq);
        }
        return yield* released.failure;
      }
      yield* record(
        captainThreadId,
        { type: "remove", claimId: claim.claimId },
        {
          byCaptain,
          workedUntil: Result.isSuccess(released) ? released.success.workedUntil : undefined,
        },
      );
      pending.removed = true;
      unconfirmedCaptainReleases.delete(claim.claimId);
      return { settled: Result.isSuccess(released) };
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          pending.count -= 1;
          if (pending.count === 0 && pendingGiveBacks.get(claim.claimId) === pending) {
            pendingGiveBacks.delete(claim.claimId);
            return Deferred.succeed(pending.done, {
              removed: pending.removed,
              byCaptain:
                pending.unreachableCaptainFailure && pending.byCaptain && !pending.userAttempted,
            }).pipe(Effect.asVoid);
          }
          return Effect.void;
        }),
      ),
    );
  }, Effect.uninterruptible);

  const claim: CaptainClaims["Service"]["claim"] = Effect.fn("CaptainClaims.claim")(function* ({
    captain,
    claimId,
    threadId,
  }) {
    const caller = yield* readCaller();
    if (caller.scope.client?.linked !== true) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Only a captain in a linked environment can take over threads this way.",
      });
    }
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
    if (shell === null || shell.deletedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The thread was not found.",
      });
    }
    // Also for a release: anyone who can read the thread can read its claim id.
    yield* assertSameLink({ scope: caller.scope, caller: undefined }, shell);
    yield* assertTargetWithinLimits(caller.limits, shell, caller.scope.client);
    // Read before a release and after a takeover, so a run that ends meanwhile counts as new work.
    const readWorkedUntil = readLastRunEnd(projections, threadId).pipe(
      Effect.map((endedAt) => (endedAt == null ? null : DateTime.formatIso(endedAt))),
      Effect.mapError(unavailable),
    );
    if (captain === undefined && shell.delegatedFrom?.claimId !== claimId) return {};
    const released = captain === undefined ? { workedUntil: yield* readWorkedUntil } : undefined;
    yield* threads
      .dispatch({
        type: "thread.captain-claim.set",
        commandId: CommandId.make(`command:captain-claim:${yield* random.uuidV4()}`),
        threadId,
        claimId,
        captain: captain ?? null,
      })
      .pipe(Effect.mapError(dispatchFailure));
    if (released !== undefined) return released;
    const runs = yield* readRunsForCaptain(projections, threadId).pipe(
      Effect.mapError(unavailable),
    );
    const { thread } = yield* projections
      .getThreadRecords(threadId, [])
      .pipe(Effect.mapError(unavailable));
    return {
      workedUntil: yield* readWorkedUntil,
      ...(thread.captainReleasedAt === undefined ? {} : { releasedAt: thread.captainReleasedAt }),
      taken: {
        title: shell.title,
        modelSelection: shell.modelSelection,
        pinned: shell.pinnedAt != null,
        runs: runs.map((run) => ({ runId: run.id, queued: run.status === "queued" })),
      },
    };
  });

  const watchPins: CaptainClaims["Service"]["watchPins"] = Effect.fn("CaptainClaims.watchPins")(
    function* (input) {
      const caller = yield* readCaller();
      if (caller.scope.client?.linked !== true) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a linked environment can watch pin state for its captain claims.",
        });
      }
      const uniqueClaims = new Map<
        string,
        OrchestratorMcpCaptainClaimPinsInput["claims"][number]
      >();
      for (const candidate of input.claims) {
        if (!uniqueClaims.has(candidate.claimId)) uniqueClaims.set(candidate.claimId, candidate);
      }
      const watchedClaims = [...uniqueClaims.values()];
      const uniqueDelegated = new Map<
        string,
        NonNullable<OrchestratorMcpCaptainClaimPinsInput["delegated"]>[number]
      >();
      for (const candidate of input.delegated ?? []) {
        const key = delegatedPinKey(candidate.captainThreadId, candidate.threadId);
        if (!uniqueDelegated.has(key)) uniqueDelegated.set(key, candidate);
      }
      const watchedDelegated = [...uniqueDelegated.values()];
      if (watchedClaims.length === 0 && watchedDelegated.length === 0) {
        return { updates: [], timedOut: false };
      }
      const watchedClaimThreadIds = new Set<ThreadId>(
        watchedClaims.map((candidate) => candidate.threadId),
      );
      const watchedThreadIds = new Set<ThreadId>([
        ...watchedClaimThreadIds,
        ...watchedDelegated.map((candidate) => candidate.threadId),
      ]);

      const canReadThread = (
        target: Pick<
          OrchestrationV2AppThread,
          "id" | "linkOrigin" | "runtimeMode" | "interactionMode"
        >,
      ) =>
        Effect.isSuccess(
          assertSameLink({ scope: caller.scope, caller: undefined }, target).pipe(
            Effect.andThen(assertTargetWithinLimits(caller.limits, target, caller.scope.client)),
          ),
        );

      const readUpdates = Effect.gen(function* () {
        const updates: Array<OrchestratorMcpCaptainClaimPinsResult["updates"][number]> = [];
        const delegatedUpdates: Array<
          NonNullable<OrchestratorMcpCaptainClaimPinsResult["delegatedUpdates"]>[number]
        > = [];
        const lostClaims: Array<
          NonNullable<OrchestratorMcpCaptainClaimPinsResult["lostClaims"]>[number]
        > = [];
        for (const candidate of watchedClaims) {
          const shell = yield* threads
            .getThreadShell(candidate.threadId)
            .pipe(Effect.mapError(unavailable));
          if (shell === null || shell.deletedAt !== null) {
            const deleted =
              shell ??
              (yield* projections
                .findThread(candidate.threadId)
                .pipe(Effect.mapError(unavailable)));
            if (deleted?.deletedAt != null && (yield* canReadThread(deleted))) {
              lostClaims.push({
                threadId: candidate.threadId,
                claimId: candidate.claimId,
              });
            }
            continue;
          }
          if (!(yield* canReadThread(shell))) continue;
          if (shell.delegatedFrom?.claimId !== candidate.claimId) {
            lostClaims.push({
              threadId: candidate.threadId,
              claimId: candidate.claimId,
            });
            continue;
          }
          const livePinned = shell.pinnedAt != null;
          if (livePinned !== candidate.pinned) {
            updates.push({
              threadId: candidate.threadId,
              claimId: candidate.claimId,
              pinned: livePinned,
            });
          }
        }
        const isOwnedDelegated = (
          target: Pick<OrchestrationV2AppThread, "delegatedFrom">,
          candidate: NonNullable<OrchestratorMcpCaptainClaimPinsInput["delegated"]>[number],
        ) =>
          target.delegatedFrom?.environmentId === candidate.captainEnvironmentId &&
          target.delegatedFrom.threadId === candidate.captainThreadId &&
          target.delegatedFrom.claimId === undefined;
        for (const candidate of watchedDelegated) {
          const shell = yield* threads
            .getThreadShell(candidate.threadId)
            .pipe(Effect.mapError(unavailable));
          if (shell === null || shell.deletedAt !== null) {
            const deleted =
              shell ??
              (yield* projections
                .findThread(candidate.threadId)
                .pipe(Effect.mapError(unavailable)));
            if (
              deleted?.deletedAt != null &&
              isOwnedDelegated(deleted, candidate) &&
              (yield* canReadThread(deleted)) &&
              candidate.pinned !== false
            ) {
              delegatedUpdates.push({
                threadId: candidate.threadId,
                captainThreadId: candidate.captainThreadId,
                pinned: false,
              });
            }
            continue;
          }
          if (!isOwnedDelegated(shell, candidate)) continue;
          if (!(yield* canReadThread(shell))) continue;
          const livePinned = shell.pinnedAt != null;
          if (livePinned !== candidate.pinned) {
            delegatedUpdates.push({
              threadId: candidate.threadId,
              captainThreadId: candidate.captainThreadId,
              pinned: livePinned,
            });
          }
        }
        return { updates, delegatedUpdates, lostClaims };
      });

      const formatResult = (result: {
        readonly updates: ReadonlyArray<OrchestratorMcpCaptainClaimPinsResult["updates"][number]>;
        readonly delegatedUpdates: ReadonlyArray<
          NonNullable<OrchestratorMcpCaptainClaimPinsResult["delegatedUpdates"]>[number]
        >;
        readonly lostClaims: ReadonlyArray<
          NonNullable<OrchestratorMcpCaptainClaimPinsResult["lostClaims"]>[number]
        >;
      }): OrchestratorMcpCaptainClaimPinsResult => ({
        updates: result.updates,
        ...(result.delegatedUpdates.length === 0
          ? {}
          : { delegatedUpdates: result.delegatedUpdates }),
        ...(result.lostClaims.length === 0 ? {} : { lostClaims: result.lostClaims }),
        timedOut: false,
      });

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          const pinEvents = threads.streamStoredEventsFrom({
            // Settling a pinned thread clears pinnedAt without emitting thread.unpinned.
            reactor: "lifecycle",
            liveOnly: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
          });
          const waiter = yield* Effect.forkScoped(
            pinEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  ((event.type === "thread.pinned" ||
                    event.type === "thread.unpinned" ||
                    event.type === "thread.settled" ||
                    event.type === "thread.deleted") &&
                    watchedThreadIds.has(event.threadId)) ||
                  (event.type === "thread.metadata-updated" &&
                    watchedClaimThreadIds.has(event.threadId)),
              ),
              Stream.mapEffect(() => readUpdates),
              Stream.filter(
                ({ updates, delegatedUpdates, lostClaims }) =>
                  updates.length > 0 || delegatedUpdates.length > 0 || lostClaims.length > 0,
              ),
              Stream.runHead,
              Effect.map(Option.getOrUndefined),
              Effect.mapError(unavailable),
            ),
          );
          yield* Deferred.await(ready);
          const initial = yield* readUpdates;
          if (
            initial.updates.length > 0 ||
            initial.delegatedUpdates.length > 0 ||
            initial.lostClaims.length > 0
          ) {
            return formatResult(initial);
          }
          const timeoutMs = Math.min(
            PIN_WATCH_MAX_TIMEOUT_MS,
            Math.max(1, input.timeoutMs ?? PIN_WATCH_TIMEOUT_MS),
          );
          const changed = yield* Fiber.join(waiter).pipe(
            Effect.timeoutOption(Duration.millis(timeoutMs)),
          );
          return Option.isSome(changed) && changed.value !== undefined
            ? formatResult(changed.value)
            : { updates: [], timedOut: true };
        }),
      );
    },
  );

  const lost: CaptainClaims["Service"]["lost"] = (captainThreadId, claimId) => {
    unconfirmedCaptainReleases.delete(claimId);
    return record(captainThreadId, { type: "remove", claimId }).pipe(
      Effect.ignoreCause({ log: true }),
    );
  };

  // A thread this misses shows in the user's list again, where they can remove it themselves.
  const start: CaptainClaims["Service"]["start"] = () =>
    forkParked(
      Effect.scoped(
        Effect.gen(function* () {
          const watchers = yield* FiberMap.make<EnvironmentId>();
          const trackedClaims = new Map<
            ThreadId,
            ReadonlyArray<OrchestrationV2LinkedThreadClaim>
          >();
          const trackedDelegated = new Map<ThreadId, Map<NodeId, OrchestrationV2RemoteTaskChild>>();
          const knownCaptains = new Set<ThreadId>();
          const clearedBeforeHydration = new Set<ThreadId>();
          const watchKeys = new Map<EnvironmentId, string>();
          const watchGenerations = new Map<EnvironmentId, number>();
          let hydrated = false;

          const entriesFor = (environmentId: EnvironmentId): ReadonlyArray<TrackedWatchEntry> => {
            const entries: TrackedWatchEntry[] = [];
            for (const [captainThreadId, claims] of trackedClaims) {
              for (const claim of claims) {
                if (claim.environmentId === environmentId) {
                  entries.push({ kind: "claim", entry: { captainThreadId, claim } });
                }
              }
            }
            for (const [captainThreadId, tasks] of trackedDelegated) {
              for (const [taskId, remoteChild] of tasks) {
                if (remoteChild.environmentId === environmentId) {
                  entries.push({
                    kind: "delegated",
                    entry: { captainThreadId, taskId, remoteChild },
                  });
                }
              }
            }
            return entries;
          };

          const watchBatch = Effect.fn("CaptainClaims.watchBatch")(function* (
            environmentId: EnvironmentId,
            generation: number,
            allEntries: ReadonlyArray<TrackedWatchEntry>,
            batch: ReadonlyArray<WatchBatchGroup>,
            expectedRowPins: Map<string, boolean | undefined>,
          ) {
            let backoffMs = PIN_WATCH_RETRY_INITIAL_MS;
            const sleepBackoff = Effect.gen(function* () {
              yield* Effect.sleep(Duration.millis(backoffMs));
              backoffMs = Math.min(backoffMs * 2, PIN_WATCH_RETRY_MAX_MS);
            });
            const byClaim = new Map<string, ReadonlyArray<TrackedClaimEntry>>();
            const byDelegated = new Map<string, ReadonlyArray<TrackedDelegatedEntry>>();
            const batchClaimPins = new Map<string, boolean | undefined>();
            const batchDelegatedPins = new Map<string, boolean | undefined>();
            for (const group of batch) {
              if (group.kind === "claim") {
                byClaim.set(group.claimId, group.entries);
                batchClaimPins.set(group.claimId, group.initialPinned);
              } else {
                byDelegated.set(group.key, group.entries);
                batchDelegatedPins.set(group.key, group.initialPinned);
              }
            }
            while (byClaim.size > 0 || byDelegated.size > 0) {
              const resolved = yield* Effect.result(links.resolve(environmentId));
              if (
                Result.isFailure(resolved) ||
                resolved.success.capabilities.captainClaimPins !== true
              ) {
                // Retry while entries remain tracked so upgraded peers and renewed links resume.
                yield* sleepBackoff;
                continue;
              }

              const claims = [...byClaim.values()].map(([first]) => {
                const pinned = batchClaimPins.get(first!.claim.claimId);
                return {
                  threadId: first!.claim.threadId,
                  claimId: first!.claim.claimId,
                  ...(pinned === undefined ? {} : { pinned }),
                };
              });
              const delegated = [...byDelegated.values()].map(([first]) => {
                const key = delegatedPinKey(first!.captainThreadId, first!.remoteChild.threadId);
                const pinned = batchDelegatedPins.get(key);
                return {
                  threadId: first!.remoteChild.threadId,
                  captainEnvironmentId: hereId,
                  captainThreadId: first!.captainThreadId,
                  ...(pinned === undefined ? {} : { pinned }),
                };
              });
              const watchStartedSeq = releaseSeq;
              const answer = yield* Effect.result(
                forwarding
                  .call(scope, RemoteCaptainClaimPinsTool, environmentId, {
                    claims,
                    ...(delegated.length === 0 ? {} : { delegated }),
                    timeoutMs: PIN_WATCH_TIMEOUT_MS,
                  })
                  .pipe(Effect.provideService(PeerMcpClient.KeepLinkExpiry, true)),
              );
              if (Result.isFailure(answer)) {
                yield* sleepBackoff;
                continue;
              }
              const delegatedUpdates = answer.success.delegatedUpdates ?? [];
              const lostClaims = answer.success.lostClaims ?? [];
              if (
                answer.success.updates.length === 0 &&
                delegatedUpdates.length === 0 &&
                lostClaims.length === 0
              ) {
                if (answer.success.timedOut) {
                  for (const claimId of byClaim.keys()) {
                    const failedSeq = unconfirmedCaptainReleases.get(claimId);
                    if (failedSeq !== undefined && failedSeq <= watchStartedSeq) {
                      unconfirmedCaptainReleases.delete(claimId);
                    }
                  }
                  backoffMs = PIN_WATCH_RETRY_INITIAL_MS;
                } else {
                  yield* sleepBackoff;
                }
                continue;
              }

              let anyFailed = false;
              const applyLostClaim = Effect.fnUntraced(function* (
                lostClaim: NonNullable<OrchestratorMcpCaptainClaimPinsResult["lostClaims"]>[number],
                byCaptainOverride?: boolean,
              ) {
                const targets = byClaim.get(lostClaim.claimId) ?? [];
                if (targets.length === 0) return true;
                const byCaptain =
                  byCaptainOverride === true || unconfirmedCaptainReleases.has(lostClaim.claimId);
                const remaining: TrackedClaimEntry[] = [];
                let ok = true;
                for (const target of targets) {
                  if (target.claim.threadId !== lostClaim.threadId) {
                    remaining.push(target);
                    continue;
                  }
                  const saved = yield* Effect.result(
                    record(
                      target.captainThreadId,
                      {
                        type: "remove",
                        claimId: lostClaim.claimId,
                      },
                      byCaptain ? { byCaptain: true } : {},
                    ),
                  );
                  if (Result.isFailure(saved)) {
                    ok = false;
                    remaining.push(target);
                  }
                }
                if (remaining.length === 0) {
                  unconfirmedCaptainReleases.delete(lostClaim.claimId);
                  byClaim.delete(lostClaim.claimId);
                  batchClaimPins.delete(lostClaim.claimId);
                } else {
                  byClaim.set(lostClaim.claimId, remaining);
                }
                return ok;
              });
              const deferredLostClaims = yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const appliedRows: Array<readonly [string, boolean]> = [];
                  for (const update of answer.success.updates) {
                    const failedSeq = unconfirmedCaptainReleases.get(update.claimId);
                    if (failedSeq !== undefined && failedSeq <= watchStartedSeq) {
                      unconfirmedCaptainReleases.delete(update.claimId);
                    }
                    const targets = byClaim.get(update.claimId) ?? [];
                    let appliedAll = targets.length > 0;
                    for (const target of targets) {
                      if (target.claim.threadId !== update.threadId) continue;
                      const saved = yield* Effect.result(
                        record(target.captainThreadId, {
                          type: "pin",
                          claimId: update.claimId,
                          pinned: update.pinned,
                        }),
                      );
                      if (Result.isFailure(saved)) {
                        appliedAll = false;
                        anyFailed = true;
                      } else {
                        appliedRows.push([
                          watchEntryId({ kind: "claim", entry: target }),
                          update.pinned,
                        ]);
                      }
                    }
                    if (appliedAll) {
                      batchClaimPins.set(update.claimId, update.pinned);
                    }
                  }
                  for (const update of delegatedUpdates) {
                    const key = delegatedPinKey(update.captainThreadId, update.threadId);
                    const targets = byDelegated.get(key) ?? [];
                    let appliedAll = targets.length > 0;
                    for (const target of targets) {
                      const saved = yield* Effect.result(
                        recordDelegatedPin(target.captainThreadId, target.taskId, update.pinned),
                      );
                      if (Result.isFailure(saved)) {
                        appliedAll = false;
                        anyFailed = true;
                      } else {
                        appliedRows.push([
                          watchEntryId({ kind: "delegated", entry: target }),
                          update.pinned,
                        ]);
                      }
                    }
                    if (appliedAll) {
                      batchDelegatedPins.set(key, update.pinned);
                    }
                  }
                  const pendingLost: Array<{
                    readonly lostClaim: NonNullable<
                      OrchestratorMcpCaptainClaimPinsResult["lostClaims"]
                    >[number];
                    readonly done: Deferred.Deferred<{
                      readonly removed: boolean;
                      readonly byCaptain: boolean;
                    }>;
                  }> = [];
                  for (const lostClaim of lostClaims) {
                    const pending = pendingGiveBacks.get(lostClaim.claimId);
                    if (pending !== undefined) {
                      pendingLost.push({ lostClaim, done: pending.done });
                      continue;
                    }
                    if (!(yield* applyLostClaim(lostClaim))) anyFailed = true;
                  }
                  if (
                    appliedRows.length > 0 &&
                    watchGenerations.get(environmentId) === generation
                  ) {
                    for (const [id, pinned] of appliedRows) {
                      expectedRowPins.set(id, pinned);
                    }
                    watchKeys.set(environmentId, formatWatchKey(allEntries, expectedRowPins));
                  }
                  return pendingLost;
                }),
              );
              if (deferredLostClaims.length > 0) {
                yield* Effect.forEach(
                  deferredLostClaims,
                  ({ lostClaim, done }) =>
                    Deferred.await(done).pipe(
                      Effect.flatMap(({ removed, byCaptain }) => {
                        if (removed) {
                          unconfirmedCaptainReleases.delete(lostClaim.claimId);
                          byClaim.delete(lostClaim.claimId);
                          batchClaimPins.delete(lostClaim.claimId);
                          return Effect.void;
                        }
                        return Effect.uninterruptible(
                          Effect.suspend(() =>
                            pendingGiveBacks.has(lostClaim.claimId)
                              ? Effect.void
                              : applyLostClaim(lostClaim, byCaptain).pipe(
                                  Effect.tap((ok) =>
                                    Effect.sync(() => {
                                      if (!ok) anyFailed = true;
                                    }),
                                  ),
                                ),
                          ),
                        );
                      }),
                    ),
                  { concurrency: "unbounded", discard: true },
                );
              }
              if (anyFailed) {
                yield* sleepBackoff;
              } else {
                backoffMs = PIN_WATCH_RETRY_INITIAL_MS;
              }
            }
          });

          const syncEnvironment = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
            const entries = entriesFor(environmentId);
            if (entries.length === 0) {
              watchKeys.delete(environmentId);
              watchGenerations.delete(environmentId);
              yield* FiberMap.remove(watchers, environmentId);
              return;
            }
            const nextKey = formatWatchKey(entries);
            if (watchKeys.get(environmentId) === nextKey) return;
            watchKeys.set(environmentId, nextKey);
            const generation = (watchGenerations.get(environmentId) ?? 0) + 1;
            watchGenerations.set(environmentId, generation);
            const expectedRowPins = new Map<string, boolean | undefined>();
            const claimGroups = new Map<string, TrackedClaimEntry[]>();
            const delegatedGroups = new Map<string, TrackedDelegatedEntry[]>();
            for (const item of entries) {
              expectedRowPins.set(
                watchEntryId(item),
                item.kind === "claim" ? item.entry.claim.pinned : item.entry.remoteChild.pinned,
              );
              if (item.kind === "claim") {
                const list = claimGroups.get(item.entry.claim.claimId) ?? [];
                list.push(item.entry);
                claimGroups.set(item.entry.claim.claimId, list);
              } else {
                const key = delegatedPinKey(
                  item.entry.captainThreadId,
                  item.entry.remoteChild.threadId,
                );
                const list = delegatedGroups.get(key) ?? [];
                list.push(item.entry);
                delegatedGroups.set(key, list);
              }
            }
            const groups: WatchBatchGroup[] = [
              ...[...claimGroups.entries()].map(([claimId, groupEntries]) => ({
                kind: "claim" as const,
                claimId,
                entries: groupEntries,
                initialPinned: foldKnownPin(groupEntries.map((item) => item.claim.pinned)),
              })),
              ...[...delegatedGroups.entries()].map(([key, groupEntries]) => ({
                kind: "delegated" as const,
                key,
                entries: groupEntries,
                initialPinned: foldKnownPin(groupEntries.map((item) => item.remoteChild.pinned)),
              })),
            ];
            const batches = Arr.chunksOf(groups, MAX_CAPTAIN_CLAIM_PIN_WATCH_CLAIMS);
            yield* FiberMap.run(
              watchers,
              environmentId,
              Effect.forEach(
                batches,
                (batch) => watchBatch(environmentId, generation, entries, batch, expectedRowPins),
                { concurrency: "unbounded", discard: true },
              ).pipe(Effect.ignoreCause({ log: true })),
            );
          });

          const setTrackedClaims = Effect.fnUntraced(function* (
            captainThreadId: ThreadId,
            claims: ReadonlyArray<OrchestrationV2LinkedThreadClaim>,
            clearDelegated = false,
          ) {
            const affected = new Set<EnvironmentId>();
            for (const previous of trackedClaims.get(captainThreadId) ?? []) {
              affected.add(previous.environmentId);
            }
            for (const next of claims) affected.add(next.environmentId);
            if (clearDelegated) {
              for (const previous of trackedClaims.get(captainThreadId) ?? []) {
                unconfirmedCaptainReleases.delete(previous.claimId);
              }
              for (const previous of trackedDelegated.get(captainThreadId)?.values() ?? []) {
                affected.add(previous.environmentId);
              }
              trackedDelegated.delete(captainThreadId);
            }
            if (claims.length === 0) {
              if (hydrated) trackedClaims.delete(captainThreadId);
              else trackedClaims.set(captainThreadId, []);
            } else {
              trackedClaims.set(captainThreadId, claims);
            }
            for (const environmentId of affected) {
              yield* syncEnvironment(environmentId);
            }
          });

          const setTrackedDelegated = Effect.fnUntraced(function* (
            captainThreadId: ThreadId,
            taskId: NodeId,
            remoteChild: OrchestrationV2RemoteTaskChild,
          ) {
            const affected = new Set<EnvironmentId>([remoteChild.environmentId]);
            let tasks = trackedDelegated.get(captainThreadId);
            if (tasks === undefined) {
              tasks = new Map();
              trackedDelegated.set(captainThreadId, tasks);
            }
            const previous = tasks.get(taskId);
            if (previous !== undefined) affected.add(previous.environmentId);
            tasks.set(taskId, remoteChild);
            for (const environmentId of affected) {
              yield* syncEnvironment(environmentId);
            }
          });

          const hydrateDelegated = Effect.fnUntraced(function* (captainThreadId: ThreadId) {
            const children = yield* projections
              .listCaptainRemoteChildren(captainThreadId)
              .pipe(Effect.orElseSucceed(() => []));
            const affected = new Set<EnvironmentId>();
            for (const child of children) {
              let tasks = trackedDelegated.get(captainThreadId);
              if (tasks === undefined) {
                tasks = new Map();
                trackedDelegated.set(captainThreadId, tasks);
              }
              if (tasks.has(child.taskId)) continue;
              tasks.set(child.taskId, child.remoteChild);
              affected.add(child.remoteChild.environmentId);
            }
            return affected;
          });

          const handleThread = Effect.fnUntraced(function* (
            threadId: ThreadId,
            payload: OrchestrationV2AppThread,
            canRelease: boolean,
          ) {
            if (canRelease && !isCaptainHere(payload)) {
              knownCaptains.delete(threadId);
              if (!hydrated) clearedBeforeHydration.add(threadId);
              yield* setTrackedClaims(threadId, [], true);
              yield* Effect.forEach(
                payload.linkedThreads ?? [],
                (linked) =>
                  release(linked).pipe(
                    Effect.andThen(lost(threadId, linked.claimId)),
                    Effect.ignoreCause({ log: true }),
                  ),
                { discard: true },
              );
              return;
            }
            if (!isCaptainHere(payload) || payload.deletedAt !== null) {
              knownCaptains.delete(threadId);
              if (!hydrated) clearedBeforeHydration.add(threadId);
              if (trackedClaims.has(threadId) || trackedDelegated.has(threadId)) {
                yield* setTrackedClaims(threadId, [], true);
              }
              return;
            }
            const becameCaptain = !knownCaptains.has(threadId);
            knownCaptains.add(threadId);
            if (becameCaptain && !hydrated) clearedBeforeHydration.delete(threadId);
            const affected = becameCaptain
              ? yield* hydrateDelegated(threadId)
              : new Set<EnvironmentId>();
            const nextClaims = payload.linkedThreads ?? [];
            if (nextClaims.length > 0 || trackedClaims.has(threadId)) {
              yield* setTrackedClaims(threadId, nextClaims);
            }
            for (const environmentId of affected) {
              yield* syncEnvironment(environmentId);
            }
          });

          const handleSubagent = Effect.fnUntraced(function* (
            threadId: ThreadId,
            payload: OrchestrationV2Subagent,
          ) {
            if (
              payload.origin !== "app_owned" ||
              payload.remoteChild === undefined ||
              payload.remoteChild.claimId !== undefined
            ) {
              return;
            }
            const affected = new Set<EnvironmentId>();
            if (!knownCaptains.has(threadId)) {
              if (!hydrated && clearedBeforeHydration.has(threadId)) return;
              const shell = yield* threads
                .getThreadShell(threadId)
                .pipe(Effect.orElseSucceed(() => null));
              if (shell === null || shell.deletedAt !== null || !isCaptainHere(shell)) return;
              knownCaptains.add(threadId);
              for (const environmentId of yield* hydrateDelegated(threadId)) {
                affected.add(environmentId);
              }
            }
            yield* setTrackedDelegated(threadId, payload.id, payload.remoteChild);
            for (const environmentId of affected) {
              yield* syncEnvironment(environmentId);
            }
          });

          const ready = yield* Deferred.make<void>();
          // One commit-ordered lifecycle stream prevents cross-event reordering and catches thread.deleted.
          const events = threads.streamStoredEventsFrom({
            reactor: "lifecycle",
            liveOnly: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
          });
          const consumer = yield* Effect.forkScoped(
            Stream.runForEach(events, ({ event }) => {
              if (
                event.type === "thread.tool-overrides-updated" ||
                event.type === "thread.metadata-updated"
              ) {
                return handleThread(event.threadId, event.payload, true);
              }
              if (event.type === "thread.tags-updated" || event.type === "thread.deleted") {
                return handleThread(event.threadId, event.payload, false);
              }
              if (event.type === "subagent.updated") {
                return handleSubagent(event.threadId, event.payload);
              }
              return Effect.void;
            }).pipe(Effect.ignoreCause({ log: true })),
          );

          yield* Deferred.await(ready);

          const [initialClaims, initialDelegated] = yield* Effect.all(
            [
              projections.listCaptainsWithLinkedThreads.pipe(Effect.orElseSucceed(() => [])),
              projections.listCaptainsWithRemoteChildren.pipe(Effect.orElseSucceed(() => [])),
            ],
            { concurrency: "unbounded" },
          );
          const initialEnvs = new Set<EnvironmentId>();
          for (const captain of initialClaims) {
            if (clearedBeforeHydration.has(captain.threadId)) continue;
            knownCaptains.add(captain.threadId);
            if (trackedClaims.has(captain.threadId)) continue;
            trackedClaims.set(captain.threadId, captain.linkedThreads);
            for (const claim of captain.linkedThreads) initialEnvs.add(claim.environmentId);
          }
          for (const child of initialDelegated) {
            if (clearedBeforeHydration.has(child.captainThreadId)) continue;
            knownCaptains.add(child.captainThreadId);
            let tasks = trackedDelegated.get(child.captainThreadId);
            if (tasks === undefined) {
              tasks = new Map();
              trackedDelegated.set(child.captainThreadId, tasks);
            }
            if (tasks.has(child.taskId)) continue;
            tasks.set(child.taskId, child.remoteChild);
            initialEnvs.add(child.remoteChild.environmentId);
          }
          hydrated = true;
          clearedBeforeHydration.clear();
          for (const [threadId, claims] of trackedClaims) {
            if (claims.length === 0) trackedClaims.delete(threadId);
          }
          for (const environmentId of initialEnvs) {
            yield* syncEnvironment(environmentId);
          }

          yield* Fiber.join(consumer);
        }),
      ).pipe(Effect.ignoreCause({ log: true })),
    );

  return CaptainClaims.of({
    move: Effect.fn("CaptainClaims.move")((input) =>
      input.move === "take" ? take(input) : giveBack(input),
    ),
    claim,
    watchPins,
    lost,
    start,
  });
});

export const layer = Layer.effect(CaptainClaims, make);
