import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import { ServerActivation } from "../serverActivation.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

afterEach(() => vi.unstubAllEnvs());

const processRunOutput = (code: number): ProcessRunner.ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const failingLaunchLayer = makeScheduledTaskServiceLayer({
  decorateLaunch: (real) => ({
    ...real,
    launch: () => Effect.die("synthetic dispatch failure"),
    isNonGitProject: () => Effect.succeed(false),
  }),
});

const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const input = {
  commandId: "interval-duration",
  title: "Interval review",
  prompt: "Review the open pull requests.",
  enabled: true,
  projectId: "project-interval-duration",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
};

it.effect.each([
  {
    zone: "America/New_York",
    from: "2026-03-08T06:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-03-08T08:30:00.000Z",
  },
  {
    zone: "America/New_York",
    from: "2026-11-01T05:30:00.000Z",
    everyMs: 7_200_000,
    expected: "2026-11-01T07:30:00.000Z",
  },
] as const)("persists elapsed interval $zone from $from", ({ zone, from, everyMs, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", zone);
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({ ...input, schedule: { type: "interval", everyMs } });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);

      const paused = yield* service.setEnabled({ id: created.task.id, enabled: false });
      expect(paused.task.nextRunAt).toBeNull();
      const resumed = yield* service.setEnabled({ id: created.task.id, enabled: true });
      expect(resumed.task.nextRunAt).toBe(expected);

      // Exercise completion rescheduling without starting any provider process.
      const completed = yield* service.runNow({ id: created.task.id });
      expect(completed.task.lastRunStatus).toBe("failed");
      expect(completed.threadId).toBeNull();
      expect(completed.task.runCount).toBe(1);
      expect(completed.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(failingLaunchLayer));
  }).pipe(
    // Keep the real scheduler parked while exercising finite service actions.
    Effect.provideService(ServerActivation, Effect.never),
  ),
);

it.effect("keeps an interval edited during Run now", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const layer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: (request) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(makeStubLaunchResult(ThreadId.make("thread:manual-interval"), request)),
          ),
        isNonGitProject: () => Effect.succeed(false),
      }),
    });

    yield* TestClock.setTime(Date.parse("2026-07-01T12:00:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const original = yield* decodeInput({
        ...input,
        schedule: { type: "interval", everyMs: 10 * 60_000 },
      });
      const { task } = yield* service.upsert(original);
      yield* TestClock.adjust("10 seconds");
      const manual = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);

      yield* TestClock.adjust("1 minute");
      const edited = yield* service.upsert({
        ...original,
        id: task.id,
        schedule: { type: "interval", everyMs: 4 * 60_000 },
      });
      expect(edited.task.nextRunAt).toBe("2026-07-01T12:05:10.000Z");

      yield* TestClock.adjust("2 minutes");
      yield* Deferred.succeed(release, undefined);
      const completed = yield* Fiber.join(manual);
      expect(completed.task.lastRunStatus).toBe("succeeded");
      expect(completed.task.nextRunAt).toBe(edited.task.nextRunAt);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(edited.task.nextRunAt);

      // A regular manual run still starts a fresh interval when no schedule edit intervened.
      yield* TestClock.adjust("30 seconds");
      const unchanged = yield* service.runNow({ id: task.id });
      expect(unchanged.task.nextRunAt).toBe("2026-07-01T12:07:40.000Z");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provideService(ServerActivation, Effect.never)),
);

it.effect.each([
  { from: "2026-03-07T23:30:00.000Z", expected: "2026-03-08T13:00:00.000Z" },
  { from: "2026-10-31T23:30:00.000Z", expected: "2026-11-01T14:00:00.000Z" },
] as const)("keeps fixed-time schedules on the local calendar from $from", ({ from, expected }) =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "America/New_York");
    yield* TestClock.setTime(Date.parse(from));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.nextRunAt).toBe(expected);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expected);
    }).pipe(Effect.provide(failingLaunchLayer));
  }).pipe(Effect.provideService(ServerActivation, Effect.never)),
);

// Each launch takes two minutes, so a manual run can start before the run time and end after it.
const slowLaunchLayer = makeScheduledTaskServiceLayer({
  decorateLaunch: (real) => ({
    ...real,
    launch: () => TestClock.adjust("2 minutes").pipe(Effect.andThen(Effect.die("synthetic"))),
    isNonGitProject: () => Effect.succeed(false),
  }),
});

