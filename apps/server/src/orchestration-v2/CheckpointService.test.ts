import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2CheckpointScope } from "@t3tools/contracts/orchestrationV2";
import {
  VcsCheckpointSizeLimitError,
  VcsProcessExitError,
  VcsProcessTimeoutError,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts/vcs";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointService from "./CheckpointService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  checkpointStoreTestLayer,
  makeCheckpointScope,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";

const NOW = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");

const scopeFor = (
  name: string,
  cwd: string,
  overrides: Partial<OrchestrationV2CheckpointScope> = {},
): OrchestrationV2CheckpointScope =>
  makeCheckpointScope(
    ThreadId.make(`thread:${name}`),
    CheckpointScopeId.make(`checkpoint-scope:${name}`),
    NOW,
    {
      runId: RunId.make(`run:${name}:1`),
      nodeId: NodeId.make(`node:${name}:1`),
      providerThreadId: ProviderThreadId.make(`provider-thread:${name}`),
      cwd,
      ...overrides,
    },
  );

const layerNoTrackedFolders = Layer.merge(NodeServices.layer, workspaceFoldersTestLayer());

it.effect(
  "skips unsupported baseline and turn checkpoints without swallowing capture failures",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("capture-failure", "/repo/ignored");
      for (const captureError of [
        new VcsProcessTimeoutError({
          operation: "test.capture",
          command: "git",
          cwd: scope.cwd,
          timeoutMs: 30000,
        }),
        new VcsUnsupportedOperationError({
          operation: "test.capture",
          kind: "git",
          detail: "The workspace directory is ignored by its Git repository.",
        }),
      ]) {
        const layerTest = CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              layerNoTrackedFolders,
              checkpointStoreTestLayer({
                isGitRepository: () => Effect.succeed(true),
                hasCheckpointRef: () => Effect.succeed(false),
                captureCheckpoint: () => Effect.fail(captureError),
              }),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layer),
        );
        yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointService.CheckpointServiceV2;
          const baseline = yield* Effect.result(
            checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 }),
          );
          const checkpoint = yield* checkpoints.capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          });

          assert.deepEqual(
            { baseline: baseline._tag, turn: checkpoint.status, files: checkpoint.files },
            captureError._tag === "VcsUnsupportedOperationError"
              ? { baseline: "Success", turn: "missing", files: [] }
              : { baseline: "Failure", turn: "error", files: [] },
          );
          if (baseline._tag === "Failure") {
            assert.strictEqual(baseline.failure.cause, captureError);
          } else {
            const materialized = yield* checkpoints.materializeBaselineCheckpoint({
              scope,
              ordinalWithinScope: 0,
              nodeId: scope.nodeId,
              capturedAt: scope.createdAt,
            });
            assert.strictEqual(materialized.status, "missing");
          }
        }).pipe(Effect.provide(layerTest));
      }
    }),
);

