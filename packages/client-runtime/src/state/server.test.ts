import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerConfigStreamEvent } from "@t3tools/contracts/server";
import { UsageDay, type UsageSummary } from "@t3tools/contracts/usage";
import type {
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
  WorkflowRunsUpdate,
  WorkflowStep,
} from "@t3tools/contracts/workflow";
import { describe, expect, it } from "@effect/vitest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  createServerEnvironmentAtoms,
  diagnosticsHistorySinceTimestamp,
  hydrateUsageSummary,
  isLegacyUpdateHandoffLoss,
  matchesServerUpdateReadyEvent,
  mergeIncrementalDiagnosticsBuckets,
  nudgeReconnectDuringUpdateRestart,
  resolveServerUpdateProgressResult,
  serverUpdateStateAtom,
  splitMoreInfoLink,
  type ThreadListSettings,
  validateServerUpdateReadyEvent,
  waitForDesktopUpdateTarget,
} from "./server.ts";
import {
  recordFetchedWorkspaceSnapshot,
  resolveServerConfigValue,
  withFetchedWorkspaceSnapshots,
} from "./environmentServers.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import type { ServerConfigProjection } from "./serverConfigProjection.ts";

const CONFIG = {
  availableEditors: [],
  issues: [],
  keybindings: {},
  keybindingsConfigPath: null,
  observability: null,
  providers: [],
  settings: {},
  environment: { capabilities: { environmentThemes: true } },
} as unknown as ServerConfig;

const snapshotEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

const registryOf = (
  entries: SubscriptionRef.SubscriptionRef<ReadonlyMap<EnvironmentId, unknown>>,
) =>
  Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
    entries,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
const cacheOf = (cache: Partial<Persistence.EnvironmentCacheStore["Service"]>) =>
  Layer.succeed(
    Persistence.EnvironmentCacheStore,
    cache as Persistence.EnvironmentCacheStore["Service"],
  );

it.effect("hides tagged threads from the first read, before an environment's config loads", () =>
  Effect.gen(function* () {
    const settings = (hiddenThreadTags: ReadonlyArray<string>) => ({
      hideTaggedThreads: true,
      hiddenThreadTags,
      threadGroupsEnabled: true,
      snoozePresets: [],
    });
    const projection = yield* SubscriptionRef.make(Option.none<ServerConfigProjection>());
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentServers.EnvironmentServers, {
          projection: () => SubscriptionRef.changes(projection),
          workspaceSnapshots: () => Stream.empty,
        } as unknown as EnvironmentServers.EnvironmentServers["Service"]),
        registryOf(yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, unknown>>(new Map())),
        cacheOf({}),
      ),
    );
    const startup = Atom.make(
      new Map<EnvironmentId, ThreadListSettings>([[ENVIRONMENT_ID, settings([" private"])]]),
    );
    const atoms = createServerEnvironmentAtoms(runtime, {
      initialConfigValueAtom: () => Atom.make(null),
      startupListSettingsAtom: startup,
    });
    const openList = Effect.fn("openList")(function* () {
      const registry = AtomRegistry.make();
      const seen = yield* Queue.unbounded<ReadonlyArray<string> | null>();
      registry.subscribe(
        atoms.hiddenThreadTagsAtom(ENVIRONMENT_ID),
        (tags) => Queue.offerUnsafe(seen, tags),
        { immediate: true },
      );
      return { registry, seen };
    });
    const readConfig = (hiddenTags: ReadonlyArray<string>, source: "cache" | "live") => {
      const config = { ...CONFIG, settings: settings(hiddenTags) } as unknown as ServerConfig;
      return SubscriptionRef.set(
        projection,
        Option.some({ config, latestEvent: snapshotEvent(config), source }),
      );
    };
    const { registry, seen } = yield* openList();
    // A host without these settings, as the web app is, would show the threads until the config.
    expect(registry.get(atoms.threadGroupsEnabledAtom(ENVIRONMENT_ID))).toBe(true);
    expect(registry.get(atoms.hiddenThreadTagsAtom(EnvironmentId.make("unknown")))).toBeNull();

    yield* readConfig(["secret"], "live");
    expect(yield* Queue.takeN(seen, 2)).toEqual([["private"], ["secret"]]);
    registry.dispose();

    // The list opens again offline: it starts from the last filter, not from the launch's.
    yield* SubscriptionRef.set(projection, Option.none());
    const reopened = yield* openList();
    expect(yield* Queue.take(reopened.seen)).toEqual(["secret"]);
    // A cached config is newer than what the launch knew, so that one counts as well.
    yield* readConfig(["secret", "work"], "cache");
    expect(yield* Queue.take(reopened.seen)).toEqual(["secret", "work"]);
    reopened.registry.dispose();
  }),
);

it.effect("does not save the config of an environment that was removed", () =>
  Effect.gen(function* () {
    const provider = {
      instanceId: ProviderInstanceId.make("codex"),
      catalogDigest: "catalog-1",
    } as ServerConfig["providers"][number];
    const cached = { ...CONFIG, providers: [provider] } as ServerConfig;
    for (const removed of [false, true]) {
      const saved: Array<ServerConfig> = [];
      const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, unknown>>(
        new Map([[ENVIRONMENT_ID, {}]]),
      );
      const scope = yield* Scope.make();
      const state = yield* EnvironmentServers.makeEnvironmentServerConfigState(
        {},
        // A change that is not saved yet when the state closes.
        Stream.make([
          { instanceId: provider.instanceId, digest: "catalog-1", slashCommands: [], skills: [] },
        ]),
      ).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, {
          target: { environmentId: ENVIRONMENT_ID },
          session: yield* SubscriptionRef.make(Option.none()),
        } as never),
        Effect.provide(
          Layer.mergeAll(
            registryOf(entries),
            cacheOf({
              loadServerConfig: () => Effect.succeedSome(cached),
              saveServerConfig: (_environmentId, config) => Effect.sync(() => saved.push(config)),
            }),
          ),
        ),
        Scope.provide(scope),
      );
      yield* SubscriptionRef.changes(state).pipe(
        Stream.filter((current) =>
          Option.exists(current, ({ config }) => config.providers[0] !== provider),
        ),
        Stream.runHead,
      );
      if (removed) yield* SubscriptionRef.set(entries, new Map());
      yield* Scope.close(scope, Exit.void);
      expect(saved).toHaveLength(removed ? 0 : 1);
    }
  }),
);