it.effect("a task turned on while its interrupted Run now is recorded keeps its next run", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const duringRelease = yield* Ref.make<Effect.Effect<unknown>>(Effect.void);
    const layer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        isNonGitProject: () => Effect.succeed(false),
      }),
    }).pipe(
      Layer.provide(
        Layer.succeed(
          ScheduledTaskService.ScheduledTaskWebhookOrigin,
          Ref.getAndSet(duringRelease, Effect.void).pipe(
            Effect.flatten,
            Effect.as({ relayHookBaseUrl: null }),
          ),
        ),
      ),
    );

    yield* TestClock.setTime(Date.parse("2026-07-01T12:00:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          enabled: false,
          schedule: { type: "interval", everyMs: 10 * 60_000 },
        }),
      );
      const manual = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Ref.set(
        duringRelease,
        service.setEnabled({ id: task.id, enabled: true }).pipe(Effect.orDie),
      );
      yield* Fiber.interrupt(manual);

      const [after] = (yield* service.list()).tasks;
      expect(after).toMatchObject({
        enabled: true,
        lastRunStatus: "failed",
        nextRunAt: "2026-07-01T12:10:00.000Z",
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provideService(ServerActivation, Effect.never)),
);

it.effect("runs a one-time schedule once and rejects past times", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:59:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const decoded = yield* decodeInput({
        ...input,
        schedule: { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
      });
      const created = yield* service.upsert(decoded);
      expect(created.task.schedule).toEqual({ type: "once", runAt: "2026-11-01T08:00:00.000Z" });
      expect(created.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      // A manual run that starts before the time keeps the scheduled run, even if it ends after.
      const early = yield* service.runNow({ id: created.task.id });
      expect(early.task.nextRunAt).toBe("2026-11-01T08:00:00.000Z");

      const due = yield* service.runNow({ id: created.task.id });
      expect(due.task.nextRunAt).toBeNull();
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBeNull();

      yield* service.setEnabled({ id: created.task.id, enabled: false });
      const resumed = yield* service
        .setEnabled({ id: created.task.id, enabled: true })
        .pipe(Effect.flip);
      expect(resumed.message).toBe("The run time has passed. Pick a time in the future.");

      const past = yield* service
        .upsert({ ...decoded, commandId: undefined, title: "Late" })
        .pipe(Effect.flip);
      expect(past.message).toBe("The run time has passed. Pick a time in the future.");
    }).pipe(Effect.provide(slowLaunchLayer));
  }).pipe(Effect.provideService(ServerActivation, Effect.never)),
);

it.effect("keeps a one-time task due when an edited-out gate skips the run", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const prompts = yield* Ref.make<ReadonlyArray<string>>([]);
    const gatedLayer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: (request) =>
          Ref.update(prompts, (all) => [...all, request.initialMessage?.text ?? ""]).pipe(
            Effect.andThen(Effect.die("synthetic")),
          ),
        isNonGitProject: () => Effect.succeed(false),
      }),
      processRunner: {
        run: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as(processRunOutput(1)),
          ),
      },
    });
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const original = yield* decodeInput({
        ...input,
        gateScript: "test -f ready",
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
        schedule: { type: "once", runAt: "2026-11-01T08:01:00.000Z" },
      });
      const { task } = yield* service.upsert(original);
      yield* TestClock.adjust("66 seconds");
      yield* Deferred.await(started);
      const edited = yield* service.upsert({
        ...original,
        id: task.id,
        gateScript: null,
        prompt: "Updated",
      });
      expect(edited.task.nextRunAt).toBe(task.nextRunAt);
      yield* Deferred.succeed(finish, undefined);
      yield* TestClock.adjust("15 seconds");
      expect(yield* Ref.get(prompts)).toEqual(["Updated"]);
    }).pipe(Effect.provide(gatedLayer));
  }),
);

it.effect("starts a timed run only after its gate script exits 0", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gateExit = yield* Ref.make(1);
    const gateCwds = yield* Queue.unbounded<string | undefined>();
    const launched = yield* Deferred.make<void>();
    const gatedLayer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        launch: () =>
          Deferred.succeed(launched, undefined).pipe(Effect.andThen(Effect.die("synthetic"))),
        isNonGitProject: () => Effect.succeed(false),
      }),
      processRunner: {
        run: ({ cwd }) =>
          Queue.offer(gateCwds, cwd).pipe(
            Effect.andThen(Ref.get(gateExit)),
            Effect.map(processRunOutput),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "test -f ready",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      yield* TestClock.adjust("66 seconds");
      expect(yield* Queue.take(gateCwds)).toBe("/repo");
      yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== task.nextRunAt),
        Stream.runHead,
      );
      expect(yield* Deferred.isDone(launched)).toBe(false);
      expect((yield* service.list()).tasks[0]?.lastRunStatus).toBe("never");

      yield* Ref.set(gateExit, 0);
      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(launched);
    }).pipe(Effect.provide(gatedLayer));
  }),
);