it.effect(
  "after a turn over the size limit, turns start without a snapshot and files still rewind",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("oversized", "/repo/oversized");
      const repository = scopeFor("oversized-repository", "/repo/oversized/tracked", {
        kind: "manual",
        ordinalWithinParent: 1,
        advancesAppRunCount: false,
      });
      const oversized = yield* Ref.make(true);
      const cleanHead = yield* Ref.make<string | null>(null);
      const captures = yield* Ref.make<ReadonlyArray<string>>([]);
      const headRefs = new Set<string>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            workspaceFoldersTestLayer({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    { name: "fresh", path: "/repo/oversized/fresh", isGitRepository: true },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            checkpointStoreTestLayer({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: ({ checkpointRef }) =>
                Effect.succeed(checkpointRef.endsWith("/0") || headRefs.has(checkpointRef)),
              resolveCleanHead: () => Ref.get(cleanHead),
              copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
              captureHeadCheckpoint: ({ checkpointRef }) =>
                Effect.sync(() => {
                  headRefs.add(checkpointRef);
                }),
              markCheckpointScope: ({ markRef }) =>
                Effect.sync(() => {
                  headRefs.add(markRef);
                }),
              saveIndex: () => Effect.succeed(Effect.void),
              restoreCheckpoint: () => Effect.succeed(true),
              deleteCheckpointRefs: () => Effect.void,
              captureCheckpoint: ({ cwd, checkpointRef, anySize }) =>
                Effect.gen(function* () {
                  const name = checkpointRef.slice(checkpointRef.lastIndexOf("/") + 1);
                  yield* Ref.update(captures, (seen) => [...seen, name]);
                  if ((yield* Ref.get(oversized)) && !anySize) {
                    return yield* new VcsCheckpointSizeLimitError({
                      operation: "test.capture",
                      cwd,
                      limit: 1,
                      observed: 2,
                    });
                  }
                  return null;
                }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );
      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const endTurn = (ordinal: number) =>
          checkpoints.capture({
            scope,
            ordinalWithinScope: ordinal,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: ordinal,
            capturedAt: scope.createdAt,
          });

        assert.strictEqual((yield* endTurn(1)).status, "error");
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 1 });
        assert.deepEqual(yield* Ref.get(captures), ["1"]);

        const start = yield* checkpoints.materializeBaselineCheckpoint({
          scope,
          ordinalWithinScope: 0,
          nodeId: scope.nodeId,
          capturedAt: scope.createdAt,
        });
        yield* checkpoints.restore({ targets: [{ scope, checkpoint: start }], scopes: [scope] });
        assert.deepEqual(yield* Ref.get(captures), ["1", "pre-rewind"]);

        // A tracked repository's next turn is recorded even when it ends clean, or a rewind past it
        // would take a later turn's start for the state before it.
        let hitSizeLimit = false;
        const endRepositoryTurn = (
          ordinalWithinScope: number,
          scope = repository,
          baselineRecorded = true,
        ) =>
          checkpoints
            .captureRepository({
              scope,
              runId: repository.runId!,
              nodeId: repository.nodeId!,
              ordinalWithinScope,
              capturedAt: repository.createdAt,
              baselineCapturedAt: repository.createdAt,
              baselineRecorded,
            })
            .pipe(
              Effect.tap((recorded) =>
                Effect.gen(function* () {
                  hitSizeLimit = Option.isSome(recorded)
                    ? yield* checkpoints.hitSizeLimit(recorded.value.checkpoint)
                    : false;
                }),
              ),
              Effect.map(Option.map(({ checkpoint }) => checkpoint.status)),
            );
        assert.deepEqual(yield* endRepositoryTurn(2), Option.some("error"));
        yield* Ref.set(cleanHead, "committed");
        assert.deepEqual(yield* endRepositoryTurn(3), Option.some("ready"));

        // So is one whose first refusal in this process came at turn start, as after a restart.
        const thread = { projectId: ProjectId.make("project:oversized"), worktreePath: null };
        const [fresh] = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        yield* Ref.set(cleanHead, null);
        // The thread's own folder is refused as well, which fails the call.
        yield* Effect.flip(checkpoints.captureBaseline({ scope, ordinalWithinScope: 3, thread }));
        yield* Ref.set(cleanHead, "committed");
        assert.deepEqual(yield* endRepositoryTurn(4, fresh, false), Option.some("ready"));
        // The capture runs again when its events did not commit, and must record the turn again.
        assert.deepEqual(yield* endRepositoryTurn(4, fresh, false), Option.some("ready"));
        assert.isTrue(hitSizeLimit);
        // A turn whose start fit has no such mark.
        assert.deepEqual(yield* endRepositoryTurn(6, fresh, false), Option.none());

        // Turn 8 became a steer and left no record, so turn 9 has only its own mark: its start was
        // not tried again after turn 7 was refused.
        yield* Ref.set(cleanHead, null);
        assert.deepEqual(yield* endRepositoryTurn(7, fresh, false), Option.some("error"));
        yield* Ref.set(captures, []);
        yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 8, thread })
          .pipe(Effect.ignore);
        // Only the thread's own folder tries.
        assert.deepEqual(yield* Ref.get(captures), ["8"]);
        yield* Ref.set(cleanHead, "committed");
        for (const _attempt of ["first", "again"]) {
          assert.deepEqual(yield* endRepositoryTurn(9, fresh, false), Option.some("ready"));
        }

        // After a restart a large file can also run out the baseline's time before its size is
        // known, which leaves only the refused turn's record to go by.
        const restarted = {
          ...repository,
          id: CheckpointScopeId.make("checkpoint-scope:restarted"),
        };
        assert.deepEqual(yield* endRepositoryTurn(3, restarted), Option.some("ready"));
        yield* Ref.set(captures, []);

        // Snapshots at turn start return once a turn fits again.
        yield* Ref.set(oversized, false);
        assert.strictEqual((yield* endTurn(2)).status, "ready");
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 3 });
        assert.deepEqual(yield* Ref.get(captures), ["2", "3"]);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect("a failed background preparation can retry only after a checkpoint succeeds", () =>
  Effect.gen(function* () {
    const cwd = "/repo/slow";
    const timeout = new VcsProcessTimeoutError({
      operation: "test.capture",
      command: "git",
      cwd,
      timeoutMs: 30_000,
    });
    const attempts = yield* Ref.make(0);
    const tooLarge = new VcsCheckpointSizeLimitError({
      operation: "test.capture",
      cwd,
      limit: 1,
      observed: 2,
    });
    const prepare = Ref.updateAndGet(attempts, (n) => n + 1).pipe(
      Effect.flatMap((attempt) => Effect.fail(attempt === 2 ? tooLarge : timeout)),
    );
    let canStage = false;
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            captureCheckpoint: ({ onStagingTimeout }) => {
              if (canStage) return Effect.succeed(null);
              onStagingTimeout?.(prepare);
              return Effect.fail(timeout);
            },
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const rootNodeId = NodeId.make("node:slow");
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("thread:slow"),
        runId: RunId.make("run:slow"),
        rootNodeId,
        providerThreadId: ProviderThreadId.make("provider-thread:slow"),
        cwd,
        createdAt: yield* DateTime.now,
      });
      const capture = (ordinal: number, from = scope) =>
        checkpoints.capture({
          scope: from,
          runId: scope.runId,
          nodeId: rootNodeId,
          ordinalWithinScope: ordinal,
          appRunOrdinal: ordinal,
          capturedAt: scope.createdAt,
        });

      assert.strictEqual((yield* capture(1)).status, "error");
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* Ref.get(attempts), 1);
      const timedOut = yield* capture(2);
      assert.strictEqual(timedOut.status, "error");
      assert.isFalse(yield* checkpoints.hitSizeLimit(timedOut));
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 1);

      canStage = true;
      assert.strictEqual((yield* capture(3)).status, "ready");
      canStage = false;
      assert.strictEqual((yield* capture(4)).status, "error");
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 2);

      // Only the preparation got to measure the folder, so its refusal explains the next timeout.
      const explained = yield* capture(5);
      assert.strictEqual(explained.status, "error");
      assert.isTrue(yield* checkpoints.hitSizeLimit(explained));
      assert.strictEqual(yield* Ref.get(attempts), 2);
      // Another thread in the folder may save its first checkpoint at any size, so it tries itself.
      const other = scopeFor("slow-other", cwd);
      const first = yield* capture(1, other);
      assert.strictEqual(first.status, "error");
      yield* TestClock.adjust(0);
      assert.isFalse(yield* checkpoints.hitSizeLimit(first));
      assert.strictEqual(yield* Ref.get(attempts), 3);
      canStage = true;
      const saved = yield* capture(6);
      assert.strictEqual(saved.status, "ready");
      assert.isFalse(yield* checkpoints.hitSizeLimit(saved));
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "bounds a slow baseline snapshot but waits for an in-flight capture of the same ref",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("slow-baseline", "/repo/slow");
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const snapshots = yield* Ref.make(0);
      const firstSnapshotStarted = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerNoTrackedFolders,
            checkpointStoreTestLayer({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              captureCheckpoint: ({ checkpointRef }) =>
                Effect.gen(function* () {
                  yield* Ref.update(snapshots, (count) => count + 1);
                  yield* Deferred.succeed(firstSnapshotStarted, undefined);
                  yield* Effect.sleep("10 seconds");
                  yield* Ref.update(refs, (current) => new Set([...current, checkpointRef]));
                  return null;
                }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        // A stopped run's post-turn capture writes the next run's baseline ref while holding the lock.
        const postTurn = yield* checkpoints
          .capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(firstSnapshotStarted);
        const waitingBaseline = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 1 })
          .pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual((yield* Fiber.join(postTurn)).status, "ready");
        assert.strictEqual((yield* Fiber.join(waitingBaseline))._tag, "Success");

        for (const ordinalWithinScope of [2, 3]) {
          const slowBaseline = yield* checkpoints
            .captureBaseline({ scope, ordinalWithinScope })
            .pipe(Effect.result, Effect.forkChild);
          yield* TestClock.adjust("5 seconds");
          const result = yield* Fiber.join(slowBaseline);
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure") {
            assert.isTrue(Cause.isTimeoutError(result.failure.cause));
          }
        }
        const backedOffBaseline = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 4 })
          .pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual((yield* Fiber.join(backedOffBaseline))._tag, "Success");
        assert.strictEqual(yield* Ref.get(snapshots), 3);
        assert.strictEqual((yield* Ref.get(refs)).size, 1);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect.each([
  { label: "a reused checkpoint", source: 2, copy: true, calls: ["copy"] },
  { label: "a declined copy", source: 2, copy: false, calls: ["copy", "snapshot"] },
])("baselines a turn after steered queued messages with $label", (row) =>
  Effect.gen(function* () {
    const scope = scopeFor("queue-gap", "/repo/queue-gap");
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(false),
            copyCheckpointRef: () => record("copy").pipe(Effect.as(row.copy)),
            captureCheckpoint: () => record("snapshot").pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const baseline = yield* checkpoints
        .captureBaseline({ scope, ordinalWithinScope: 4, sourceOrdinalWithinScope: row.source })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(baseline);
      assert.deepEqual(yield* Ref.get(calls), row.calls);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect.each([
  { label: "an inherited snapshot", exists: true, calls: ["check"] },
  {
    label: "a missing snapshot",
    exists: false,
    calls: ["check", "probe", "check", "snapshot without lib"],
  },
  {
    label: "a workspace resolved at turn start",
    exists: false,
    folders: [{ name: "api", path: "/wrapper/api", isGitRepository: true }],
    calls: ["check", "probe", "check", "snapshot without api"],
  },
  {
    label: "no tracked folders at turn start",
    exists: false,
    folders: [],
    calls: ["check", "probe", "check", "snapshot"],
  },
  { label: "an unreadable repository", exists: undefined, calls: ["check", "probe"] },
])("captures a baseline with $label", (row) =>
  Effect.gen(function* () {
    const scope = scopeFor("inherited-baseline", "/wrapper");
    const thread = { projectId: ProjectId.make("project:inherited"), worktreePath: null };
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const checked = yield* Deferred.make<void>();
    const unreadable = new VcsUnsupportedOperationError({
      operation: "VcsDriverRegistry.resolve",
      kind: "unknown",
      detail: "No supported VCS repository was detected.",
    });
    const answer = (value: boolean) =>
      row.exists === undefined ? Effect.fail(unreadable) : Effect.succeed(value);
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          NodeServices.layer,
          workspaceFoldersTestLayer({
            // The scan ends only once the thread's folder has been checked beside it.
            forThread: () =>
              Deferred.await(checked).pipe(
                Effect.as({
                  folders: [{ name: "lib", path: "/wrapper/lib", isGitRepository: true }],
                  extraRoots: [],
                }),
              ),
            submodules: () => Effect.succeed([]),
          }),
          checkpointStoreTestLayer({
            isGitRepository: () => record("probe").pipe(Effect.andThen(answer(true))),
            hasCheckpointRef: () =>
              record("check").pipe(
                Effect.andThen(Deferred.succeed(checked, undefined)),
                Effect.andThen(answer(row.exists === true)),
              ),
            resolveCleanHead: () => Effect.succeed("a".repeat(40)),
            captureCheckpoint: ({ excludePaths }) =>
              record(
                excludePaths?.length ? `snapshot without ${excludePaths.join()}` : "snapshot",
              ).pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const captured = yield* checkpoints
        .captureBaseline({
          scope,
          ordinalWithinScope: 1,
          thread,
          folders: row.folders,
        })
        .pipe(Effect.result);
      assert.equal(captured._tag, row.exists === undefined ? "Failure" : "Success");
      assert.deepEqual(yield* Ref.get(calls), row.calls);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("a turn takes its baseline when the folder recovers during the scan", () =>
  Effect.gen(function* () {
    const cwd = "/repo/recovering";
    const scope = scopeFor("recovering", cwd);
    const other = scopeFor("recovering-other", cwd);
    const scanStarted = yield* Deferred.make<void>();
    const scanned = yield* Deferred.make<void>();
    const snapshots = yield* Ref.make(0);
    let slow = true;
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          NodeServices.layer,
          workspaceFoldersTestLayer({
            forThread: () =>
              Deferred.succeed(scanStarted, undefined).pipe(
                Effect.andThen(Deferred.await(scanned)),
                Effect.as({ folders: [], extraRoots: [] }),
              ),
          }),
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(false),
            captureCheckpoint: () =>
              slow
                ? Effect.fail(
                    new VcsProcessTimeoutError({
                      operation: "test.capture",
                      command: "git",
                      cwd,
                      timeoutMs: 30_000,
                    }),
                  )
                : Ref.update(snapshots, (count) => count + 1).pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      for (const ordinalWithinScope of [1, 2]) {
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope }).pipe(Effect.flip);
      }
      const baseline = yield* checkpoints
        .captureBaseline({
          scope,
          ordinalWithinScope: 3,
          thread: { projectId: ProjectId.make("project:recovering"), worktreePath: null },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(scanStarted);
      slow = false;
      yield* checkpoints.capture({
        scope: other,
        ordinalWithinScope: 1,
        runId: other.runId!,
        nodeId: other.nodeId!,
        appRunOrdinal: 1,
        capturedAt: other.createdAt,
      });
      assert.strictEqual(yield* Ref.get(snapshots), 1);
      yield* Deferred.succeed(scanned, undefined);
      yield* Fiber.join(baseline);
      assert.strictEqual(yield* Ref.get(snapshots), 2);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "asks Git about a tracked repository once a turn and snapshots it only when changed",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("repositories", "/wrapper");
      const thread = { projectId: ProjectId.make("project:repositories"), worktreePath: null };
      const repositories = Array.from({ length: 30 }, (_, index) => `/wrapper/repo-${index}`);
      const [slowRepository, changedRepository] = [repositories[7]!, repositories[3]!];
      const unreadableRepository = repositories[5]!;
      const startHead = "a".repeat(40);
      const heads = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
      const slow = yield* Ref.make(true);
      const slowStarted = yield* Deferred.make<void>();
      const othersSeen = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            workspaceFoldersTestLayer({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    ...repositories.map((path) => ({
                      name: path,
                      path,
                      isGitRepository: true,
                      // The first is a task folder's worktree of a tracked checkout elsewhere.
                      ...(path === repositories[0] ? { repositoryPath: "/tracked/repo-0" } : {}),
                    })),
                    { name: "notes", path: "/wrapper/notes", isGitRepository: false },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            checkpointStoreTestLayer({
              isGitRepository: (cwd) => record(`probe ${cwd}`).pipe(Effect.as(cwd !== "/wrapper")),
              resolveCleanHead: (cwd) =>
                Effect.gen(function* () {
                  // One repository is too slow for the turn to wait on.
                  if (cwd === slowRepository && (yield* Ref.get(slow))) {
                    yield* Deferred.succeed(slowStarted, undefined);
                    yield* Effect.sleep("1 minute");
                  }
                  yield* record(`status ${cwd}`);
                  if ((yield* Ref.get(calls)).length === repositories.length - 1) {
                    yield* Deferred.succeed(othersSeen, undefined);
                  }
                  return (yield* Ref.get(heads)).get(cwd) ?? startHead;
                }),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              captureHeadCheckpoint: ({ cwd, head, checkpointRef }) =>
                record(`snapshot ${cwd} at ${head[0]}`).pipe(
                  Effect.andThen(
                    Ref.update(refs, (current) => new Set([...current, checkpointRef])),
                  ),
                ),
              diffCheckpoints: ({ cwd }) =>
                cwd === unreadableRepository
                  ? Effect.fail(
                      new VcsProcessExitError({
                        operation: "test.diff",
                        command: "git",
                        cwd,
                        exitCode: 128,
                        detail: "fatal: unable to read tree",
                      }),
                    )
                  : Effect.succeed("1\t0\tfile.ts\0"),
              listAuthoredPaths: () => Effect.succeed(null),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const scopes = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        // The plain folder gets no scope.
        assert.deepEqual(
          scopes.map((repository) => repository.cwd),
          repositories,
        );
        // A scope works in the thread's checkout and is known by the tracked folder it stands for.
        assert.deepEqual(
          scopes.slice(0, 2).map((repository) => repository.repositoryPath),
          ["/tracked/repo-0", repositories[1]],
        );
        const captureAll = (ordinalWithinScope: number) =>
          Effect.forEach(scopes, (repository) =>
            checkpoints.captureRepository({
              scope: repository,
              runId: scope.runId!,
              nodeId: scope.nodeId,
              ordinalWithinScope,
              capturedAt: scope.createdAt,
              baselineCapturedAt: scope.createdAt,
              baselineRecorded: false,
            }),
          );

        // Every baseline shares the turn's budget; the slow repository is left without one.
        const firstTurn = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 0, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(slowStarted);
        yield* Deferred.await(othersSeen);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(firstTurn);
        yield* Ref.set(slow, false);

        // A turn that changes nothing writes nothing and records nothing.
        assert.isTrue((yield* captureAll(1)).every(Option.isNone));
        assert.isFalse((yield* Ref.get(calls)).some((call) => call.startsWith("snapshot")));

        // The next turn starts from what each repository's last run ended with, so only the
        // thread's own folder is read.
        yield* Ref.set(calls, []);
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 1, thread });
        assert.deepEqual(yield* Ref.get(calls), ["probe /wrapper"]);

        // The turn commits in two repositories: each baseline is snapshotted from where it started.
        // One of them cannot list what changed, which is not the same as nothing having changed.
        yield* Ref.set(
          heads,
          new Map([
            [changedRepository, "b".repeat(40)],
            [unreadableRepository, "b".repeat(40)],
          ]),
        );
        yield* Ref.set(calls, []);
        const recorded = (yield* captureAll(2)).flatMap(Option.toArray);
        assert.deepEqual(
          recorded.map(({ baseline, checkpoint }) => ({
            cwd: scopes.find((repository) => repository.id === checkpoint.scopeId)?.cwd,
            baseline: baseline?.ordinalWithinScope,
            ordinal: checkpoint.ordinalWithinScope,
            files: checkpoint.files.map((file) => file.path),
          })),
          [
            { cwd: changedRepository, baseline: 1, ordinal: 2, files: ["file.ts"] },
            { cwd: unreadableRepository, baseline: 1, ordinal: 2, files: [] },
          ],
        );
        assert.deepEqual(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("snapshot")),
          [changedRepository, unreadableRepository].flatMap((cwd) => [
            `snapshot ${cwd} at a`,
            `snapshot ${cwd} at b`,
          ]),
        );
        assert.lengthOf(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("status")),
          repositories.length,
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

// A project can hold dozens of repositories with work in progress that a turn never touches.
it.effect("copies the baseline of a repository whose uncommitted work a turn left alone", () =>
  Effect.gen(function* () {
    const repository = scopeFor("untouched", "/wrapper/untouched", {
      kind: "manual",
      ordinalWithinParent: 1,
      advancesAppRunCount: false,
    });
    const untouched = yield* Ref.make(true);
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const ordinal = (checkpointRef: string) => checkpointRef.slice(checkpointRef.lastIndexOf("/"));
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            resolveCleanHead: () => Effect.succeed(null),
            hasCheckpointRef: () => Effect.succeed(true),
            copyCheckpointRefIfUnchanged: ({ fromCheckpointRef, toCheckpointRef, excludePaths }) =>
              record(
                `copy ${ordinal(fromCheckpointRef)} to ${ordinal(toCheckpointRef)} without ${excludePaths?.join()}`,
              ).pipe(Effect.andThen(Ref.get(untouched))),
            captureCheckpoint: () => record("snapshot").pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const captureTurn = (ordinalWithinScope: number) =>
        checkpoints.captureRepository({
          scope: repository,
          runId: repository.runId!,
          nodeId: repository.nodeId!,
          ordinalWithinScope,
          capturedAt: repository.createdAt,
          baselineCapturedAt: repository.createdAt,
          baselineRecorded: true,
          excludePaths: ["nested"],
        });

      assert.isTrue(Option.isNone(yield* captureTurn(1)));
      assert.deepEqual(yield* Ref.get(calls), ["copy /0 to /1 without nested"]);

      // Once a turn changes it, the repository is snapshotted as before.
      yield* Ref.set(untouched, false);
      yield* captureTurn(2);
      assert.deepEqual((yield* Ref.get(calls)).slice(1), [
        "copy /1 to /2 without nested",
        "snapshot",
      ]);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "notes a shared repository baseline without waiting on another thread's slow capture lock",
  () =>
    Effect.gen(function* () {
      const cwd = "/wrapper/shared";
      const thread = { projectId: ProjectId.make("project:shared"), worktreePath: null };
      const rootA = scopeFor("shared-a", cwd);
      const rootB = scopeFor("shared-b", "/wrapper");
      const rootC = scopeFor("shared-c", "/wrapper");
      const headA = "a".repeat(40);
      const headB = "b".repeat(40);
      const heads = yield* Ref.make<ReadonlyMap<string, string | null>>(new Map([[cwd, headA]]));
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const headSnapshots = yield* Ref.make<ReadonlyArray<string>>([]);
      const statusCalls = yield* Ref.make(0);
      const restoreProbeStarted = yield* Ref.make<Deferred.Deferred<void> | null>(null);
      const restoreRealPathGate = yield* Ref.make<{
        readonly remaining: number;
        readonly done: Deferred.Deferred<void>;
      } | null>(null);
      const statusGate = yield* Ref.make<{
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
        readonly failWhenReleased: boolean;
      } | null>(null);
      const copyUnchangedGate = yield* Ref.make<{
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      } | null>(null);
      const activeGate = yield* Ref.make<{
        readonly started: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
        readonly slow: boolean;
        readonly sleepAfterRelease?: boolean;
      } | null>(null);
      const waitGate = Effect.gen(function* () {
        const gate = yield* Ref.get(activeGate);
        if (gate === null || !gate.slow) return;
        yield* Deferred.succeed(gate.started, undefined);
        yield* Deferred.await(gate.release);
        if (gate.sleepAfterRelease !== false) yield* Effect.sleep("10 seconds");
      });
      const statusDuringRestore = yield* Ref.make(false);
      const restoring = yield* Ref.make(false);
      const fileSystemLayer = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return FileSystem.FileSystem.of({
            ...fs,
            realPath: (target) =>
              (target === cwd
                ? Ref.modify(restoreRealPathGate, (gate) => {
                    if (gate === null) return [null, null] as const;
                    if (gate.remaining <= 1) return [gate.done, null] as const;
                    return [null, { ...gate, remaining: gate.remaining - 1 }] as const;
                  }).pipe(
                    Effect.flatMap((done) =>
                      done === null ? Effect.void : Deferred.succeed(done, undefined),
                    ),
                  )
                : Effect.void
              ).pipe(Effect.as(target)),
          });
        }),
      ).pipe(Layer.provide(NodeServices.layer));
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            fileSystemLayer,
            workspaceFoldersTestLayer({
              forThread: () =>
                Effect.succeed({
                  folders: [{ name: "shared", path: cwd, isGitRepository: true }],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            checkpointStoreTestLayer({
              isGitRepository: (target) =>
                (target === rootB.cwd
                  ? Ref.get(restoreProbeStarted).pipe(
                      Effect.flatMap((gate) =>
                        gate === null ? Effect.void : Deferred.succeed(gate, undefined),
                      ),
                    )
                  : Effect.void
                ).pipe(Effect.as(target === cwd)),
              resolveCleanHead: (target) =>
                Effect.gen(function* () {
                  if (yield* Ref.get(restoring)) yield* Ref.set(statusDuringRestore, true);
                  const gate = yield* Ref.get(statusGate);
                  if (gate !== null && target === cwd) {
                    yield* Ref.set(statusGate, null);
                    yield* Deferred.succeed(gate.started, undefined);
                    yield* Deferred.await(gate.release);
                    if (gate.failWhenReleased) {
                      return yield* new VcsProcessExitError({
                        operation: "resolveCleanHead",
                        command: "git",
                        cwd: target,
                        exitCode: 128,
                        detail: "transient index read conflict during restore",
                      });
                    }
                  }
                  yield* Ref.update(statusCalls, (count) => count + 1);
                  return (yield* Ref.get(heads)).get(target) ?? null;
                }),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              copyCheckpointRefIfUnchanged: () =>
                Effect.gen(function* () {
                  const gate = yield* Ref.get(copyUnchangedGate);
                  if (gate === null) return false;
                  yield* Ref.set(copyUnchangedGate, null);
                  yield* Deferred.succeed(gate.started, undefined);
                  yield* Deferred.await(gate.release);
                  return true;
                }),
              captureHeadCheckpoint: ({ checkpointRef, head }) =>
                waitGate.pipe(
                  Effect.andThen(Ref.update(headSnapshots, (seen) => [...seen, head[0]!])),
                  Effect.andThen(
                    Ref.update(refs, (current) => new Set([...current, checkpointRef])),
                  ),
                ),
              captureCheckpoint: () => waitGate.pipe(Effect.as(null)),
              saveIndex: () => Effect.succeed(Effect.void),
              prepareRestore: () => Effect.undefined,
              restoreCheckpoint: () =>
                Effect.gen(function* () {
                  const gate = yield* Ref.get(activeGate);
                  if (gate !== null) {
                    yield* Ref.set(restoring, true);
                    yield* Deferred.succeed(gate.started, undefined);
                    yield* Deferred.await(gate.release);
                    yield* Ref.set(restoring, false);
                  }
                  return true;
                }),
              deleteCheckpointRefs: () => Effect.void,
              diffCheckpoints: () => Effect.succeed("1\t0\tfile.ts\0"),
              listAuthoredPaths: () => Effect.succeed(null),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const [repoA] = yield* checkpoints.repositoryScopes({ rootScope: rootA, ...thread });
        const [repoB] = yield* checkpoints.repositoryScopes({ rootScope: rootB, ...thread });
        const [repoC] = yield* checkpoints.repositoryScopes({ rootScope: rootC, ...thread });

        // Thread A's post-turn capture holds the shared workspace lock.
        const gate1 = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          slow: true,
        };
        yield* Ref.set(activeGate, gate1);
        const captureA = yield* checkpoints
          .captureRepository({
            scope: repoA!,
            runId: rootA.runId!,
            nodeId: rootA.nodeId,
            ordinalWithinScope: 1,
            capturedAt: rootA.createdAt,
            baselineCapturedAt: rootA.createdAt,
            baselineRecorded: true,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(gate1.started);

        // Thread B's first turn sees clean HEAD without waiting for thread A's capture lock.
        const baselineB0 = yield* checkpoints
          .captureBaseline({ scope: rootB, ordinalWithinScope: 0, thread })
          .pipe(Effect.forkChild);
        yield* Fiber.join(baselineB0);

        // Wait for thread A to finish, then advance HEAD for thread B's turn.
        yield* Deferred.succeed(gate1.release, undefined);
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(captureA);

        yield* Ref.set(activeGate, null);
        yield* Ref.set(heads, new Map([[cwd, headB]]));
        const turnB1 = yield* checkpoints.captureRepository({
          scope: repoB!,
          runId: rootB.runId!,
          nodeId: rootB.nodeId,
          ordinalWithinScope: 1,
          capturedAt: rootB.createdAt,
          baselineCapturedAt: rootB.createdAt,
          baselineRecorded: false,
        });
        assert.isTrue(Option.isSome(turnB1));
        assert.deepEqual(yield* Ref.get(headSnapshots), ["a", "a", "b"]);

        // Thread B's next turn reuses its known ordinal state with zero extra status calls while
        // thread A holds the lock for an immutable commit snapshot.
        const gateClean = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          slow: true,
        };
        yield* Ref.set(activeGate, gateClean);
        const captureAClean = yield* checkpoints
          .captureRepository({
            scope: repoA!,
            runId: rootA.runId!,
            nodeId: rootA.nodeId,
            ordinalWithinScope: 2,
            capturedAt: rootA.createdAt,
            baselineCapturedAt: rootA.createdAt,
            baselineRecorded: false,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(gateClean.started);
        const statusesBeforeCleanB1 = yield* Ref.get(statusCalls);
        const baselineCleanB1 = yield* checkpoints
          .captureBaseline({ scope: rootB, ordinalWithinScope: 1, thread })
          .pipe(Effect.forkChild);
        yield* Fiber.join(baselineCleanB1);
        assert.strictEqual(yield* Ref.get(statusCalls), statusesBeforeCleanB1);
        yield* Deferred.succeed(gateClean.release, undefined);
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(captureAClean);

        // While thread A holds the lock for a dirty worktree capture, thread B must wait even
        // when its cached ordinal matches, so it cannot edit files before A finishes staging.
        const gate2 = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          slow: true,
        };
        yield* Ref.set(activeGate, gate2);
        yield* Ref.set(heads, new Map([[cwd, null]]));
        const captureA2 = yield* checkpoints
          .captureRepository({
            scope: repoA!,
            runId: rootA.runId!,
            nodeId: rootA.nodeId,
            ordinalWithinScope: 3,
            capturedAt: rootA.createdAt,
            baselineCapturedAt: rootA.createdAt,
            baselineRecorded: false,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(gate2.started);
        const statusesBeforeB1 = yield* Ref.get(statusCalls);
        const baselineB1 = yield* checkpoints
          .captureBaseline({ scope: rootB, ordinalWithinScope: 1, thread })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        const pollDuringDirtyCapture = baselineB1.pollUnsafe();
        yield* Deferred.succeed(gate2.release, undefined);
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(captureA2);
        yield* Fiber.join(baselineB1);
        assert.isUndefined(pollDuringDirtyCapture);
        assert.strictEqual(yield* Ref.get(statusCalls), statusesBeforeB1);

        // When a restore is rewriting the shared folder, thread B still waits for its lock even
        // when its cached ordinal matches or when it would otherwise take the lock-free path.
        const restoreGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          slow: false,
        };
        yield* Ref.set(activeGate, restoreGate);
        const target = yield* checkpoints.materializeBaselineCheckpoint({
          scope: repoA!,
          ordinalWithinScope: 1,
          nodeId: rootA.nodeId,
          capturedAt: rootA.createdAt,
        });
        yield* Ref.set(heads, new Map([[cwd, headA]]));
        const restore = yield* checkpoints
          .restore({ targets: [{ scope: repoA!, checkpoint: target }], scopes: [repoA!] })
          .pipe(Effect.forkChild);
        yield* Deferred.await(restoreGate.started);
        const probeCached = yield* Deferred.make<void>();
        yield* Ref.set(restoreProbeStarted, probeCached);
        const baselineCachedDuringRestore = yield* checkpoints
          .captureBaseline({ scope: rootB, ordinalWithinScope: 1, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(probeCached);
        const probeUncached = yield* Deferred.make<void>();
        yield* Ref.set(restoreProbeStarted, probeUncached);
        const baselineUncachedDuringRestore = yield* checkpoints
          .captureBaseline({ scope: rootB, ordinalWithinScope: 2, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(probeUncached);
        yield* TestClock.adjust("1 second");
        const cachedPollDuringRestore = baselineCachedDuringRestore.pollUnsafe();
        const uncachedPollDuringRestore = baselineUncachedDuringRestore.pollUnsafe();
        const statusFlagDuringRestore = yield* Ref.get(statusDuringRestore);
        yield* Deferred.succeed(restoreGate.release, undefined);
        yield* Fiber.join(restore);
        yield* Fiber.join(baselineCachedDuringRestore);
        yield* Fiber.join(baselineUncachedDuringRestore);
        assert.isUndefined(cachedPollDuringRestore);
        assert.isUndefined(uncachedPollDuringRestore);
        assert.isFalse(statusFlagDuringRestore);
        assert.isFalse(yield* Ref.get(statusDuringRestore));

        // When thread A's restore is queued behind thread C's paused capture, thread B must still
        // wait for the queued restore rather than taking the cached or lock-free shortcut.
        const captureCGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          slow: true,
          sleepAfterRelease: false,
        };
        yield* Ref.set(activeGate, captureCGate);
        const captureC = yield* checkpoints
          .captureRepository({
            scope: repoC!,
            runId: rootC.runId!,
            nodeId: rootC.nodeId,
            ordinalWithinScope: 1,
            capturedAt: rootC.createdAt,
            baselineCapturedAt: rootC.createdAt,
            baselineRecorded: true,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(captureCGate.started);

        // Interrupting a queued restore must clear its pending state so later turns proceed.
        const interruptedRealPath = yield* Deferred.make<void>();
        yield* Ref.set(restoreRealPathGate, { remaining: 2, done: interruptedRealPath });
        const interruptedRestore = yield* checkpoints
          .restore({ targets: [{ scope: repoA!, checkpoint: target }], scopes: [repoA!] })
          .pipe(Effect.forkChild);
        yield* Deferred.await(interruptedRealPath);
        yield* TestClock.adjust("100 millis");
        yield* Fiber.interrupt(interruptedRestore);
        // Completes while captureC still holds the lock, without advancing virtual time.
        yield* checkpoints.captureBaseline({ scope: rootB, ordinalWithinScope: 1, thread });

        // A live queued restore blocks both the cached and lock-free baseline shortcuts.
        const queuedRealPath = yield* Deferred.make<void>();
        yield* Ref.set(restoreRealPathGate, { remaining: 2, done: queuedRealPath });
        const queuedRestore = yield* checkpoints
          .restore({ targets: [{ scope: repoA!, checkpoint: target }], scopes: [repoA!] })
          .pipe(Effect.forkChild);
        yield* Deferred.await(queuedRealPath);
        yield* TestClock.adjust("100 millis");

        const probeQueuedCached = yield* Deferred.make<void>();
        yield* Ref.set(restoreProbeStarted, probeQueuedCached);
        const baselineCachedDuringQueuedRestore = yield* checkpoints
          .captureBaseline({ scope: rootB, ordinalWithinScope: 1, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(probeQueuedCached);
        const probeQueuedUncached = yield* Deferred.make<void>();
        yield* Ref.set(restoreProbeStarted, probeQueuedUncached);
        const baselineUncachedDuringQueuedRestore = yield* checkpoints
          .captureBaseline({ scope: rootB, ordinalWithinScope: 2, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(probeQueuedUncached);
        yield* TestClock.adjust("1 second");
        const cachedPollDuringQueuedRestore = baselineCachedDuringQueuedRestore.pollUnsafe();
        const uncachedPollDuringQueuedRestore = baselineUncachedDuringQueuedRestore.pollUnsafe();

        const queuedRestoreGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          slow: false,
        };
        yield* Ref.set(activeGate, queuedRestoreGate);
        yield* Deferred.succeed(captureCGate.release, undefined);
        yield* Deferred.await(queuedRestoreGate.started);
        yield* TestClock.adjust("100 millis");
        const cachedPollAfterCaptureRelease = baselineCachedDuringQueuedRestore.pollUnsafe();
        const uncachedPollAfterCaptureRelease = baselineUncachedDuringQueuedRestore.pollUnsafe();
        yield* Deferred.succeed(queuedRestoreGate.release, undefined);
        yield* Fiber.join(captureC);
        yield* Fiber.join(queuedRestore);
        yield* Fiber.join(baselineCachedDuringQueuedRestore);
        yield* Fiber.join(baselineUncachedDuringQueuedRestore);
        assert.isUndefined(cachedPollDuringQueuedRestore);
        assert.isUndefined(uncachedPollDuringQueuedRestore);
        assert.isUndefined(cachedPollAfterCaptureRelease);
        assert.isUndefined(uncachedPollAfterCaptureRelease);
        assert.isFalse(yield* Ref.get(statusDuringRestore));

        // If a lock-free status probe fails after a concurrent restore starts, thread B falls back
        // to waiting for the restore lock instead of returning early with a logged warning.
        yield* Ref.set(heads, new Map([[cwd, headB]]));
        const captureDGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          slow: true,
          sleepAfterRelease: false,
        };
        yield* Ref.set(activeGate, captureDGate);
        const captureD = yield* checkpoints
          .captureRepository({
            scope: repoC!,
            runId: rootC.runId!,
            nodeId: rootC.nodeId,
            ordinalWithinScope: 2,
            capturedAt: rootC.createdAt,
            baselineCapturedAt: rootC.createdAt,
            baselineRecorded: true,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(captureDGate.started);

        const raceStatusGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          failWhenReleased: true,
        };
        yield* Ref.set(statusGate, raceStatusGate);
        const baselineRacingRestore = yield* checkpoints
          .captureBaseline({ scope: rootB, ordinalWithinScope: 3, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(raceStatusGate.started);

        const raceRestoreGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          slow: false,
        };
        yield* Ref.set(activeGate, raceRestoreGate);
        yield* Deferred.succeed(captureDGate.release, undefined);
        yield* Fiber.join(captureD);
        const raceRestore = yield* checkpoints
          .restore({ targets: [{ scope: repoA!, checkpoint: target }], scopes: [repoA!] })
          .pipe(Effect.forkChild);
        yield* Deferred.await(raceRestoreGate.started);

        yield* Deferred.succeed(raceStatusGate.release, undefined);
        yield* TestClock.adjust("100 millis");
        const pollDuringFailedProbeRestore = baselineRacingRestore.pollUnsafe();
        yield* Deferred.succeed(raceRestoreGate.release, undefined);
        yield* Fiber.join(raceRestore);
        yield* Fiber.join(baselineRacingRestore);
        assert.isUndefined(pollDuringFailedProbeRestore);
        assert.isFalse(yield* Ref.get(statusDuringRestore));

        // While thread A's post-turn initial status check holds the lock, thread B must wait even
        // when its cached ordinal matches, so it cannot edit files before A reads the worktree.
        yield* Ref.set(activeGate, null);
        yield* Ref.set(heads, new Map([[cwd, headB]]));
        yield* checkpoints.captureBaseline({ scope: rootA, ordinalWithinScope: 4, thread });
        const initialStatusGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          failWhenReleased: false,
        };
        yield* Ref.set(statusGate, initialStatusGate);
        const captureDuringStatus = yield* checkpoints
          .captureRepository({
            scope: repoA!,
            runId: rootA.runId!,
            nodeId: rootA.nodeId,
            ordinalWithinScope: 5,
            capturedAt: rootA.createdAt,
            baselineCapturedAt: rootA.createdAt,
            baselineRecorded: false,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(initialStatusGate.started);
        const baselineDuringInitialStatus = yield* checkpoints
          .captureBaseline({ scope: rootB, ordinalWithinScope: 1, thread })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        const pollDuringInitialStatus = baselineDuringInitialStatus.pollUnsafe();
        yield* Deferred.succeed(initialStatusGate.release, undefined);
        const resultDuringInitialStatus = yield* Fiber.join(captureDuringStatus);
        yield* Fiber.join(baselineDuringInitialStatus);
        assert.isUndefined(pollDuringInitialStatus);
        assert.isTrue(Option.isNone(resultDuringInitialStatus));

        // The same applies while copyCheckpointRefIfUnchanged scans a dirty worktree.
        yield* Ref.set(heads, new Map([[cwd, null]]));
        yield* checkpoints.captureBaseline({ scope: rootA, ordinalWithinScope: 6, thread });
        const unchangedCopyGate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        yield* Ref.set(copyUnchangedGate, unchangedCopyGate);
        const captureDuringCopy = yield* checkpoints
          .captureRepository({
            scope: repoA!,
            runId: rootA.runId!,
            nodeId: rootA.nodeId,
            ordinalWithinScope: 7,
            capturedAt: rootA.createdAt,
            baselineCapturedAt: rootA.createdAt,
            baselineRecorded: false,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(unchangedCopyGate.started);
        const baselineDuringCopy = yield* checkpoints
          .captureBaseline({ scope: rootB, ordinalWithinScope: 1, thread })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        const pollDuringCopy = baselineDuringCopy.pollUnsafe();
        yield* Deferred.succeed(unchangedCopyGate.release, undefined);
        const resultDuringCopy = yield* Fiber.join(captureDuringCopy);
        yield* Fiber.join(baselineDuringCopy);
        assert.isUndefined(pollDuringCopy);
        assert.isTrue(Option.isNone(resultDuringCopy));
      }).pipe(Effect.provide(layerTest));
    }),
);