it.effect("reads the saved skill names once, and never over the names of a newer scan", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex");
    const mentions = (...names: ReadonlyArray<string>) => [
      {
        instanceId,
        checkedAt: "2026-07-29T12:00:00.000Z",
        skills: names.map((name) => ({ name })),
      },
    ];
    const reads = yield* Queue.unbounded<Deferred.Deferred<Option.Option<string>>>();
    const saves: Array<string> = [];
    const layer = EnvironmentServers.layer({}).pipe(
      Layer.provide(
        Layer.mergeAll(
          registryOf(
            yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, unknown>>(
              new Map([[ENVIRONMENT_ID, {}]]),
            ),
          ),
          cacheOf({}),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const servers = yield* EnvironmentServers.EnvironmentServers;
      const readNames = servers.skillMentions(ENVIRONMENT_ID).pipe(
        Stream.runHead,
        Effect.map((held) => Option.getOrThrow(held)[0]?.skills.map(({ name }) => name)),
      );
      // The thread that shows the names closes while storage is slow.
      const closed = yield* Effect.forkChild(readNames, { startImmediately: true });
      const first = yield* Queue.take(reads);
      yield* Fiber.interrupt(closed).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;

      const scan = { cwd: "/repo", checkedAt: "2026-07-30T12:00:00.000Z", slashCommands: [] };
      const refreshed = yield* servers
        .recordProviderRefresh(ENVIRONMENT_ID, {
          instanceId,
          cwd: "/repo",
          fresh: true,
          providers: [
            {
              instanceId,
              workspaceSnapshots: [
                {
                  ...scan,
                  skills: [{ name: "new", path: "/skills/new", enabled: true, scope: "user" }],
                },
              ],
            } as unknown as ServerConfig["providers"][number],
          ],
          startedProvider: undefined,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;
      const saved = Option.some(JSON.stringify(mentions("old")));
      // A second read, if there is one, answers before the first.
      for (const read of yield* Queue.clear(reads)) yield* Deferred.succeed(read, saved);
      const open = yield* Effect.forkChild(readNames, { startImmediately: true });
      yield* Deferred.succeed(first, saved);
      yield* Fiber.join(refreshed);
      yield* Fiber.join(open);
      yield* Effect.yieldNow;
      expect(yield* readNames).toEqual(["new"]);
      expect(yield* Queue.size(reads)).toBe(0);
      expect(saves).toHaveLength(1);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(EnvironmentQueryStore, {
        load: () =>
          Deferred.make<Option.Option<string>>().pipe(
            Effect.tap((read) => Queue.offer(reads, read)),
            Effect.flatMap(Deferred.await),
          ),
        save: (_environmentId, _key, payload) => Effect.sync(() => saves.push(payload)),
      }),
    );
  }),
);

describe("update restart reconnect nudges", () => {
  it.effect("retries a desktop commit that was lost before delivery", () =>
    Effect.gen(function* () {
      const readyEvents =
        yield* Queue.unbounded<Parameters<typeof matchesServerUpdateReadyEvent>[1]>();
      const ready = (serverVersion: string) =>
        ({
          version: 1 as const,
          sequence: 1,
          type: "ready" as const,
          payload: {
            at: "2026-09-01T00:00:00.000Z",
            environment: { serverVersion },
          },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];
      yield* Queue.offerAll(readyEvents, [ready("0.0.30"), ready("0.0.31")]);
      const retries = yield* Ref.make(0);
      const disconnect = new RpcClientError.RpcClientError({
        reason: new Socket.SocketCloseError({ code: 1006 }),
      });

      const result = yield* waitForDesktopUpdateTarget(
        "0.0.31",
        Queue.take(readyEvents),
        Ref.update(retries, (count) => count + 1).pipe(Effect.andThen(Effect.fail(disconnect))),
      );

      expect(result.payload.environment.serverVersion).toBe("0.0.31");
      expect(yield* Ref.get(retries)).toBe(1);
    }),
  );

  it.effect("retries rejected credentials only while the update restart is in progress", () =>
    Effect.gen(function* () {
      const retries = yield* Ref.make(0);

      yield* nudgeReconnectDuringUpdateRestart({
        stateChanges: Stream.fromIterable([
          { phase: "blocked", lastFailure: { reason: "permission" } },
          {
            phase: "blocked",
            lastFailure: {
              reason: "authentication",
              detail: "The environment credential is invalid.",
            },
          },
          { phase: "blocked", lastFailure: { reason: "configuration" } },
        ]),
        retryNow: Ref.update(retries, (count) => count + 1),
        interval: Duration.zero,
      });

      expect(yield* Ref.get(retries)).toBe(1);
    }),
  );
});

it("keeps a running server update after the screen showing it closes", () => {
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      task();
      return () => {};
    },
  });
  const stateAtom = serverUpdateStateAtom(ENVIRONMENT_ID);
  const running = {
    status: "running",
    stage: "downloading",
    fromVersion: "0.0.30",
    targetVersion: "0.0.31",
  } as const;
  const unmount = registry.mount(stateAtom);
  registry.set(stateAtom, running);
  unmount();

  expect(registry.get(stateAtom)).toEqual(running);
  registry.dispose();
});

