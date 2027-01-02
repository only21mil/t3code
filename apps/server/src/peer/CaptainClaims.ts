import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2LinkedThreadClaim,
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

/** Delay before rechecking a peer without `captainClaimPins` or a usable link; tests override it. */
export const PinWatchLongRetryDelay = Context.Reference<Duration.Duration>(
  "t3/peer/CaptainClaims/PinWatchLongRetryDelay",
  { defaultValue: () => Duration.minutes(5) },
);

interface TrackedClaimEntry {
  readonly captainThreadId: ThreadId;
  readonly claim: OrchestrationV2LinkedThreadClaim;
}

const claimWatchKey = (
  entries: ReadonlyArray<TrackedClaimEntry>,
  pins?: ReadonlyMap<string, boolean | undefined>,
): string =>
  entries
    .map(({ captainThreadId, claim }) => {
      const pinned =
        pins !== undefined && pins.has(claim.claimId) ? pins.get(claim.claimId) : claim.pinned;
      return `${captainThreadId}:${claim.claimId}:${claim.threadId}:${pinned === undefined ? "u" : pinned ? "1" : "0"}`;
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
  const longRetryDelay = yield* PinWatchLongRetryDelay;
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
    const released = yield* Effect.result(Effect.mapError(release(claim), remoteMoveError));
    // Its machine still has the thread as taken. Without the row here neither machine would list
    // it, so the row stays for another try. Without a link, the user's client asks there itself.
    if (
      Result.isFailure(released) &&
      (byCaptain === true || released.failure.reason === "unreachable")
    ) {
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
    return { settled: Result.isSuccess(released) };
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
      const unique = new Map<string, OrchestratorMcpCaptainClaimPinsInput["claims"][number]>();
      for (const candidate of input.claims) {
        if (!unique.has(candidate.claimId)) unique.set(candidate.claimId, candidate);
      }
      const watched = [...unique.values()];
      if (watched.length === 0) return { updates: [], timedOut: false };
      const watchedThreadIds = new Set(watched.map((candidate) => candidate.threadId));

      const readUpdates = Effect.gen(function* () {
        const updates: Array<OrchestratorMcpCaptainClaimPinsResult["updates"][number]> = [];
        for (const candidate of watched) {
          const shell = yield* threads
            .getThreadShell(candidate.threadId)
            .pipe(Effect.mapError(unavailable));
          if (shell === null || shell.deletedAt !== null) continue;
          if (shell.delegatedFrom?.claimId !== candidate.claimId) continue;
          const allowed = yield* Effect.isSuccess(
            assertSameLink({ scope: caller.scope, caller: undefined }, shell).pipe(
              Effect.andThen(assertTargetWithinLimits(caller.limits, shell, caller.scope.client)),
            ),
          );
          if (!allowed) continue;
          const livePinned = shell.pinnedAt != null;
          if (livePinned !== candidate.pinned) {
            updates.push({
              threadId: candidate.threadId,
              claimId: candidate.claimId,
              pinned: livePinned,
            });
          }
        }
        return updates;
      });

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const readyPinned = yield* Deferred.make<void>();
          const readyUnpinned = yield* Deferred.make<void>();
          const readySettled = yield* Deferred.make<void>();
          const pinEvents = Stream.mergeAll(
            [
              threads.streamStoredEventsFrom({
                eventType: "thread.pinned",
                liveOnly: Deferred.succeed(readyPinned, undefined).pipe(Effect.asVoid),
              }),
              threads.streamStoredEventsFrom({
                eventType: "thread.unpinned",
                liveOnly: Deferred.succeed(readyUnpinned, undefined).pipe(Effect.asVoid),
              }),
              // Settling a pinned thread clears pinnedAt without emitting thread.unpinned.
              threads.streamStoredEventsFrom({
                eventType: "thread.settled",
                liveOnly: Deferred.succeed(readySettled, undefined).pipe(Effect.asVoid),
              }),
            ],
            { concurrency: "unbounded" },
          );
          const waiter = yield* Effect.forkScoped(
            pinEvents.pipe(
              Stream.filter(({ event }) => watchedThreadIds.has(event.threadId)),
              Stream.mapEffect(() => readUpdates),
              Stream.filter((updates) => updates.length > 0),
              Stream.runHead,
              Effect.map(Option.getOrUndefined),
              Effect.mapError(unavailable),
            ),
          );
          yield* Deferred.await(readyPinned);
          yield* Deferred.await(readyUnpinned);
          yield* Deferred.await(readySettled);
          const initial = yield* readUpdates;
          if (initial.length > 0) return { updates: initial, timedOut: false };
          const timeoutMs = Math.min(
            PIN_WATCH_MAX_TIMEOUT_MS,
            Math.max(1, input.timeoutMs ?? PIN_WATCH_TIMEOUT_MS),
          );
          const changed = yield* Fiber.join(waiter).pipe(
            Effect.timeoutOption(Duration.millis(timeoutMs)),
          );
          return Option.isSome(changed) && changed.value !== undefined
            ? { updates: changed.value, timedOut: false }
            : { updates: [], timedOut: true };
        }),
      );
    },
  );

  const lost: CaptainClaims["Service"]["lost"] = (captainThreadId, claimId) =>
    record(captainThreadId, { type: "remove", claimId }).pipe(Effect.ignoreCause({ log: true }));

  // A thread this misses shows in the user's list again, where they can remove it themselves.
  const start: CaptainClaims["Service"]["start"] = () =>
    forkParked(
      Effect.scoped(
        Effect.gen(function* () {
          const watchers = yield* FiberMap.make<EnvironmentId>();
          const tracked = new Map<ThreadId, ReadonlyArray<OrchestrationV2LinkedThreadClaim>>();
          const watchKeys = new Map<EnvironmentId, string>();
          let hydrated = false;

          const entriesFor = (environmentId: EnvironmentId): ReadonlyArray<TrackedClaimEntry> => {
            const entries: TrackedClaimEntry[] = [];
            for (const [captainThreadId, claims] of tracked) {
              for (const claim of claims) {
                if (claim.environmentId === environmentId) entries.push({ captainThreadId, claim });
              }
            }
            return entries;
          };

          const watchBatch = Effect.fn("CaptainClaims.watchBatch")(function* (
            environmentId: EnvironmentId,
            allEntries: ReadonlyArray<TrackedClaimEntry>,
            batch: ReadonlyArray<TrackedClaimEntry>,
            currentPins: Map<string, boolean | undefined>,
          ) {
            let backoffMs = PIN_WATCH_RETRY_INITIAL_MS;
            const byClaim = new Map<string, TrackedClaimEntry[]>();
            for (const entry of batch) {
              const list = byClaim.get(entry.claim.claimId) ?? [];
              list.push(entry);
              byClaim.set(entry.claim.claimId, list);
            }
            while (true) {
              const resolved = yield* Effect.result(links.resolve(environmentId));
              if (Result.isFailure(resolved)) {
                const reason = resolved.failure.reason;
                if (
                  reason === "unknown_link" ||
                  reason === "expired" ||
                  reason === "pairing_rejected" ||
                  reason === "disabled"
                ) {
                  yield* Effect.sleep(longRetryDelay);
                  continue;
                }
                yield* Effect.sleep(Duration.millis(backoffMs));
                backoffMs = Math.min(backoffMs * 2, PIN_WATCH_RETRY_MAX_MS);
                continue;
              }
              if (resolved.success.capabilities.captainClaimPins !== true) {
                yield* Effect.sleep(longRetryDelay);
                continue;
              }

              const claims = [...byClaim.values()].map(([first]) => {
                const pinned = currentPins.get(first!.claim.claimId);
                return {
                  threadId: first!.claim.threadId,
                  claimId: first!.claim.claimId,
                  ...(pinned === undefined ? {} : { pinned }),
                };
              });
              const answer = yield* Effect.result(
                forwarding
                  .call(scope, RemoteCaptainClaimPinsTool, environmentId, {
                    claims,
                    timeoutMs: PIN_WATCH_TIMEOUT_MS,
                  })
                  .pipe(Effect.provideService(PeerMcpClient.KeepLinkExpiry, true)),
              );
              if (Result.isFailure(answer)) {
                if (
                  answer.failure.code === "capability_denied" ||
                  answer.failure.code === "invalid_request"
                ) {
                  yield* Effect.sleep(longRetryDelay);
                  continue;
                }
                yield* Effect.sleep(Duration.millis(backoffMs));
                backoffMs = Math.min(backoffMs * 2, PIN_WATCH_RETRY_MAX_MS);
                continue;
              }
              if (answer.success.updates.length === 0) {
                backoffMs = PIN_WATCH_RETRY_INITIAL_MS;
                continue;
              }

              const persistedAll = yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const beforeKey = claimWatchKey(allEntries, currentPins);
                  let anyApplied = false;
                  let allUpdatesApplied = true;
                  for (const update of answer.success.updates) {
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
                      } else {
                        anyApplied = true;
                      }
                    }
                    if (appliedAll) {
                      currentPins.set(update.claimId, update.pinned);
                    } else {
                      allUpdatesApplied = false;
                    }
                  }
                  if (anyApplied && watchKeys.get(environmentId) === beforeKey) {
                    watchKeys.set(environmentId, claimWatchKey(allEntries, currentPins));
                  }
                  return allUpdatesApplied;
                }),
              );
              if (persistedAll) {
                backoffMs = PIN_WATCH_RETRY_INITIAL_MS;
              } else {
                yield* Effect.sleep(Duration.millis(backoffMs));
                backoffMs = Math.min(backoffMs * 2, PIN_WATCH_RETRY_MAX_MS);
              }
            }
          });

          const syncEnvironment = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
            const entries = entriesFor(environmentId);
            if (entries.length === 0) {
              watchKeys.delete(environmentId);
              yield* FiberMap.remove(watchers, environmentId);
              return;
            }
            const nextKey = claimWatchKey(entries);
            if (watchKeys.get(environmentId) === nextKey) return;
            watchKeys.set(environmentId, nextKey);
            const currentPins = new Map<string, boolean | undefined>(
              entries.map((entry) => [entry.claim.claimId, entry.claim.pinned]),
            );
            const batches = Arr.chunksOf(entries, MAX_CAPTAIN_CLAIM_PIN_WATCH_CLAIMS);
            yield* FiberMap.run(
              watchers,
              environmentId,
              Effect.forEach(
                batches,
                (batch) => watchBatch(environmentId, entries, batch, currentPins),
                { concurrency: "unbounded", discard: true },
              ).pipe(Effect.ignoreCause({ log: true })),
            );
          });

          const setTracked = Effect.fnUntraced(function* (
            captainThreadId: ThreadId,
            claims: ReadonlyArray<OrchestrationV2LinkedThreadClaim>,
          ) {
            const affected = new Set<EnvironmentId>();
            for (const previous of tracked.get(captainThreadId) ?? []) {
              affected.add(previous.environmentId);
            }
            for (const next of claims) affected.add(next.environmentId);
            if (claims.length === 0) {
              if (hydrated) tracked.delete(captainThreadId);
              else tracked.set(captainThreadId, []);
            } else {
              tracked.set(captainThreadId, claims);
            }
            for (const environmentId of affected) {
              yield* syncEnvironment(environmentId);
            }
          });

          const handleThread = Effect.fnUntraced(function* (
            threadId: ThreadId,
            payload: OrchestrationV2AppThread,
            canRelease: boolean,
          ) {
            if (canRelease && !isCaptainHere(payload)) {
              yield* setTracked(threadId, []);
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
              if (tracked.has(threadId)) yield* setTracked(threadId, []);
              return;
            }
            const nextClaims = payload.linkedThreads ?? [];
            if (nextClaims.length === 0 && !tracked.has(threadId)) return;
            yield* setTracked(threadId, nextClaims);
          });

          const readyTags = yield* Deferred.make<void>();
          const readyOverrides = yield* Deferred.make<void>();
          const readyMetadata = yield* Deferred.make<void>();
          const readyDeleted = yield* Deferred.make<void>();
          const events = Stream.mergeAll(
            [
              threads.streamStoredEventsFrom({
                eventType: "thread.tags-updated",
                liveOnly: Deferred.succeed(readyTags, undefined).pipe(Effect.asVoid),
              }),
              threads.streamStoredEventsFrom({
                eventType: "thread.tool-overrides-updated",
                liveOnly: Deferred.succeed(readyOverrides, undefined).pipe(Effect.asVoid),
              }),
              threads.streamStoredEventsFrom({
                eventType: "thread.metadata-updated",
                liveOnly: Deferred.succeed(readyMetadata, undefined).pipe(Effect.asVoid),
              }),
              threads.streamStoredEventsFrom({
                eventType: "thread.deleted",
                liveOnly: Deferred.succeed(readyDeleted, undefined).pipe(Effect.asVoid),
              }),
            ],
            { concurrency: "unbounded" },
          );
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
              return Effect.void;
            }).pipe(Effect.ignoreCause({ log: true })),
          );
          const linkChanges = yield* links.subscribeLinkChanges;
          yield* Effect.forkScoped(
            Stream.runForEach(linkChanges, (environmentId) =>
              Effect.suspend(() => {
                if (entriesFor(environmentId).length === 0) return Effect.void;
                watchKeys.delete(environmentId);
                return syncEnvironment(environmentId);
              }),
            ).pipe(Effect.ignoreCause({ log: true })),
          );

          yield* Deferred.await(readyTags);
          yield* Deferred.await(readyOverrides);
          yield* Deferred.await(readyMetadata);
          yield* Deferred.await(readyDeleted);

          const initial = yield* projections.listCaptainsWithLinkedThreads.pipe(
            Effect.orElseSucceed(() => []),
          );
          const initialEnvs = new Set<EnvironmentId>();
          for (const captain of initial) {
            if (tracked.has(captain.threadId)) continue;
            tracked.set(captain.threadId, captain.linkedThreads);
            for (const claim of captain.linkedThreads) initialEnvs.add(claim.environmentId);
          }
          hydrated = true;
          for (const [threadId, claims] of tracked) {
            if (claims.length === 0) tracked.delete(threadId);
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
