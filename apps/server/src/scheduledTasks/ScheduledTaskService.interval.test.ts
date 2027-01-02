import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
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
  "does not deliver to a new project using the old project's gate result after moving a bound thread",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const projectA = ProjectId.make("project-gate-a");
      const projectB = ProjectId.make("project-gate-b");
      const threadId = ThreadId.make("thread-gate-move");
      const gateEntered = yield* Deferred.make<void>();
      const releaseGate = yield* Deferred.make<void>();
      const gateCwds = yield* Queue.unbounded<string | undefined>();
      const dirARef = yield* Ref.make("");
      const projectBExit = yield* Ref.make(1);
      const sent = yield* Queue.unbounded<{
        readonly projectId: ProjectId;
        readonly threadId: ThreadId;
      }>();
      const gatedLayer = makeScheduledTaskServiceLayer({
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
        }),
        decorateThreadManagement: (real) => ({
          ...real,
          sendToThread: (request) =>
            real.getThreadShell(request.threadId).pipe(
              Effect.flatMap((shell) =>
                shell === null || shell.projectId !== request.projectId
                  ? Effect.fail(
                      new ThreadManagementService.ThreadManagementThreadNotFoundError({
                        threadId: request.threadId,
                        projectId: request.projectId,
                      }),
                    )
                  : Queue.offer(sent, {
                      projectId: request.projectId,
                      threadId: request.threadId,
                    }).pipe(Effect.andThen(Effect.die("synthetic send"))),
              ),
            ),
        }),
        processRunner: {
          run: ({ cwd }) =>
            Queue.offer(gateCwds, cwd).pipe(
              Effect.andThen(Ref.get(dirARef)),
              Effect.flatMap((dirA) =>
                cwd === dirA
                  ? Deferred.succeed(gateEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseGate)),
                      Effect.as(processRunOutput(0)),
                    )
                  : Ref.get(projectBExit).pipe(Effect.map(processRunOutput)),
              ),
            ),
        },
      });
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-gate-move-" });
        const rawDirA = path.join(root, "project-a");
        const rawDirB = path.join(root, "project-b");
        yield* fs.makeDirectory(rawDirA);
        yield* fs.makeDirectory(rawDirB);
        const dirA = yield* fs.realPath(rawDirA);
        const dirB = yield* fs.realPath(rawDirB);
        yield* Ref.set(dirARef, dirA);
        const sql = yield* SqlClient.SqlClient;
        const eventSink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = DateTime.makeUnsafe("2026-11-01T08:00:00.000Z");
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: projectA,
          title: "Project A",
          workspace_root: dirA,
          scripts_json: "[]",
          created_at: "2026-11-01T08:00:00.000Z",
          updated_at: "2026-11-01T08:00:00.000Z",
        })}`;
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: projectB,
          title: "Project B",
          workspace_root: dirB,
          scripts_json: "[]",
          created_at: "2026-11-01T08:00:00.000Z",
          updated_at: "2026-11-01T08:00:00.000Z",
        })}`;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:thread-gate-move"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: {
                id: threadId,
                projectId: projectA,
                title: "Moved gated thread",
                providerInstanceId: ProviderInstanceId.make("codex"),
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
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
        const { task } = yield* service.upsert(
          yield* decodeInput({
            ...input,
            projectId: projectA,
            threadId,
            gateScript: "test -f ready",
            schedule: { type: "interval", everyMs: 60_000 },
          }),
        );

        yield* TestClock.adjust("66 seconds");
        yield* Deferred.await(gateEntered);
        expect(yield* Queue.take(gateCwds)).toBe(dirA);

        yield* orchestrator.dispatch({
          type: "thread.workspace.move",
          commandId: CommandId.make("move-thread-gate"),
          threadId,
          projectId: projectB,
          worktreePath: null,
          expectedProjectId: projectA,
          expectedWorktreePath: null,
        });
        yield* service.moveThreadTasks({ threadIds: [threadId], projectId: projectB });

        const moved = (yield* service.list()).tasks[0];
        expect(moved?.projectId).toBe(projectB);

        yield* Deferred.succeed(releaseGate, undefined);
        let nextCwd: Option.Option<string | undefined> = Option.none();
        for (let tick = 0; tick < 5 && Option.isNone(nextCwd); tick += 1) {
          yield* TestClock.adjust("5 seconds");
          nextCwd = yield* Queue.poll(gateCwds);
        }
        expect(yield* Queue.clear(sent)).toEqual([]);
        expect(moved?.updatedAt).not.toBe(task.updatedAt);
        expect(Option.getOrUndefined(nextCwd)).toBe(dirB);
        yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== task.nextRunAt),
          Stream.runHead,
        );
        expect(yield* Queue.clear(sent)).toEqual([]);

        yield* Ref.set(projectBExit, 0);
        let retryCwd: Option.Option<string | undefined> = Option.none();
        for (let tick = 0; tick < 15 && Option.isNone(retryCwd); tick += 1) {
          yield* TestClock.adjust("5 seconds");
          retryCwd = yield* Queue.poll(gateCwds);
        }
        expect(Option.getOrUndefined(retryCwd)).toBe(dirB);
        expect(yield* Queue.take(sent)).toEqual({ projectId: projectB, threadId });
      }).pipe(Effect.provide(gatedLayer), Effect.scoped, Effect.provide(NodeServices.layer));
    }),
);