describe("server state projection", () => {
  it("only treats a legacy transport interruption as an unacknowledged handoff", () => {
    expect(isLegacyUpdateHandoffLoss(Cause.interrupt(1))).toBe(true);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new Socket.SocketCloseError({ code: 1006 }),
          }),
        ),
      ),
    ).toBe(true);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new Socket.SocketOpenError({
              kind: "Unknown",
              cause: new Error("connection refused"),
            }),
          }),
        ),
      ),
    ).toBe(false);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "incompatible protocol",
              cause: new Error("invalid response"),
            }),
          }),
        ),
      ),
    ).toBe(false);
    expect(isLegacyUpdateHandoffLoss(Cause.fail(new Error("Install failed.")))).toBe(false);
  });

  it.effect("resumes after the progress stream disconnects following completion", () => {
    const result = {
      targetVersion: "0.0.31",
      method: "respawn" as const,
    };
    const disconnect = new RpcClientError.RpcClientError({
      reason: new Socket.SocketCloseError({ code: 1006 }),
    });

    return Effect.gen(function* () {
      const resumed = yield* resolveServerUpdateProgressResult(
        result.targetVersion,
        Option.some(result),
        Exit.fail(disconnect),
      );
      expect(resumed).toEqual(result);
    });
  });

  it.effect("correlates launcher outcomes and fails immediately after rollback", () =>
    Effect.gen(function* () {
      const result = {
        targetVersion: "0.0.31",
        method: "boot-service" as const,
        updateId: "update-1",
      };
      const ready = (status: "committed" | "rolled-back") =>
        ({
          version: 1 as const,
          sequence: 1,
          type: "ready" as const,
          payload: {
            at: "2026-08-01T00:00:00.000Z",
            environment: { serverVersion: status === "committed" ? "0.0.31" : "0.0.30" },
            updateOutcome: {
              id: "update-1",
              fromVersion: "0.0.30",
              targetVersion: "0.0.31",
              status,
              ...(status === "rolled-back" ? { reason: "prepared-timeout" } : {}),
            },
          },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];

      expect(matchesServerUpdateReadyEvent(result, ready("committed"))).toBe(true);
      yield* validateServerUpdateReadyEvent(result, ready("committed"));
      const rollback = yield* Effect.flip(
        validateServerUpdateReadyEvent(result, ready("rolled-back")),
      );
      expect(rollback.message).toBe("prepared-timeout");
      const foreign = ready("rolled-back");
      const foreignRollback = yield* Effect.flip(
        validateServerUpdateReadyEvent(result, {
          ...foreign,
          payload: {
            ...foreign.payload,
            updateOutcome: { ...foreign.payload.updateOutcome!, id: "manual-1" },
          },
        }),
      );
      expect(foreignRollback).toMatchObject({
        status: "failed",
        reason: "The service launcher resumed without committing the requested server version.",
      });
    }),
  );

  it("splits a trailing T3 docs More info link and rejects other or unsafe URLs", () => {
    const url =
      "https://github.com/pingdotgg/t3code/blob/main/docs/user/updating.md#update-refused-old-service-launcher";
    expect(splitMoreInfoLink(`Server update failed: Restart first. More info: ${url}`)).toEqual({
      text: "Server update failed: Restart first.",
      moreInfoUrl: url,
    });
    expect(splitMoreInfoLink("Server update failed: Disk full.")).toEqual({
      text: "Server update failed: Disk full.",
      moreInfoUrl: null,
    });
    expect(splitMoreInfoLink("Failed. More info: javascript:alert(1)")).toEqual({
      text: "Failed. More info: javascript:alert(1)",
      moreInfoUrl: null,
    });
    expect(splitMoreInfoLink("Failed. More info: https://example.com/phish")).toEqual({
      text: "Failed. More info: https://example.com/phish",
      moreInfoUrl: null,
    });
    expect(
      splitMoreInfoLink(
        "Failed. More info: https://github.com/pingdotgg/t3code/blob/main/docs/../../evil",
      ),
    ).toEqual({
      text: "Failed. More info: https://github.com/pingdotgg/t3code/blob/main/docs/../../evil",
      moreInfoUrl: null,
    });
  });

  it("prefers an active session config over cache until a live event arrives", () => {
    const config = (source: string, serverVersion: string) =>
      ({
        ...CONFIG,
        environment: { serverVersion },
        settings: { source },
      }) as unknown as ServerConfig;
    const cached = config("cache", "0.0.29");
    const staleLive = config("stale-live", "0.0.29");
    const initial = config("session", "0.0.30");
    const live = config("live", "0.0.30");

    expect(
      resolveServerConfigValue(
        {
          config: cached,
          latestEvent: snapshotEvent(cached),
          source: "cache",
        },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        {
          config: staleLive,
          latestEvent: snapshotEvent(staleLive),
          source: "live",
        },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        {
          config: live,
          latestEvent: snapshotEvent(live),
          source: "live",
        },
        initial,
      ),
    ).toBe(live);
  });

  it("merges fetched workspace snapshots only from servers that omit them", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const codex = ProviderInstanceId.make("codex");
    const snapshot = (cwd: string, command: string) => ({
      cwd,
      checkedAt: "2026-10-25T00:00:00.000Z",
      slashCommands: [{ name: command }],
      skills: [],
    });
    const provider = (
      instanceId: ProviderInstanceId,
      workspaceSnapshots?: ReadonlyArray<ReturnType<typeof snapshot>>,
      slashCommands: ReadonlyArray<{ readonly name: string }> = [],
    ) =>
      ({
        instanceId,
        enabled: true,
        slashCommands,
        skills: [],
        ...(workspaceSnapshots ? { workspaceSnapshots } : {}),
      }) as unknown as ServerConfig["providers"][number];
    const configWith = (onDemand: boolean, providers: ServerConfig["providers"]) =>
      ({
        ...CONFIG,
        environment: { capabilities: { providerWorkspaceSnapshotsOnDemand: onDemand } },
        providers,
      }) as unknown as ServerConfig;
    const claudeA = snapshot("/a", "claude");
    const record = (
      current: Parameters<typeof recordFetchedWorkspaceSnapshot>[0],
      instanceId: ProviderInstanceId,
      fresh: boolean,
      reply: ServerConfig["providers"],
    ) =>
      recordFetchedWorkspaceSnapshot(
        current,
        { instanceId, cwd: "/a", fresh },
        reply,
        provider(instanceId),
      );

    let fetched = record([], claude, false, [provider(claude, [claudeA])]);
    fetched = record(fetched, codex, false, [provider(codex, [snapshot("/a", "codex")])]);
    const merged = withFetchedWorkspaceSnapshots(
      configWith(true, [provider(claude), provider(codex)]),
      fetched,
    );
    expect(merged.providers[0]?.workspaceSnapshots).toEqual([claudeA]);
    // An unchanged answer keeps the cache, so config readers do not re-render.
    expect(
      record(fetched, claude, false, [
        provider(claude, [JSON.parse(JSON.stringify(claudeA)) as typeof claudeA]),
      ]),
    ).toBe(fetched);

    // Health checks and usage updates leave the snapshot in place.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [
          { ...provider(claude), checkedAt: "2026-10-25T00:09:00.000Z", usageLimits: {} },
        ] as unknown as ServerConfig["providers"]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toEqual([claudeA]);

    // New provider-wide commands, such as a live session's, retire the old snapshot.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [provider(claude, undefined, [{ name: "live" }])]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toBeUndefined();

    // A server rescan that changed the skills retires the snapshot fetched before it.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [
          { ...provider(claude), workspaceRescannedAt: "2026-10-25T00:09:00.000Z" },
        ] as unknown as ServerConfig["providers"]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toBeUndefined();

    // A catalog digest stands for the lists: loading them keeps the snapshot, a new digest retires it.
    const digested = (catalogDigest: string, slashCommands: ReadonlyArray<{ name: string }> = []) =>
      ({ ...provider(claude, undefined, slashCommands), catalogDigest }) as ReturnType<
        typeof provider
      >;
    const fetchedByDigest = recordFetchedWorkspaceSnapshot(
      [],
      { instanceId: claude, cwd: "/a", fresh: false },
      [provider(claude, [claudeA])],
      digested("d1"),
    );
    const snapshotsFor = (current: ReturnType<typeof provider>) =>
      withFetchedWorkspaceSnapshots(configWith(true, [current]), fetchedByDigest).providers[0]
        ?.workspaceSnapshots;
    expect(snapshotsFor(digested("d1", [{ name: "loaded" }]))).toEqual([claudeA]);
    expect(snapshotsFor(digested("d2"))).toBeUndefined();

    // Older servers send every snapshot and every drop; their config stands.
    const legacy = configWith(false, [provider(claude)]);
    expect(withFetchedWorkspaceSnapshots(legacy, fetched)).toBe(legacy);

    // A fresh scan drops the cwd's other provider snapshots, as the server does.
    expect(record(fetched, claude, true, [])).toEqual([]);
  });
});