it.effect.each([
  { worktreePath: "/worktree", expected: "/worktree" },
  { worktreePath: null, expected: "/project" },
  { worktreePath: "/cleaned-up", expected: "/project" },
])(
  "checks a bound thread's gate script in $expected when its worktree is $worktreePath",
  ({ worktreePath, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const gateCwds = yield* Queue.unbounded<string | undefined>();
      const gatedLayer = makeScheduledTaskServiceLayer({
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
        }),
        processRunner: {
          run: ({ cwd }) =>
            cwd === "/cleaned-up"
              ? Effect.fail(
                  new ProcessRunner.ProcessSpawnError({
                    command: "/bin/sh",
                    argumentCount: 2,
                    cwd,
                    cause: "ENOENT",
                  }),
                )
              : Queue.offer(gateCwds, cwd).pipe(Effect.as(processRunOutput(1))),
        },
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = DateTime.makeUnsafe("2026-11-01T08:00:00.000Z");
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: input.projectId,
          title: "Project",
          workspace_root: "/project",
          scripts_json: "[]",
          created_at: "2026-11-01T08:00:00.000Z",
          updated_at: "2026-11-01T08:00:00.000Z",
        })}`;
        const threadId = ThreadId.make("thread-gated");
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:thread-gated"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: {
                id: threadId,
                projectId: ProjectId.make(input.projectId),
                title: "Gated thread",
                providerInstanceId: ProviderInstanceId.make("codex"),
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath,
                activeProviderThreadId: null,
                lineage: {
                  rootThreadId: threadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
                forkedFrom: null,
                createdBy: "user",
                creationSource: "web",
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
            },
          ],
        });
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.upsert(
          yield* decodeInput({
            ...input,
            threadId: "thread-gated",
            gateScript: "test -f ready",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );
        yield* TestClock.adjust("66 seconds");
        expect(yield* Queue.take(gateCwds)).toBe(expected);
      }).pipe(Effect.provide(gatedLayer));
    }),
);

it.effect("a gate that fails after the clock steps back does not reopen its slot", () =>
  Effect.gen(function* () {
    const slot = DateTime.makeZonedUnsafe(
      { year: 2026, month: 7, day: 1, hour: 9, minute: 0, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    const slotMs = DateTime.toEpochMillis(slot);
    yield* TestClock.setTime(slotMs - 60_000);
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const gatedLayer = makeScheduledTaskServiceLayer({
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () => Effect.succeed(false),
      }),
      // Capture the poll pass so the test drives the tick directly.
      scheduler: {
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      },
      // The host clock drops to before the slot while the gate runs.
      processRunner: {
        run: () => TestClock.setTime(slotMs - 30_000).pipe(Effect.as(processRunOutput(1))),
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          ...input,
          gateScript: "test -f ready",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo" },
          schedule: { type: "fixed_time", timeOfDay: "09:00" },
        }),
      );
      yield* TestClock.setTime(slotMs + 142);
      yield* Effect.flatten(Ref.get(runDueWork));
      yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks[0]?.updatedAt !== task.updatedAt),
        Stream.runHead,
      );
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(
        DateTime.formatIso(DateTime.toUtc(DateTime.add(slot, { days: 1 }))),
      );
    }).pipe(Effect.provide(gatedLayer));
  }),
);

it.effect(
  "re-checks a bound thread's gate script when a same-project move commits after the post-gate shell snapshot",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const d1Passed = yield* Ref.make(false);
      const snapshotTaken = yield* Deferred.make<void>();
      const moveDone = yield* Deferred.make<void>();
      const d2Checked = yield* Deferred.make<void>();
      const d2Release = yield* Deferred.make<void>();
      const dispatched = yield* Deferred.make<void>();
      const gateCwds = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
      const d1PathRef = yield* Ref.make("");
      const d2PathRef = yield* Ref.make("");

      const gatedLayer = ThreadWorkspaceService.layer.pipe(
        Layer.provideMerge(
          Layer.merge(
            NodeServices.layer,
            makeScheduledTaskServiceLayer({
              decorateLaunch: (real) => ({
                ...real,
                isNonGitProject: () => Effect.succeed(false),
              }),
              decorateThreadManagement: (real) => ({
                ...real,
                getThreadShell: (id) =>
                  Effect.gen(function* () {
                    const shell = yield* real.getThreadShell(id);
                    const d1 = yield* Ref.get(d1PathRef);
                    if (
                      shell?.worktreePath === d1 &&
                      (yield* Ref.get(d1Passed)) &&
                      !(yield* Deferred.isDone(snapshotTaken))
                    ) {
                      yield* Deferred.succeed(snapshotTaken, undefined);
                      yield* Deferred.await(moveDone);
                    }
                    return shell;
                  }),
                sendToThread: (sendInput) =>
                  real
                    .sendToThread(sendInput)
                    .pipe(Effect.tap(() => Deferred.succeed(dispatched, undefined))),
              }),
              processRunner: {
                run: ({ cwd }) =>
                  Effect.gen(function* () {
                    yield* Ref.update(gateCwds, (all) => [...all, cwd]);
                    const d1 = yield* Ref.get(d1PathRef);
                    const d2 = yield* Ref.get(d2PathRef);
                    if (cwd === d1) {
                      yield* Ref.set(d1Passed, true);
                      return processRunOutput(0);
                    }
                    if (cwd === d2) {
                      yield* Deferred.succeed(d2Checked, undefined);
                      yield* Deferred.await(d2Release);
                      return processRunOutput(1);
                    }
                    return processRunOutput(1);
                  }),
              },
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const workspace = yield* ThreadWorkspaceService.ThreadWorkspaceService;
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        const d1 = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gate-move-d1-" }),
        );
        const d2 = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gate-move-d2-" }),
        );
        yield* Ref.set(d1PathRef, d1);
        yield* Ref.set(d2PathRef, d2);

        const projectId = ProjectId.make(input.projectId);
        yield* projects.create({
          commandId: CommandId.make("gate-move-project"),
          projectId,
          title: "Project",
          workspaceRoot: d1,
        });
        const threadId = ThreadId.make("thread-gate-move");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("gate-move-thread"),
          threadId,
          projectId,
          title: "Gated thread",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: d1,
        });

        const { task } = yield* service.upsert(
          yield* decodeInput({
            ...input,
            threadId,
            gateScript: "test -f ready",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );

        // Let the gate pass in d1 and take its post-gate shell snapshot before moving to d2.
        yield* TestClock.adjust("66 seconds");
        yield* Deferred.await(snapshotTaken);
        yield* workspace.moveWorkspace({
          threadId,
          target: { type: "directory", path: d2 },
        });
        yield* Deferred.succeed(moveDone, undefined);

        const outcome = yield* Effect.forkChild(
          Effect.raceFirst(
            Deferred.await(dispatched).pipe(Effect.as("dispatched" as const)),
            Deferred.await(d2Checked).pipe(Effect.as("rechecked-d2" as const)),
          ),
        );
        yield* TestClock.adjust("15 seconds");
        expect(yield* Fiber.join(outcome)).toBe("rechecked-d2");

        // The mismatch left the occurrence due without recording a failed or completed run.
        const beforeD2Finish = (yield* service.list()).tasks[0];
        expect(beforeD2Finish?.nextRunAt).toBe(task.nextRunAt);
        expect(beforeD2Finish?.lastRunStatus).toBe(task.lastRunStatus);
        expect(beforeD2Finish?.runCount).toBe(0);

        yield* Deferred.succeed(d2Release, undefined);
        yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== task.nextRunAt),
          Stream.runHead,
        );
        expect(yield* Deferred.isDone(dispatched)).toBe(false);
        expect(yield* Ref.get(gateCwds)).toEqual([d1, d2]);
        const records = yield* orchestrator.getThreadRecords(threadId, ["messages", "runs"]);
        expect(records.messages).toHaveLength(0);
        expect(records.runs).toHaveLength(0);

        // Orchestrator also rejects a stale expectedWorkspace directly without recording a receipt.
        const staleCommandId = CommandId.make("stale-workspace-dispatch");
        const directError = yield* Effect.flip(
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: staleCommandId,
            threadId,
            messageId: MessageId.make("stale-workspace-message"),
            text: "Should not send",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            expectedWorkspace: { projectId, worktreePath: d1 },
            createdBy: "user",
            creationSource: "web",
          }),
        );
        expect(directError._tag).toBe("OrchestratorWorkspaceChangedError");
        const receipts = yield* sql`
          SELECT command_id FROM orchestration_command_receipts WHERE command_id = ${staleCommandId}
        `;
        expect(receipts).toHaveLength(0);
        const afterDirect = yield* orchestrator.getThreadRecords(threadId, ["messages", "runs"]);
        expect(afterDirect.messages).toHaveLength(0);
        expect(afterDirect.runs).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(gatedLayer));
    }),
);

it.effect(
  "rejects a gated root-bound dispatch without a receipt when project.update commits during planning",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const rootARef = yield* Ref.make("");
      const rootBRef = yield* Ref.make("");
      const bChecked = yield* Deferred.make<void>();
      const bRelease = yield* Deferred.make<void>();
      const gateCwds = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
      const refusedCommandId = yield* Ref.make<CommandId | null>(null);

      const gatedLayer = Layer.merge(
        NodeServices.layer,
        makeScheduledTaskServiceLayer({
          decorateLaunch: (real) => ({
            ...real,
            isNonGitProject: () => Effect.succeed(false),
          }),
          processRunner: {
            run: ({ cwd }) =>
              Effect.gen(function* () {
                yield* Ref.update(gateCwds, (all) => [...all, cwd]);
                const rootA = yield* Ref.get(rootARef);
                const rootB = yield* Ref.get(rootBRef);
                if (cwd === rootA) return processRunOutput(0);
                if (cwd === rootB) {
                  yield* Deferred.succeed(bChecked, undefined);
                  yield* Deferred.await(bRelease);
                  return processRunOutput(1);
                }
                return processRunOutput(1);
              }),
          },
        }),
      );

      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const projects = yield* ProjectService.ProjectService;
        const eventSink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        const rootA = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gate-root-a-" }),
        );
        const rootB = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gate-root-b-" }),
        );
        yield* Ref.set(rootARef, rootA);
        yield* Ref.set(rootBRef, rootB);

        const projectId = ProjectId.make(input.projectId);
        yield* projects.create({
          commandId: CommandId.make("gate-root-project"),
          projectId,
          title: "Project",
          workspaceRoot: rootA,
        });
        const threadId = ThreadId.make("thread-gate-root-move");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("gate-root-thread"),
          threadId,
          projectId,
          title: "Gated root thread",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });

        const { task } = yield* service.upsert(
          yield* decodeInput({
            ...input,
            threadId,
            gateScript: "test -f ready",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );

        const moveInjected = yield* Deferred.make<void>();
        // Commit workspaceRoot = B right after Orchestrator's preflight read and planning finish.
        const realCommitCommand = eventSink.commitCommand;
        const commitSpy = vi.spyOn(eventSink, "commitCommand").mockImplementation((commitInput) =>
          Effect.gen(function* () {
            if (
              commitInput.commandType === "message.dispatch" &&
              commitInput.expectedWorkspace !== undefined &&
              (yield* Ref.get(refusedCommandId)) === null
            ) {
              yield* Ref.set(refusedCommandId, commitInput.commandId);
              yield* projects
                .update({
                  commandId: CommandId.make("gate-root-project-update"),
                  projectId,
                  workspaceRoot: rootB,
                })
                .pipe(Effect.orDie);
              yield* Deferred.succeed(moveInjected, undefined);
            }
            return yield* realCommitCommand(commitInput);
          }),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => commitSpy.mockRestore()));

        yield* TestClock.adjust("66 seconds");
        yield* Deferred.await(moveInjected);
        yield* TestClock.adjust("15 seconds");
        yield* Deferred.await(bChecked);

        const rejectedId = yield* Ref.get(refusedCommandId);
        expect(rejectedId).not.toBeNull();
        const receipts = yield* sql`
          SELECT command_id FROM orchestration_command_receipts WHERE command_id = ${rejectedId}
        `;
        expect(receipts).toHaveLength(0);

        const beforeBFinish = (yield* service.list()).tasks[0];
        expect(beforeBFinish?.nextRunAt).toBe(task.nextRunAt);
        expect(beforeBFinish?.lastRunStatus).toBe(task.lastRunStatus);
        expect(beforeBFinish?.runCount).toBe(0);

        yield* Deferred.succeed(bRelease, undefined);
        yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== task.nextRunAt),
          Stream.runHead,
        );
        expect(yield* Ref.get(gateCwds)).toEqual([rootA, rootB]);
        const records = yield* orchestrator.getThreadRecords(threadId, ["messages", "runs"]);
        expect(records.messages).toHaveLength(0);
        expect(records.runs).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(gatedLayer));
    }),
);