it.effect(
  "defers and rechecks the gate when a bound thread moves before moveThreadTasks runs",
  () =>
    Effect.gen(function* () {
      for (const moveAt of ["gate", "send"] as const) {
        yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
        const projectA = ProjectId.make(`project-gap-a-${moveAt}`);
        const projectB = ProjectId.make(`project-gap-b-${moveAt}`);
        const threadId = ThreadId.make(`thread-gap-${moveAt}`);
        const gateEntered = yield* Deferred.make<void>();
        const releaseGate = yield* Deferred.make<void>();
        const gateCwds = yield* Queue.unbounded<string | undefined>();
        const dirARef = yield* Ref.make("");
        const orchestratorRef = yield* Ref.make<Orchestrator.OrchestratorV2["Service"] | null>(
          null,
        );
        const movedOnSend = yield* Ref.make(false);
        const projectBExit = yield* Ref.make(1);
        const sendAttempts = yield* Queue.unbounded<{
          readonly projectId: ProjectId;
          readonly threadId: ThreadId;
        }>();
        const sent = yield* Queue.unbounded<{
          readonly projectId: ProjectId;
          readonly threadId: ThreadId;
        }>();
        const gatedLayer = makeScheduledTaskServiceLayer({
          decorateLaunch: (real) => ({
            ...real,
            isNonGitProject: () => Effect.succeed(false),
          }),
          decorateThreadManagement: (real) => ({
            ...real,
            sendToThread: (request) =>
              Queue.offer(sendAttempts, {
                projectId: request.projectId,
                threadId: request.threadId,
              }).pipe(
                Effect.andThen(
                  moveAt === "send"
                    ? Ref.modify(movedOnSend, (already) => [!already, true]).pipe(
                        Effect.flatMap((shouldMove) =>
                          shouldMove
                            ? Ref.get(orchestratorRef).pipe(
                                Effect.flatMap((orchestrator) =>
                                  orchestrator === null
                                    ? Effect.die("missing orchestrator")
                                    : orchestrator.dispatch({
                                        type: "thread.workspace.move",
                                        commandId: CommandId.make(`move-on-send-${moveAt}`),
                                        threadId,
                                        projectId: projectB,
                                        worktreePath: null,
                                        expectedProjectId: projectA,
                                        expectedWorktreePath: null,
                                      }),
                                ),
                              )
                            : Effect.void,
                        ),
                      )
                    : Effect.void,
                ),
                Effect.andThen(real.getThreadShell(request.threadId)),
                Effect.flatMap((shell) =>
                  shell === null || shell.projectId !== request.projectId
                    ? Effect.fail(
                        new ThreadManagementService.ThreadManagementThreadNotFoundError({
                          threadId: request.threadId,
                          projectId: request.projectId,
                        }),
                      )
                    : Queue.offer(sent, {
                        projectId: request.projectId,
                        threadId: request.threadId,
                      }).pipe(Effect.andThen(Effect.die("synthetic send"))),
                ),
              ),
          }),
          processRunner: {
            run: ({ cwd }) =>
              Queue.offer(gateCwds, cwd).pipe(
                Effect.andThen(Ref.get(dirARef)),
                Effect.flatMap((dirA) =>
                  cwd === dirA
                    ? moveAt === "gate"
                      ? Deferred.succeed(gateEntered, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseGate)),
                          Effect.as(processRunOutput(0)),
                        )
                      : Effect.succeed(processRunOutput(0))
                    : Ref.get(projectBExit).pipe(Effect.map(processRunOutput)),
                ),
              ),
          },
        });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: `t3-gate-gap-${moveAt}-` });
          const rawDirA = path.join(root, "project-a");
          const rawDirB = path.join(root, "project-b");
          yield* fs.makeDirectory(rawDirA);
          yield* fs.makeDirectory(rawDirB);
          const dirA = yield* fs.realPath(rawDirA);
          const dirB = yield* fs.realPath(rawDirB);
          yield* Ref.set(dirARef, dirA);
          const sql = yield* SqlClient.SqlClient;
          const eventSink = yield* EventSink.EventSinkV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* Ref.set(orchestratorRef, orchestrator);
          const now = DateTime.makeUnsafe("2026-11-01T08:00:00.000Z");
          yield* sql`INSERT INTO projection_projects ${sql.insert({
            project_id: projectA,
            title: "Project A",
            workspace_root: dirA,
            scripts_json: "[]",
            created_at: "2026-11-01T08:00:00.000Z",
            updated_at: "2026-11-01T08:00:00.000Z",
          })}`;
          yield* sql`INSERT INTO projection_projects ${sql.insert({
            project_id: projectB,
            title: "Project B",
            workspace_root: dirB,
            scripts_json: "[]",
            created_at: "2026-11-01T08:00:00.000Z",
            updated_at: "2026-11-01T08:00:00.000Z",
          })}`;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`seed:thread-gap-${moveAt}`),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: {
                  id: threadId,
                  projectId: projectA,
                  title: "Moved gated thread without task sync",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5.4",
                  },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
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
          const { task } = yield* service.upsert(
            yield* decodeInput({
              ...input,
              id: ScheduledTaskId.make(`task-gap-${moveAt}`),
              projectId: projectA,
              threadId,
              gateScript: "test -f ready",
              schedule: { type: "interval", everyMs: 60_000 },
            }),
          );

          yield* TestClock.adjust("66 seconds");
          if (moveAt === "gate") {
            yield* Deferred.await(gateEntered);
            expect(yield* Queue.take(gateCwds)).toBe(dirA);

            // Commit only the thread move so the task row still points at project A.
            yield* orchestrator.dispatch({
              type: "thread.workspace.move",
              commandId: CommandId.make("move-thread-gap-gate"),
              threadId,
              projectId: projectB,
              worktreePath: null,
              expectedProjectId: projectA,
              expectedWorktreePath: null,
            });
            expect((yield* service.list()).tasks[0]?.projectId).toBe(projectA);
            yield* Deferred.succeed(releaseGate, undefined);
          } else {
            let firstGateCwd: Option.Option<string | undefined> = Option.none();
            for (let tick = 0; tick < 5 && Option.isNone(firstGateCwd); tick += 1) {
              firstGateCwd = yield* Queue.poll(gateCwds);
              if (Option.isNone(firstGateCwd)) yield* TestClock.adjust("5 seconds");
            }
            expect(Option.getOrUndefined(firstGateCwd)).toBe(dirA);
            let firstAttempt: Option.Option<{
              readonly projectId: ProjectId;
              readonly threadId: ThreadId;
            }> = Option.none();
            for (let tick = 0; tick < 5 && Option.isNone(firstAttempt); tick += 1) {
              firstAttempt = yield* Queue.poll(sendAttempts);
              if (Option.isNone(firstAttempt)) yield* TestClock.adjust("5 seconds");
            }
            expect(Option.getOrUndefined(firstAttempt)).toEqual({
              projectId: projectA,
              threadId,
            });
            // Deferral must leave the task due without retrying in project B or counting a run.
            yield* service.subscribeList().pipe(
              Stream.filter(({ tasks }) => tasks[0]?.lastRunStatus !== "running"),
              Stream.runHead,
            );
            const deferred = (yield* service.list()).tasks[0];
            expect(deferred?.projectId).toBe(projectA);
            expect(deferred?.lastRunStatus).toBe("never");
            expect(deferred?.runCount).toBe(0);
          }

          let nextCwd: Option.Option<string | undefined> = Option.none();
          for (let tick = 0; tick < 5 && Option.isNone(nextCwd); tick += 1) {
            yield* TestClock.adjust("5 seconds");
            nextCwd = yield* Queue.poll(gateCwds);
          }
          expect(yield* Queue.clear(sendAttempts)).toEqual([]);
          expect(yield* Queue.clear(sent)).toEqual([]);
          expect(Option.getOrUndefined(nextCwd)).toBe(dirB);
          yield* service.subscribeList().pipe(
            Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== task.nextRunAt),
            Stream.runHead,
          );
          expect(yield* Queue.clear(sent)).toEqual([]);

          yield* Ref.set(projectBExit, 0);
          let retryCwd: Option.Option<string | undefined> = Option.none();
          for (let tick = 0; tick < 15 && Option.isNone(retryCwd); tick += 1) {
            yield* TestClock.adjust("5 seconds");
            retryCwd = yield* Queue.poll(gateCwds);
          }
          expect(Option.getOrUndefined(retryCwd)).toBe(dirB);
          // Even with the task row still naming project A, send must target checked project B.
          expect(yield* Queue.take(sent)).toEqual({ projectId: projectB, threadId });
        }).pipe(Effect.provide(gatedLayer), Effect.scoped, Effect.provide(NodeServices.layer));
      }
    }),
);