describe("resource telemetry history", () => {
  it("requests full history after a read with no retained samples so recovered samples backfill", () => {
    const lastBucketStartMs = Date.parse("2026-06-17T12:00:50.000Z");
    const previous = (retainedSampleCount: number) =>
      Option.some({
        windowMs: 60_000,
        bucketMs: 10_000,
        retainedSampleCount,
        buckets: [{ startedAt: DateTime.makeUnsafe(lastBucketStartMs) }],
      });
    expect(diagnosticsHistorySinceTimestamp(previous(0), {})).toBeUndefined();
    expect(diagnosticsHistorySinceTimestamp(previous(3), {})).toBe(lastBucketStartMs);
  });

  it("rejects incremental merge when windowStartMs cuts through a retained bucket without replacement", () => {
    const baseMs = Date.parse("2026-06-17T12:00:00.000Z");
    const bucket = (startOffsetMs: number, endOffsetMs: number, avgCpuPercent: number) => ({
      startedAt: DateTime.makeUnsafe(baseMs + startOffsetMs),
      endedAt: DateTime.makeUnsafe(baseMs + endOffsetMs),
      avgCpuPercent,
    });
    const merged = mergeIncrementalDiagnosticsBuckets(
      Option.some({
        windowMs: 30_000,
        bucketMs: 10_000,
        buckets: [bucket(0, 10_000, 10), bucket(10_000, 20_000, 50), bucket(20_000, 30_000, 30)],
      }),
      {
        readAt: DateTime.makeUnsafe(baseMs + 42_000),
        windowMs: 30_000,
        bucketMs: 10_000,
        incremental: true,
        buckets: [
          bucket(20_000, 30_000, 30),
          bucket(30_000, 40_000, 40),
          bucket(40_000, 42_000, 42),
        ],
      },
    );
    expect(merged).toBeNull();
  });
});

describe("usage summary revision deduplication", () => {
  it("hydrateUsageSummary reuses cached buckets only when notModified matches base.revision", () => {
    const bucket = {
      day: UsageDay.make("2026-08-01"),
      provider: "claude" as const,
      model: "claude-fable-5",
      totals: {
        uncachedInputTokens: 10,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 5,
        reasoningTokens: 0,
      },
      costUsd: 0.01,
      cacheSavingsUsd: 0,
      costSource: "modelPriced" as const,
      records: 1,
      unpricedRecords: 0,
      sessions: 1,
    };
    const base: UsageSummary = {
      contractVersion: 6,
      readAt: "2026-08-01T10:00:00.000Z",
      timeZone: "UTC",
      sinceDay: UsageDay.make("2026-08-01"),
      untilDay: UsageDay.make("2026-08-01"),
      buckets: [bucket],
      sources: [],
      pricing: {
        status: "fresh",
        source: "litellm",
        fetchedAt: "2026-08-01T09:00:00.000Z",
        knownModels: 1,
      },
      scanDurationMs: 10,
      revision: "rev-2",
    };

    // Matching revision hydrates cached buckets and strips notModified.
    const matched = hydrateUsageSummary(
      { ...base, buckets: [], revision: "rev-2", notModified: true },
      base,
    );
    expect(matched.buckets).toEqual([bucket]);
    expect(matched.notModified).toBeUndefined();

    // Mismatched revision must NOT attach base's buckets from a different revision.
    const mismatchedReply: UsageSummary = {
      ...base,
      buckets: [],
      revision: "rev-1",
      notModified: true,
    };
    expect(hydrateUsageSummary(mismatchedReply, base)).toBe(mismatchedReply);

    // Null base or missing revision returns the reply unchanged.
    expect(hydrateUsageSummary(mismatchedReply, null)).toBe(mismatchedReply);
    const { revision: _ignoredRevision, ...baseWithoutRevision } = base;
    const missingRevisionReply: UsageSummary = {
      ...baseWithoutRevision,
      buckets: [],
      notModified: true,
    };
    expect(hydrateUsageSummary(missingRevisionReply, baseWithoutRevision)).toBe(
      missingRevisionReply,
    );
  });
});

describe("workflowRun live updates after cancellation", () => {
  const at = (minute: number, second = 0) =>
    `2026-11-01T00:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;
  const makeRun = (runId: string, fields: Partial<WorkflowRun> = {}): WorkflowRun => ({
    runId,
    workflow: "cleanup-flow",
    version: 1,
    title: runId,
    status: "cancelled",
    detail: "cancelled by user",
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: at(0),
    updatedAt: at(1),
    endedAt: at(1),
    ...fields,
  });
  const makeStep = (
    name: string,
    kind: WorkflowStep["kind"],
    status: WorkflowStep["status"],
    fields: Partial<WorkflowStep> = {},
  ): WorkflowStep => ({
    name,
    kind,
    status,
    attempts: 1,
    detail: null,
    threadId: null,
    environmentId: null,
    result: null,
    said: null,
    startedAt: at(1),
    endedAt: status === "running" ? null : at(1, 5),
    ...fields,
  });
  const makeDetail = (run: WorkflowRun, steps: ReadonlyArray<WorkflowStep>): WorkflowRunDetail => ({
    run,
    steps: [...steps],
    references: [],
  });
  const makeHarness = Effect.fn("workflowRunCancelHarness")(function* (
    initialSnapshot: WorkflowRunsSnapshot,
    initialDetail: WorkflowRunDetail,
  ) {
    const updates = yield* Queue.unbounded<WorkflowRunsUpdate>();
    const currentSnapshot = yield* Ref.make(initialSnapshot);
    const currentDetail = yield* Ref.make(initialDetail);
    const getCalls = yield* Ref.make(0);
    const makeSession = () => ({
      initialConfig: Effect.succeed(CONFIG),
      client: {
        [WS_METHODS.workflowsSubscribe]: () =>
          Stream.concat(Stream.fromEffect(Ref.get(currentSnapshot)), Stream.fromQueue(updates)),
        [WS_METHODS.workflowsGet]: () =>
          Ref.updateAndGet(getCalls, (count) => count + 1).pipe(
            Effect.andThen(Ref.get(currentDetail)),
          ),
      },
    });
    const session = makeSession();
    const supervisorState = yield* SubscriptionRef.make({
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    });
    const supervisorSession = yield* SubscriptionRef.make(Option.some(session));
    const supervisor = {
      target: {
        environmentId: ENVIRONMENT_ID,
        label: "Test",
        httpBaseUrl: "http://localhost:0",
        wsBaseUrl: "ws://localhost:0",
      },
      state: supervisorState,
      session: supervisorSession,
      prepared: yield* SubscriptionRef.make(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    };
    const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_envId, effect) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisor as never,
      );
    const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
      _envId,
      stream,
    ) =>
      Stream.provideService(
        stream,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisor as never,
      );
    const environmentRegistry = {
      entries: yield* SubscriptionRef.make(
        new Map([[ENVIRONMENT_ID, { target: supervisor.target }]]),
      ),
      run,
      followStream,
      stateChanges: () => SubscriptionRef.changes(supervisorState),
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentServers.EnvironmentServers, {
          projection: () => Stream.empty,
          workspaceSnapshots: () => Stream.empty,
        } as unknown as EnvironmentServers.EnvironmentServers["Service"]),
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        cacheOf({}),
      ),
    );
    const atoms = createServerEnvironmentAtoms(runtime, {
      initialConfigValueAtom: () => Atom.make(null),
    });
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const queryAtom = atoms.workflowRun({
      environmentId: ENVIRONMENT_ID,
      input: { runId: initialDetail.run.runId },
    });
    const unmount = registry.mount(queryAtom);
    yield* Effect.addFinalizer(() => Effect.sync(unmount));
    const waitForDetail = (predicate: (detail: WorkflowRunDetail) => boolean) =>
      Effect.callback<WorkflowRunDetail>((resume) => {
        const check = (result: AsyncResult.AsyncResult<WorkflowRunDetail, unknown>) => {
          const value = Option.getOrUndefined(AsyncResult.value(result));
          if (value !== undefined && predicate(value)) {
            unsub();
            resume(Effect.succeed(value));
          }
        };
        const unsub = registry.subscribe(queryAtom, check, { immediate: true });
        return Effect.sync(unsub);
      });
    return {
      updates,
      currentDetail,
      getCalls,
      registry,
      queryAtom,
      waitForDetail,
      restart: (nextInitial: WorkflowRunsSnapshot) =>
        Ref.set(currentSnapshot, nextInitial).pipe(
          Effect.andThen(SubscriptionRef.set(supervisorSession, Option.some(makeSession()))),
        ),
      settleAndRead: settle.pipe(
        Effect.map(() => Option.getOrUndefined(AsyncResult.value(registry.get(queryAtom)))),
      ),
    };
  });

  const settle = Effect.gen(function* () {
    for (let i = 0; i < 6; i += 1) {
      yield* Effect.promise(() => Promise.resolve());
      yield* Effect.yieldNow;
    }
  });

  it.effect("refreshes a cancelled run when onEnd finishes after cancellation", () =>
    Effect.gen(function* () {
      const baseRun = makeRun("r1", {
        progress: {
          done: 0,
          failed: 1,
          step: { name: "onEnd", kind: "step", status: "running", startedAt: at(1) },
        },
      });
      const harness = yield* makeHarness(
        { workflows: [], runs: [baseRun], questions: [] },
        makeDetail(baseRun, [
          makeStep("ask", "ask", "failed", { detail: "cancelled" }),
          makeStep("onEnd", "step", "running"),
        ]),
      );

      const initial = yield* harness.waitForDetail((d) =>
        d.steps.some((s) => s.name === "onEnd" && s.status === "running"),
      );
      expect(initial.steps.find((s) => s.name === "onEnd")?.status).toBe("running");

      const finishedRun = {
        ...baseRun,
        progress: {
          done: 1,
          failed: 1,
          step: { name: "onEnd", kind: "step", status: "completed", startedAt: at(1) },
        },
      };
      yield* Ref.set(
        harness.currentDetail,
        makeDetail(baseRun, [
          makeStep("ask", "ask", "failed", { detail: "cancelled" }),
          makeStep("onEnd", "step", "completed"),
        ]),
      );
      yield* Queue.offer(harness.updates, {
        _tag: "changed",
        runs: [finishedRun],
        removed: [],
        questions: [],
        closed: [],
      });

      const updated = yield* harness.settleAndRead;
      expect(updated?.steps.find((s) => s.name === "onEnd")?.status).toBe("completed");
    }),
  );

  it.effect("refreshes a cancelled run when a failed onEnd retries and succeeds", () =>
    Effect.gen(function* () {
      const baseRun = makeRun("r-retry", {
        progress: {
          done: 0,
          failed: 2,
          step: { name: "onEnd", kind: "step", status: "failed", startedAt: at(1) },
        },
      });
      const harness = yield* makeHarness(
        { workflows: [], runs: [baseRun], questions: [] },
        makeDetail(baseRun, [
          makeStep("ask", "ask", "failed", { detail: "cancelled" }),
          makeStep("onEnd", "step", "failed", { attempts: 1, detail: "boom" }),
        ]),
      );

      yield* harness.waitForDetail((d) =>
        d.steps.some((s) => s.name === "onEnd" && s.status === "failed"),
      );

      const retriedRun = {
        ...baseRun,
        progress: {
          done: 1,
          failed: 1,
          step: { name: "onEnd", kind: "step", status: "completed", startedAt: at(6) },
        },
      };
      yield* Ref.set(
        harness.currentDetail,
        makeDetail(baseRun, [
          makeStep("ask", "ask", "failed", { detail: "cancelled" }),
          makeStep("onEnd", "step", "completed", { attempts: 2 }),
        ]),
      );
      yield* Queue.offer(harness.updates, {
        _tag: "changed",
        runs: [retriedRun],
        removed: [],
        questions: [],
        closed: [],
      });

      const updated = yield* harness.settleAndRead;
      expect(updated?.steps.find((s) => s.name === "onEnd")?.status).toBe("completed");
    }),
  );

  it.effect("refreshes a cancelled run when a running agent step stops", () =>
    Effect.gen(function* () {
      const baseRun = makeRun("r-agent", {
        progress: {
          done: 0,
          failed: 0,
          step: { name: "work", kind: "agent", status: "running", startedAt: at(0, 10) },
        },
      });
      const harness = yield* makeHarness(
        { workflows: [], runs: [baseRun], questions: [] },
        makeDetail(baseRun, [makeStep("work", "agent", "running", { threadId: "thread-1" })]),
      );

      yield* harness.waitForDetail((d) =>
        d.steps.some((s) => s.name === "work" && s.status === "running"),
      );

      const stoppedRun = {
        ...baseRun,
        progress: {
          done: 0,
          failed: 1,
          step: { name: "work", kind: "agent", status: "failed", startedAt: at(0, 10) },
        },
      };
      yield* Ref.set(
        harness.currentDetail,
        makeDetail(baseRun, [
          makeStep("work", "agent", "failed", { threadId: "thread-1", detail: "cancelled" }),
        ]),
      );
      yield* Queue.offer(harness.updates, {
        _tag: "changed",
        runs: [stoppedRun],
        removed: [],
        questions: [],
        closed: [],
      });

      const updated = yield* harness.settleAndRead;
      expect(updated?.steps.find((s) => s.name === "work")?.status).toBe("failed");
    }),
  );

  it.effect(
    "refreshes a cancelled run when a running queue step closes without progress change",
    () =>
      Effect.gen(function* () {
        const baseRun = makeRun("r-queue", {
          progress: {
            done: 0,
            failed: 0,
            step: { name: "prepare", kind: "step", status: "completed", startedAt: at(0) },
          },
        });
        const harness = yield* makeHarness(
          { workflows: [], runs: [baseRun], questions: [] },
          makeDetail(baseRun, [makeStep("pool", "queue", "running")]),
        );

        yield* harness.waitForDetail((d) =>
          d.steps.some((s) => s.name === "pool" && s.status === "running"),
        );

        yield* Ref.set(
          harness.currentDetail,
          makeDetail(baseRun, [makeStep("pool", "queue", "failed", { detail: "cancelled" })]),
        );
        yield* Queue.offer(harness.updates, {
          _tag: "changed",
          runs: [],
          removed: [],
          questions: [],
          closed: [],
        });

        const updated = yield* harness.settleAndRead;
        expect(updated?.steps.find((s) => s.name === "pool")?.status).toBe("failed");
      }),
  );

  it.effect("does not refetch a cancelled run on unrelated workflow list updates", () =>
    Effect.gen(function* () {
      const baseRun = makeRun("r-quiet", {
        progress: {
          done: 1,
          failed: 1,
          step: { name: "onEnd", kind: "step", status: "completed", startedAt: at(1) },
        },
      });
      const otherRun = makeRun("other", {
        status: "running",
        endedAt: null,
        updatedAt: at(2),
      });
      const harness = yield* makeHarness(
        { workflows: [], runs: [baseRun, otherRun], questions: [] },
        makeDetail(baseRun, [
          makeStep("ask", "ask", "failed", { detail: "cancelled" }),
          makeStep("onEnd", "step", "completed"),
        ]),
      );

      yield* harness.waitForDetail((d) =>
        d.steps.some((s) => s.name === "onEnd" && s.status === "completed"),
      );
      const callsBefore = yield* Ref.get(harness.getCalls);

      yield* Queue.offer(harness.updates, {
        _tag: "changed",
        runs: [{ ...otherRun, updatedAt: at(3) }],
        removed: [],
        questions: [],
        closed: [],
      });
      yield* settle;

      expect(yield* Ref.get(harness.getCalls)).toBe(callsBefore);
    }),
  );

  it.effect(
    "refreshes a cancelled run when onEnd fails again within one debounce while an agent stays running",
    () =>
      Effect.gen(function* () {
        const baseRun = makeRun("r-b1", {
          progress: {
            done: 0,
            failed: 1,
            step: { name: "work", kind: "agent", status: "running", startedAt: at(0, 10) },
          },
        });
        const otherRun = makeRun("other", {
          status: "running",
          endedAt: null,
          updatedAt: at(2),
        });
        const harness = yield* makeHarness(
          { workflows: [], runs: [baseRun, otherRun], questions: [] },
          makeDetail(baseRun, [
            makeStep("work", "agent", "running", { threadId: "remote-1" }),
            makeStep("onEnd", "step", "failed", { attempts: 1, detail: "first error" }),
          ]),
        );

        yield* harness.waitForDetail((d) =>
          d.steps.some((s) => s.name === "onEnd" && s.detail === "first error"),
        );
        const callsBeforeUnrelated = yield* Ref.get(harness.getCalls);

        yield* Queue.offer(harness.updates, {
          _tag: "changed",
          runs: [{ ...otherRun, updatedAt: at(3) }],
          removed: [],
          questions: [],
          closed: [],
          changedRuns: ["other"],
        });
        yield* settle;
        expect(yield* Ref.get(harness.getCalls)).toBe(callsBeforeUnrelated);

        yield* Ref.set(
          harness.currentDetail,
          makeDetail(baseRun, [
            makeStep("work", "agent", "running", { threadId: "remote-1" }),
            makeStep("onEnd", "step", "failed", { attempts: 2, detail: "second error" }),
          ]),
        );
        yield* Queue.offer(harness.updates, {
          _tag: "changed",
          runs: [],
          removed: [],
          questions: [],
          closed: [],
          changedRuns: ["r-b1"],
        });

        const updated = yield* harness.settleAndRead;
        const onEnd = updated?.steps.find((s) => s.name === "onEnd");
        expect(onEnd?.attempts).toBe(2);
        expect(onEnd?.detail).toBe("second error");
      }),
  );

  it.effect(
    "refreshes a cancelled run without onEnd when an in-flight step overwrites cancelled with its failure",
    () =>
      Effect.gen(function* () {
        const baseRun = makeRun("r-b2", {
          progress: {
            done: 0,
            failed: 1,
            step: { name: "work", kind: "step", status: "failed", startedAt: at(0, 10) },
          },
        });
        const harness = yield* makeHarness(
          { workflows: [], runs: [baseRun], questions: [] },
          makeDetail(baseRun, [makeStep("work", "step", "failed", { detail: "cancelled" })]),
        );

        yield* harness.waitForDetail((d) =>
          d.steps.some((s) => s.name === "work" && s.detail === "cancelled"),
        );

        yield* Ref.set(
          harness.currentDetail,
          makeDetail(baseRun, [makeStep("work", "step", "failed", { detail: "disk full" })]),
        );
        yield* Queue.offer(harness.updates, {
          _tag: "changed",
          runs: [],
          removed: [],
          questions: [],
          closed: [],
          changedRuns: ["r-b2"],
        });

        const updated = yield* harness.settleAndRead;
        expect(updated?.steps.find((s) => s.name === "work")?.detail).toBe("disk full");
      }),
  );

  it.effect(
    "does not refetch an unlisted cancelled run without onEnd on unrelated workflow list updates",
    () =>
      Effect.gen(function* () {
        const oldRun = makeRun("r-unlisted");
        const otherRun = makeRun("other", {
          status: "running",
          endedAt: null,
          updatedAt: at(2),
        });
        const harness = yield* makeHarness(
          { workflows: [], runs: [otherRun], questions: [] },
          makeDetail(oldRun, [makeStep("work", "step", "failed", { detail: "cancelled" })]),
        );

        yield* harness.waitForDetail((d) => d.run.runId === "r-unlisted");
        const callsBefore = yield* Ref.get(harness.getCalls);

        // Older server frame without `changedRuns`.
        yield* Queue.offer(harness.updates, {
          _tag: "changed",
          runs: [{ ...otherRun, updatedAt: at(3) }],
          removed: [],
          questions: [],
          closed: [],
        });
        yield* settle;
        expect(yield* Ref.get(harness.getCalls)).toBe(callsBefore);

        // Current server frame with unrelated `changedRuns`.
        yield* Queue.offer(harness.updates, {
          _tag: "changed",
          runs: [{ ...otherRun, updatedAt: at(4) }],
          removed: [],
          questions: [],
          closed: [],
          changedRuns: ["other"],
        });
        yield* settle;
        expect(yield* Ref.get(harness.getCalls)).toBe(callsBefore);

        // Current server frame reporting a change for the unlisted run itself still refreshes.
        yield* Ref.set(
          harness.currentDetail,
          makeDetail(oldRun, [makeStep("work", "step", "failed", { detail: "real error" })]),
        );
        yield* Queue.offer(harness.updates, {
          _tag: "changed",
          runs: [],
          removed: [],
          questions: [],
          closed: [],
          changedRuns: ["r-unlisted"],
        });
        const updated = yield* harness.settleAndRead;
        expect(updated?.steps.find((s) => s.name === "work")?.detail).toBe("real error");
      }),
  );

  it.effect(
    "does not refetch a listed or unlisted cancelled run on repeated legacy whole snapshots, but resyncs on restart",
    () =>
      Effect.gen(function* () {
        for (const listed of [true, false]) {
          const cancelled = makeRun(`r-legacy-${listed ? "listed" : "unlisted"}`);
          const otherRun = makeRun("other", {
            status: "running",
            endedAt: null,
            updatedAt: at(2),
          });
          const harness = yield* makeHarness(
            { workflows: [], runs: listed ? [cancelled, otherRun] : [otherRun], questions: [] },
            makeDetail(cancelled, [makeStep("work", "step", "failed", { detail: "cancelled" })]),
          );

          yield* harness.waitForDetail((d) => d.run.runId === cancelled.runId);
          const callsBefore = yield* Ref.get(harness.getCalls);

          yield* Queue.offer(harness.updates, {
            workflows: [],
            runs: listed
              ? [cancelled, { ...otherRun, updatedAt: at(3) }]
              : [{ ...otherRun, updatedAt: at(3) }],
            questions: [],
          });
          yield* Queue.offer(harness.updates, {
            workflows: [],
            runs: listed
              ? [cancelled, { ...otherRun, updatedAt: at(4) }]
              : [{ ...otherRun, updatedAt: at(4) }],
            questions: [],
          });
          yield* settle;
          expect(yield* Ref.get(harness.getCalls)).toBe(callsBefore);

          // A subscription restart still resyncs once, then holds steady on further whole frames.
          yield* Ref.set(
            harness.currentDetail,
            makeDetail(cancelled, [
              makeStep("work", "step", "failed", { detail: "after restart" }),
            ]),
          );
          yield* harness.restart({
            workflows: [],
            runs: listed
              ? [cancelled, { ...otherRun, updatedAt: at(5) }]
              : [{ ...otherRun, updatedAt: at(5) }],
            questions: [],
          });
          const restarted = yield* harness.waitForDetail((d) =>
            d.steps.some((s) => s.name === "work" && s.detail === "after restart"),
          );
          expect(restarted.run.runId).toBe(cancelled.runId);
          // Let both the session change and the restarted live snapshot finish settling.
          yield* settle;
          const callsAfterRestart = yield* Ref.get(harness.getCalls);

          yield* Queue.offer(harness.updates, {
            workflows: [],
            runs: listed
              ? [cancelled, { ...otherRun, updatedAt: at(6) }]
              : [{ ...otherRun, updatedAt: at(6) }],
            questions: [],
          });
          yield* settle;
          expect(yield* Ref.get(harness.getCalls)).toBe(callsAfterRestart);
        }
      }),
  );

  it.effect(
    "refreshes an unlisted active run on unrelated changedRuns deltas so queue ahead stays live",
    () =>
      Effect.gen(function* () {
        const queued = makeRun("r-unlisted-queued", {
          status: "waiting",
          detail: "queue builders",
          endedAt: null,
        });
        const runA = makeRun("r-a", {
          status: "waiting",
          detail: "queue builders",
          endedAt: null,
          updatedAt: at(2),
        });
        const harness = yield* makeHarness(
          { workflows: [], runs: [runA], questions: [] },
          makeDetail(queued, [makeStep("builders", "queue", "running", { ahead: 1 })]),
        );

        yield* harness.waitForDetail((d) =>
          d.steps.some((s) => s.name === "builders" && s.ahead === 1),
        );

        // Move subscription into tracked mode and cancel runA without listing queued in changedRuns.
        yield* Ref.set(
          harness.currentDetail,
          makeDetail(queued, [makeStep("builders", "queue", "running", { ahead: 0 })]),
        );
        yield* Queue.offer(harness.updates, {
          _tag: "changed",
          runs: [{ ...runA, status: "cancelled", endedAt: at(3), updatedAt: at(3) }],
          removed: [],
          questions: [],
          closed: [],
          changedRuns: ["r-a"],
        });

        const updated = yield* harness.settleAndRead;
        expect(updated?.steps.find((s) => s.name === "builders")?.ahead).toBe(0);
      }),
  );

  it.effect(
    "refreshes a cancelled run on consecutive whole snapshots with a changed definition revision on one subscription",
    () =>
      Effect.gen(function* () {
        for (const listed of [true, false]) {
          const cancelled = makeRun(`r-def-rev-${listed ? "listed" : "unlisted"}`);
          const harness = yield* makeHarness(
            {
              workflows: [],
              runs: listed ? [cancelled] : [],
              questions: [],
              definition: { revision: 1, problem: null },
            },
            makeDetail(cancelled, [makeStep("work", "step", "failed", { detail: "cancelled" })]),
          );

          yield* harness.waitForDetail((d) =>
            d.steps.some((s) => s.name === "work" && s.detail === "cancelled"),
          );
          const callsBefore = yield* Ref.get(harness.getCalls);

          // Same definition revision stays quiet even on repeated whole snapshots.
          yield* Queue.offer(harness.updates, {
            workflows: [],
            runs: listed ? [cancelled] : [],
            questions: [],
            definition: { revision: 1, problem: null },
          });
          yield* settle;
          expect(yield* Ref.get(harness.getCalls)).toBe(callsBefore);

          // Watcher restart after a definition revision change sends another whole list with no
          // intervening delta while run.updatedAt and progress stay unchanged.
          yield* Ref.set(
            harness.currentDetail,
            makeDetail(cancelled, [makeStep("work", "step", "failed", { detail: "disk full" })]),
          );
          yield* Queue.offer(harness.updates, {
            workflows: [],
            runs: listed ? [cancelled] : [],
            questions: [],
            definition: { revision: 2, problem: "bad name.ts: It is not loaded." },
          });

          const updated = yield* harness.waitForDetail((d) =>
            d.steps.some((s) => s.name === "work" && s.detail === "disk full"),
          );
          expect(updated.run.runId).toBe(cancelled.runId);
          yield* settle;
          const callsAfterRevision = yield* Ref.get(harness.getCalls);

          // Further whole snapshots at the new revision stay quiet.
          yield* Queue.offer(harness.updates, {
            workflows: [],
            runs: listed ? [cancelled] : [],
            questions: [],
            definition: { revision: 2, problem: "bad name.ts: It is not loaded." },
          });
          yield* settle;
          expect(yield* Ref.get(harness.getCalls)).toBe(callsAfterRevision);
        }
      }),
  );
});