it.effect("defers only an uncommitted gated send when the thread moves around dispatch", () =>
  Effect.gen(function* () {
    for (const moveAt of ["before_lock", "after_commit"] as const) {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const projectA = ProjectId.make(`project-lock-a-${moveAt}`);
      const projectB = ProjectId.make(`project-lock-b-${moveAt}`);
      const threadId = ThreadId.make(`thread-lock-${moveAt}`);
      const gateCwds = yield* Queue.unbounded<string | undefined>();
      const dirARef = yield* Ref.make("");
      const projectBExit = yield* Ref.make(1);
      const moved = yield* Ref.make(false);
      const dispatchAttempted = yield* Deferred.make<void>();
      const gatedLayer = makeScheduledTaskServiceLayer({
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
        }),
        processRunner: {
          run: ({ cwd }) =>
            Queue.offer(gateCwds, cwd).pipe(
              Effect.andThen(Ref.get(dirARef)),
              Effect.flatMap((dirA) =>
                cwd === dirA
                  ? Effect.succeed(processRunOutput(0))
                  : Ref.get(projectBExit).pipe(Effect.map(processRunOutput)),
              ),
            ),
        },
      });
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: `t3-gate-lock-${moveAt}-` });
        const rawDirA = path.join(root, "project-a");
        const rawDirB = path.join(root, "project-b");
        yield* fs.makeDirectory(rawDirA);
        yield* fs.makeDirectory(rawDirB);
        const dirA = yield* fs.realPath(rawDirA);
        const dirB = yield* fs.realPath(rawDirB);
        yield* Ref.set(dirARef, dirA);
        const sql = yield* SqlClient.SqlClient;
        const eventSink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = DateTime.makeUnsafe("2026-11-01T08:00:00.000Z");
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: projectA,
          title: "Project A",
          workspace_root: dirA,
          scripts_json: "[]",
          created_at: "2026-11-01T08:00:00.000Z",
          updated_at: "2026-11-01T08:00:00.000Z",
        })}`;
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: projectB,
          title: "Project B",
          workspace_root: dirB,
          scripts_json: "[]",
          created_at: "2026-11-01T08:00:00.000Z",
          updated_at: "2026-11-01T08:00:00.000Z",
        })}`;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`seed:thread-lock-${moveAt}`),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: {
                id: threadId,
                projectId: projectA,
                title: "Thread moving around dispatch lock",
                providerInstanceId: ProviderInstanceId.make("codex"),
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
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

        const realDispatch = orchestrator.dispatch;
        const moveThread = realDispatch({
          type: "thread.workspace.move",
          commandId: CommandId.make(`move-lock-${moveAt}`),
          threadId,
          projectId: projectB,
          worktreePath: null,
          expectedProjectId: projectA,
          expectedWorktreePath: null,
        });
        const spy = vi.spyOn(orchestrator, "dispatch").mockImplementation((command) => {
          if (command.type !== "message.dispatch") return realDispatch(command);
          return Ref.modify(moved, (already) => [!already, true]).pipe(
            Effect.flatMap((shouldMove) => {
              if (!shouldMove) return realDispatch(command);
              if (moveAt === "before_lock") {
                return moveThread.pipe(
                  Effect.andThen(Deferred.succeed(dispatchAttempted, undefined)),
                  Effect.andThen(realDispatch(command)),
                );
              }
              return realDispatch(command).pipe(
                Effect.tap(() =>
                  orchestrator.getThreadProjection(threadId).pipe(
                    Effect.flatMap((projection) => {
                      const run = projection.runs[0];
                      return run === undefined
                        ? Effect.die("expected committed run before post-dispatch move")
                        : eventSink
                            .write({
                              events: [
                                {
                                  id: EventId.make(`complete-lock-${moveAt}`),
                                  type: "run.updated",
                                  threadId,
                                  runId: run.id,
                                  occurredAt: now,
                                  payload: { ...run, status: "completed", completedAt: now },
                                },
                              ],
                            })
                            .pipe(Effect.orDie);
                    }),
                  ),
                ),
                Effect.tap(() => moveThread),
                Effect.tap(() => Deferred.succeed(dispatchAttempted, undefined)),
              );
            }),
          );
        });

        yield* Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          yield* service.upsert(
            yield* decodeInput({
              ...input,
              id: ScheduledTaskId.make(`task-lock-${moveAt}`),
              projectId: projectA,
              threadId,
              gateScript: "test -f ready",
              schedule: { type: "interval", everyMs: 60_000 },
            }),
          );

          yield* TestClock.adjust("66 seconds");
          yield* Deferred.await(dispatchAttempted);
          expect(yield* Queue.take(gateCwds)).toBe(dirA);

          yield* service.subscribeList().pipe(
            Stream.filter(({ tasks }) => tasks[0]?.lastRunStatus !== "running"),
            Stream.runHead,
          );
          const after = (yield* service.list()).tasks[0];
          const projection = yield* orchestrator.getThreadProjection(threadId);
          expect(projection.thread.projectId).toBe(projectB);

          if (moveAt === "before_lock") {
            expect(projection.messages).toEqual([]);
            expect(projection.runs).toEqual([]);
            expect(after?.lastRunStatus).toBe("never");
            expect(after?.runCount).toBe(0);

            let nextCwd: Option.Option<string | undefined> = Option.none();
            for (let tick = 0; tick < 5 && Option.isNone(nextCwd); tick += 1) {
              yield* TestClock.adjust("5 seconds");
              nextCwd = yield* Queue.poll(gateCwds);
            }
            expect(Option.getOrUndefined(nextCwd)).toBe(dirB);
            expect((yield* orchestrator.getThreadProjection(threadId)).messages).toEqual([]);

            yield* Ref.set(projectBExit, 0);
            let retryCwd: Option.Option<string | undefined> = Option.none();
            for (let tick = 0; tick < 15 && Option.isNone(retryCwd); tick += 1) {
              yield* TestClock.adjust("5 seconds");
              retryCwd = yield* Queue.poll(gateCwds);
            }
            expect(Option.getOrUndefined(retryCwd)).toBe(dirB);
            yield* service.subscribeList().pipe(
              Stream.filter(({ tasks }) => tasks[0]?.runCount === 1),
              Stream.runHead,
            );
            expect((yield* orchestrator.getThreadProjection(threadId)).messages).toHaveLength(1);
          } else {
            // The send already committed in A before the post-dispatch read failed.
            expect(after?.lastRunStatus).toBe("succeeded");
            expect(after?.runCount).toBe(1);
            expect(projection.messages).toHaveLength(1);
            expect(projection.runs).toHaveLength(1);
          }
        }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
      }).pipe(Effect.provide(gatedLayer), Effect.scoped, Effect.provide(NodeServices.layer));
    }
  }),
);
