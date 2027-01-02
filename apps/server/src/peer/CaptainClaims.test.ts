import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CaptainClaims from "./CaptainClaims.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

// Both machines are real: each has its own orchestrator and database, and the captain's reaches
// the other through a real link to its real /mcp.

const laptop = descriptorOf("environment-laptop", "Laptop", { captainClaims: true });
const box = descriptorOf("environment-box", "Box", {
  captainClaims: true,
  captainClaimPins: true,
  runScopedThreadWait: true,
});
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const captainId = ThreadId.make("thread:captain");
const loginId = ThreadId.make("thread:login");

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

/** Built again on the same database and links, a machine has restarted. */
const makeMachine = Effect.fn(function* (
  descriptor: ExecutionEnvironmentDescriptor,
  kept?: {
    readonly database: Context.Context<SqlClient.SqlClient>;
    readonly linking: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>;
  },
) {
  const database = kept?.database ?? (yield* SqlitePersistence.layerMemory.pipe(Layer.build));
  const linking = kept?.linking ?? (yield* layerLinkingEnvironment(descriptor).pipe(Layer.build));
  const layerDatabase = Layer.succeedContext(database);
  const layerThreads = ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: `captain-claims-${descriptor.label}` },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          {
            databaseLayer: layerDatabase,
            runEffectWorker: false,
            settings: { captainsEnabled: true },
            continuationRequests: Layer.succeed(
              ProviderContinuationRequests.ProviderContinuationRequests,
              { offer: () => Effect.void, take: Effect.never },
            ),
          },
        ),
        ServerSettings.layerTest({ captainsEnabled: true }),
      ),
    ),
  );
  const context = yield* McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(DocumentText.layer),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provideMerge(Layer.succeedContext(linking)),
    Layer.provideMerge(layerThreads),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-captain-claims-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
    Layer.build,
  );
  const threads = Context.get(context, ThreadManagement.ThreadManagementService);
  const read = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, []).pipe(Effect.map(({ thread }) => thread));
  const addThread = Effect.fn(function* (threadId: ThreadId, captain?: true) {
    yield* threads.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:create:${threadId}`),
      threadId,
      projectId: ProjectId.make(`project:${descriptor.label}`),
      title: threadId.replace("thread:", ""),
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(captain ? { captain } : {}),
    });
  });
  /** Writes the state a provider's turn leaves, since nothing runs here. */
  const setRun = Effect.fn(function* (
    threadId: ThreadId,
    status: OrchestrationV2Run["status"],
    turn = "",
  ) {
    const now = yield* DateTime.now;
    const runId = RunId.make(`run:${threadId}`);
    const nodeId = NodeId.make(`node:${threadId}`);
    const done = status === "completed";
    const scope = { threadId, runId, nodeId, providerInstanceId: instanceId, occurredAt: now };
    yield* Context.get(context, EventSink.EventSinkV2).write({
      commandId: CommandId.make(`command:run:${threadId}:${status}${turn}`),
      events: [
        {
          ...scope,
          id: EventId.make(`event:node:${threadId}:${status}${turn}`),
          type: "node.updated",
          driver,
          payload: {
            id: nodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "root_turn",
            status: done ? "completed" : "running",
            countsForRun: true,
            providerThreadId: ProviderThreadId.make(`provider-thread:${threadId}`),
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: done ? now : null,
          },
        },
        {
          ...scope,
          id: EventId.make(`event:run:${threadId}:${status}${turn}`),
          type: "run.updated",
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`message:${threadId}`),
            rootNodeId: nodeId,
            activeAttemptId: null,
            status,
            requestedAt: now,
            startedAt: now,
            completedAt: done ? now : null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    return runId;
  });
  return {
    context,
    kept: { database, linking },
    threads,
    read,
    addThread,
    setRun,
    links: Context.get(linking, PeerLinks.PeerLinks),
    orchestrator: Context.get(context, Orchestrator.OrchestratorV2),
    claims: Context.get(context, CaptainClaims.CaptainClaims),
    remote: Context.get(context, RemoteDelegation.RemoteDelegation),
  };
});
type Machine = Effect.Success<ReturnType<typeof makeMachine>>;

const setup = Effect.fn(function* (options?: {
  readonly access?: "auto" | "full-access" | null;
  readonly box?: ExecutionEnvironmentDescriptor;
}) {
  const here = yield* makeMachine(laptop);
  const there = yield* makeMachine(box);
  const served = yield* servePeer(
    options?.box ?? box,
    Layer.mergeAll(McpHttpServer.layerOrchestratorToolkit, McpHttpServer.layerThreadToolkit).pipe(
      Layer.provide(Layer.succeedContext(there.context)),
    ),
  );
  if (options?.access !== null) yield* linkTo(here.links, served, options?.access ?? "full-access");
  yield* here.addThread(captainId, true);
  yield* there.addThread(loginId);
  return { here, there, served };
});

const move = (here: Machine, direction: "take" | "give_back", byCaptain?: true) =>
  here.claims.move({
    ...(byCaptain ? { byCaptain } : {}),
    captainThreadId: captainId,
    environmentId: box.environmentId,
    threadId: loginId,
    move: direction,
  });

/** The moves the captain's chat shows, oldest first. */
const notices = (here: Machine) =>
  here.threads
    .getThreadRecords(captainId, ["turnItems"])
    .pipe(
      Effect.map(({ turnItems }) =>
        turnItems.flatMap((item) =>
          item.type === "system_notice" && item.captainThread && item.status === "completed"
            ? [{ taken: item.captainThread.taken, told: item.captainThread.told }]
            : [],
        ),
      ),
    );

const tasks = (here: Machine) =>
  here.threads
    .getThreadRecords(captainId, ["subagents"])
    .pipe(Effect.map(({ subagents }) => subagents));

/** Waits for a state another fiber brings about in this thread. */
const until = <A, E>(
  machine: Machine,
  threadId: ThreadId,
  read: Effect.Effect<A, E>,
  done: (value: A) => boolean,
) =>
  machine.orchestrator
    .streamStoredEventsFrom({ threadId, afterSequence: 0, lifecycleOnly: true })
    .pipe(
      Stream.mapEffect(() => read),
      Stream.filter(done),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );

/** Drops the reply of each matching call after the other machine handled it. */
const losingReplies = Effect.map(
  FetchHttpClient.Fetch,
  (real) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, FetchHttpClient.Fetch, async (input, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
        const response = await real(input, init);
        if (!body.includes('"t3_thread_captain_claim"')) return response;
        await response.text();
        throw new TypeError("socket hang up");
      }),
);

const live = <E>(
  name: string,
  test: Effect.Effect<void, E, Layer.Success<typeof NodeHttpServer.layerTest> | Scope.Scope>,
) => it.live(name, () => Effect.scoped(test).pipe(Effect.provide(NodeHttpServer.layerTest)));

live(
  "a captain takes over an idle thread on another machine and gives it back",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    const before = yield* there.read(loginId);

    assert.deepEqual(yield* move(here, "take"), { settled: true });
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.include(claim, { threadId: loginId, title: "login", pinned: false });
    const taken = yield* there.read(loginId);
    assert.deepEqual(taken.delegatedFrom, {
      environmentId: laptop.environmentId,
      threadId: captainId,
      title: "captain",
      claimId: claim!.claimId,
    });
    // Nothing ran, so there is nothing to follow or to wake for.
    assert.deepEqual(yield* tasks(here), []);
    // Its agent hears which machine the thread is on.
    const { turnItems } = yield* here.threads.getThreadRecords(captainId, ["turnItems"]);
    assert.isTrue(
      turnItems.some(
        (item) =>
          item.type === "system_notice" &&
          item.captainThread?.environmentId === box.environmentId &&
          item.captainThread.taken,
      ),
    );

    assert.deepEqual(yield* move(here, "give_back"), { settled: true });
    const after = yield* there.read(loginId);
    assert.isUndefined(after.delegatedFrom);
    assert.deepEqual(after.lineage, before.lineage);
    assert.deepEqual((yield* here.read(captainId)).linkedThreads, []);
  }),
);

live(
  "a captain takeover records whether the remote thread was pinned",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:remote-login"),
      threadId: loginId,
      orderKey: "gm",
    });

    assert.deepEqual(yield* move(here, "take"), { settled: true });
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.include(claim, { threadId: loginId, title: "login", pinned: true });
  }),
);

live(
  "pinning and unpinning a claimed remote thread refreshes the captain claim over the link",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.claims.start();

    assert.deepEqual(yield* move(here, "take"), { settled: true });
    assert.include((yield* here.read(captainId)).linkedThreads![0], { pinned: false });
    const initialNotices = yield* notices(here);

    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:remote-after-take"),
      threadId: loginId,
      orderKey: "gm",
    });
    const afterPin = yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.[0]?.pinned === true,
    );
    assert.include(afterPin.linkedThreads![0], { threadId: loginId, pinned: true });
    assert.deepEqual(yield* notices(here), initialNotices);

    yield* there.threads.dispatch({
      type: "thread.unpin",
      commandId: CommandId.make("command:unpin:remote-after-take"),
      threadId: loginId,
    });
    const afterUnpin = yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.[0]?.pinned === false,
    );
    assert.include(afterUnpin.linkedThreads![0], { threadId: loginId, pinned: false });
    assert.deepEqual(yield* notices(here), initialNotices);

    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:remote-before-settle"),
      threadId: loginId,
      orderKey: "gn",
    });
    yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.[0]?.pinned === true,
    );
    yield* there.threads.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("command:settle:remote-after-pin"),
      threadId: loginId,
    });
    const afterSettle = yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.[0]?.pinned === false,
    );
    assert.include(afterSettle.linkedThreads![0], { threadId: loginId, pinned: false });
    assert.deepEqual(yield* notices(here), initialNotices);
  }),
);

live(
  "unpinning after a pinned takeover and restart clears the pin on the captain claim",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:before-take-restart"),
      threadId: loginId,
      orderKey: "gm",
    });
    assert.deepEqual(yield* move(here, "take"), { settled: true });
    assert.include((yield* here.read(captainId)).linkedThreads![0], { pinned: true });

    const restarted = yield* makeMachine(laptop, here.kept);
    yield* restarted.claims.start();

    yield* there.threads.dispatch({
      type: "thread.unpin",
      commandId: CommandId.make("command:unpin:after-restart"),
      threadId: loginId,
    });
    const updated = yield* until(
      restarted,
      captainId,
      restarted.read(captainId),
      (captain) => captain.linkedThreads?.[0]?.pinned === false,
    );
    assert.include(updated.linkedThreads![0], { threadId: loginId, pinned: false });
  }),
);

live(
  "watchPins reports a mismatched claim as lost without leaking pin state, and skips unreadable threads",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    assert.deepEqual(yield* move(here, "take"), { settled: true });
    const callWatch = (access: "full-access" | "auto", sessionId: string) =>
      there.claims
        .watchPins({
          claims: [{ threadId: loginId, claimId: "claim:wrong", pinned: true }],
          timeoutMs: 25,
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: box.environmentId,
            requestNamespace: "test",
            thread: undefined,
            client: {
              sessionId,
              label: "Laptop",
              access,
              linked: true,
            },
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Effect.provideService(ThreadManagement.ThreadManagementService, there.threads),
        );
    assert.deepEqual(yield* callWatch("full-access", "peer-session"), {
      updates: [],
      lostClaims: [{ threadId: loginId, claimId: "claim:wrong" }],
      timedOut: false,
    });
    assert.deepEqual(yield* callWatch("auto", "other-session"), {
      updates: [],
      timedOut: true,
    });
  }),
);

live(
  "a missing or equal pin update is a no-op without rejecting",
  Effect.gen(function* () {
    const { here } = yield* setup();
    assert.deepEqual(yield* move(here, "take"), { settled: true });
    const [claim] = (yield* here.read(captainId)).linkedThreads!;

    yield* here.threads.dispatch({
      type: "thread.linked-thread.set",
      commandId: CommandId.make("command:pin:equal"),
      threadId: captainId,
      change: { type: "pin", claimId: claim!.claimId, pinned: false },
    });
    yield* here.threads.dispatch({
      type: "thread.linked-thread.set",
      commandId: CommandId.make("command:pin:missing"),
      threadId: captainId,
      change: { type: "pin", claimId: "claim:missing", pinned: true },
    });
  }),
);

live(
  "deleting a captain stops watching its linked thread and does not reject when pinned",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    assert.deepEqual(yield* move(here, "take"), { settled: true });
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    const realResolve = here.links.resolve;
    const startedWatching = yield* Deferred.make<void>();
    let resolveCallsAfterDelete = 0;
    let deleted = false;
    const countingLinks: PeerLinks.PeerLinks["Service"] = {
      ...here.links,
      resolve: (environmentId) => {
        if (deleted) resolveCallsAfterDelete += 1;
        return realResolve(environmentId).pipe(
          Effect.tap(() => Deferred.succeed(startedWatching, undefined)),
        );
      },
    };
    const observed = yield* makeMachine(laptop, {
      database: here.kept.database,
      linking: Context.add(here.kept.linking, PeerLinks.PeerLinks, countingLinks),
    });
    yield* observed.claims.start();
    yield* Deferred.await(startedWatching);
    yield* observed.threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("command:delete-captain"),
      threadId: captainId,
    });
    deleted = true;
    resolveCallsAfterDelete = 0;
    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:after-captain-delete"),
      threadId: loginId,
      orderKey: "gm",
    });
    // Late pin command for the deleted captain claim must be a no-op.
    yield* observed.threads.dispatch({
      type: "thread.linked-thread.set",
      commandId: CommandId.make("command:pin:after-delete-late"),
      threadId: captainId,
      change: { type: "pin", claimId: claim!.claimId, pinned: true },
    });
    assert.strictEqual(resolveCallsAfterDelete, 0);
    const { thread: deletedCaptain } = yield* observed.threads.getThreadRecords(captainId, []);
    assert.isNotNull(deletedCaptain.deletedAt);
    assert.deepEqual(deletedCaptain.linkedThreads, []);
  }),
);

live(
  "pin sync resumes once a peer advertises captainClaimPins after lacking it",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    assert.deepEqual(yield* move(here, "take"), { settled: true });
    const realResolve = here.links.resolve;
    const sawOldPeer = yield* Deferred.make<void>();
    let upgraded = false;
    const upgradingLinks: PeerLinks.PeerLinks["Service"] = {
      ...here.links,
      resolve: (environmentId) =>
        realResolve(environmentId).pipe(
          Effect.flatMap((peer) => {
            if (!upgraded) {
              const { captainClaimPins: _, ...olderCapabilities } = peer.capabilities;
              return Deferred.succeed(sawOldPeer, undefined).pipe(
                Effect.as({ ...peer, capabilities: olderCapabilities }),
              );
            }
            return Effect.succeed(peer);
          }),
        ),
    };
    const restarted = yield* makeMachine(laptop, {
      database: here.kept.database,
      linking: Context.add(here.kept.linking, PeerLinks.PeerLinks, upgradingLinks),
    });
    yield* restarted.claims.start();
    yield* Deferred.await(sawOldPeer);
    upgraded = true;
    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:after-upgrade"),
      threadId: loginId,
      orderKey: "gm",
    });
    const updated = yield* until(
      restarted,
      captainId,
      restarted.read(captainId),
      (captain) => captain.linkedThreads?.[0]?.pinned === true,
    );
    assert.include(updated.linkedThreads![0], { threadId: loginId, pinned: true });
  }),
);

live(
  "ordinary remote delegated children sync pin state onto their subagent rows",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    const childId = ThreadId.make("thread:remote-helper");
    yield* there.threads.dispatch({
      type: "thread.create",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:create:remote-helper"),
      threadId: childId,
      projectId: ProjectId.make(`project:${box.label}`),
      title: "remote-helper",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      linkOrigin: {
        sessionId: "peer-session",
        label: laptop.label,
        access: "full-access",
      },
      delegatedFrom: {
        environmentId: laptop.environmentId,
        threadId: captainId,
        title: "captain",
      },
    });
    const captainRun = yield* here.setRun(captainId, "running");
    yield* here.threads.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("command:delegate:remote-helper"),
      parentThreadId: captainId,
      parentRunId: captainRun,
      parentNodeId: NodeId.make(`node:${captainId}`),
      task: "Help out remotely",
      title: "remote-helper",
      driver,
      modelSelection,
      remoteChild: {
        environmentId: box.environmentId,
        threadId: childId,
        label: box.label,
        title: "remote-helper",
      },
    });
    const [initialTask] = yield* tasks(here);
    assert.isUndefined(initialTask?.remoteChild?.pinned);
    const initialUpdatedAt = initialTask!.updatedAt;
    const projections = Context.get(here.context, ProjectionStore.ProjectionStoreV2);
    const sql = Context.get(here.kept.database, SqlClient.SqlClient);
    const newerId = ThreadId.make("thread:newer-active");
    yield* here.addThread(newerId);
    const olderUpdatedAt = "2026-01-01T00:00:00.000Z";
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET updated_at = ${olderUpdatedAt},
          payload_json = json_set(payload_json, '$.updatedAt', ${olderUpdatedAt})
      WHERE thread_id = ${captainId}
    `;
    const captainUpdatedAt = (yield* here.read(captainId)).updatedAt;
    const newestInProject = () =>
      projections
        .listActiveThreadPage({
          projectId: ProjectId.make(`project:${laptop.label}`),
          archived: false,
          cursor: 0,
          limit: 1,
          excludeLocalSubagents: true,
        })
        .pipe(Effect.map((page) => page.threads[0]?.id));
    assert.strictEqual(yield* newestInProject(), newerId);
    yield* here.claims.start();
    const [syncedFalseTask] = yield* until(
      here,
      captainId,
      tasks(here),
      ([task]) => task?.remoteChild?.pinned === false,
    );
    assert.deepEqual(syncedFalseTask?.updatedAt, initialUpdatedAt);
    assert.deepEqual((yield* here.read(captainId)).updatedAt, captainUpdatedAt);
    assert.strictEqual(yield* newestInProject(), newerId);
    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:remote-helper"),
      threadId: childId,
      orderKey: "gm",
    });
    const [pinnedTask] = yield* until(
      here,
      captainId,
      tasks(here),
      ([task]) => task?.remoteChild?.pinned === true,
    );
    assert.strictEqual(pinnedTask?.remoteChild?.threadId, childId);
    assert.deepEqual(pinnedTask?.updatedAt, initialUpdatedAt);
    assert.deepEqual((yield* here.read(captainId)).updatedAt, captainUpdatedAt);
    assert.strictEqual(yield* newestInProject(), newerId);
    yield* there.threads.dispatch({
      type: "thread.unpin",
      commandId: CommandId.make("command:unpin:remote-helper"),
      threadId: childId,
    });
    const [unpinnedTask] = yield* until(
      here,
      captainId,
      tasks(here),
      ([task]) => task?.remoteChild?.pinned === false,
    );
    assert.strictEqual(unpinnedTask?.remoteChild?.threadId, childId);
    assert.deepEqual(unpinnedTask?.updatedAt, initialUpdatedAt);
    assert.deepEqual((yield* here.read(captainId)).updatedAt, captainUpdatedAt);
    assert.strictEqual(yield* newestInProject(), newerId);
  }),
);

live(
  "promoting an existing thread to captain starts watching its finished remote delegated children",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    const parentId = ThreadId.make("thread:promoted-parent");
    const childId = ThreadId.make("thread:pre-promo-remote-helper");
    yield* here.addThread(parentId);
    yield* there.threads.dispatch({
      type: "thread.create",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:create:pre-promo-remote-helper"),
      threadId: childId,
      projectId: ProjectId.make(`project:${box.label}`),
      title: "pre-promo-remote-helper",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      linkOrigin: {
        sessionId: "peer-session",
        label: laptop.label,
        access: "full-access",
      },
      delegatedFrom: {
        environmentId: laptop.environmentId,
        threadId: parentId,
        title: "promoted-parent",
      },
    });
    const parentRun = yield* here.setRun(parentId, "running");
    yield* here.threads.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("command:delegate:pre-promo-remote-helper"),
      parentThreadId: parentId,
      parentRunId: parentRun,
      parentNodeId: NodeId.make(`node:${parentId}`),
      task: "Finished work before promotion",
      title: "pre-promo-remote-helper",
      driver,
      modelSelection,
      remoteChild: {
        environmentId: box.environmentId,
        threadId: childId,
        label: box.label,
        title: "pre-promo-remote-helper",
      },
    });
    const readParentTasks = () =>
      here.threads
        .getThreadRecords(parentId, ["subagents"])
        .pipe(Effect.map(({ subagents }) => subagents));
    const [delegated] = yield* readParentTasks();
    yield* here.threads.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make("command:complete:pre-promo-remote-helper"),
      parentThreadId: parentId,
      taskId: delegated!.id,
      status: "completed",
      result: "done",
      remoteResultRunId: RunId.make(`run:${childId}`),
    });
    yield* here.setRun(parentId, "completed", "done");
    yield* here.claims.start();
    yield* here.threads.dispatch({
      type: "thread.captain.set",
      commandId: CommandId.make("command:promote-parent"),
      threadId: parentId,
      captain: true,
    });
    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:pre-promo-remote-helper"),
      threadId: childId,
      orderKey: "gm",
    });
    yield* until(here, parentId, readParentTasks(), ([task]) => task?.remoteChild?.pinned === true);
    // Ending the captain role clears tracked tasks; promoting again must reload them.
    yield* here.threads.dispatch({
      type: "thread.captain.set",
      commandId: CommandId.make("command:demote-parent"),
      threadId: parentId,
      captain: false,
    });
    yield* here.threads.dispatch({
      type: "thread.captain.set",
      commandId: CommandId.make("command:repromote-parent"),
      threadId: parentId,
      captain: true,
    });
    yield* there.threads.dispatch({
      type: "thread.unpin",
      commandId: CommandId.make("command:unpin:pre-promo-remote-helper"),
      threadId: childId,
    });
    yield* until(
      here,
      parentId,
      readParentTasks(),
      ([task]) => task?.remoteChild?.pinned === false,
    );
  }),
);

live(
  "multiple remote delegated rows for the same thread stay grouped across batches and sync undefined rows",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    const targetChildId = ThreadId.make("thread:multi-task-child");
    yield* there.threads.dispatch({
      type: "thread.create",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:create:multi-task-child"),
      threadId: targetChildId,
      projectId: ProjectId.make(`project:${box.label}`),
      title: "multi-task-child",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      linkOrigin: {
        sessionId: "peer-session",
        label: laptop.label,
        access: "full-access",
      },
      delegatedFrom: {
        environmentId: laptop.environmentId,
        threadId: captainId,
        title: "captain",
      },
    });
    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:multi-task-child"),
      threadId: targetChildId,
      orderKey: "gm",
    });
    const captainRun = yield* here.setRun(captainId, "running");
    const delegate = (suffix: string, childId: ThreadId) =>
      here.threads.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make(`command:delegate:${suffix}`),
        parentThreadId: captainId,
        parentRunId: captainRun,
        parentNodeId: NodeId.make(`node:${captainId}`),
        task: `Task ${suffix}`,
        title: suffix,
        driver,
        modelSelection,
        remoteChild: {
          environmentId: box.environmentId,
          threadId: childId,
          label: box.label,
          title: suffix,
        },
      });
    yield* delegate("target-1", targetChildId);
    yield* delegate("target-2", targetChildId);
    const [firstTask, secondTask] = yield* tasks(here);
    // Mark one row pinned so a naive last-write-wins map would skip syncing the undefined row.
    yield* here.threads.dispatch({
      type: "delegated_task.remote.pin",
      commandId: CommandId.make("command:pin:target-1"),
      parentThreadId: captainId,
      taskId: secondTask!.id,
      pinned: true,
    });
    // Add 200 distinct filler remote children so the watch spans more than one batch.
    for (let index = 0; index < 200; index += 1) {
      yield* delegate(`filler-${index}`, ThreadId.make(`thread:filler-${index}`));
    }
    yield* here.claims.start();
    const updatedTasks = yield* until(here, captainId, tasks(here), (all) => {
      const targetRows = all.filter((task) => task.remoteChild?.threadId === targetChildId);
      return (
        targetRows.length === 2 && targetRows.every((task) => task.remoteChild?.pinned === true)
      );
    });
    const targetRows = updatedTasks.filter((task) => task.remoteChild?.threadId === targetChildId);
    assert.deepEqual(
      targetRows.map((task) => task.id).toSorted(),
      [firstTask!.id, secondTask!.id].toSorted(),
    );
  }),
);

live(
  "a subagent event processed before a queued promotion still hydrates all remote children",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    const parentId = ThreadId.make("thread:race-parent");
    const childAId = ThreadId.make("thread:race-child-a");
    const childBId = ThreadId.make("thread:race-child-b");
    yield* here.addThread(parentId);
    // Take over loginId under the other captain so demoting it blocks the single event consumer.
    assert.deepEqual(yield* move(here, "take"), { settled: true });

    const createChild = (childId: ThreadId, title: string) =>
      there.threads.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`command:create:${childId}`),
        threadId: childId,
        projectId: ProjectId.make(`project:${box.label}`),
        title,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        linkOrigin: {
          sessionId: "peer-session",
          label: laptop.label,
          access: "full-access",
        },
        delegatedFrom: {
          environmentId: laptop.environmentId,
          threadId: parentId,
          title: "race-parent",
        },
      });
    yield* createChild(childAId, "child-a");
    yield* createChild(childBId, "child-b");

    const parentRun = yield* here.setRun(parentId, "running");
    const delegateChild = (childId: ThreadId, title: string) =>
      here.threads.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make(`command:delegate:${childId}`),
        parentThreadId: parentId,
        parentRunId: parentRun,
        parentNodeId: NodeId.make(`node:${parentId}`),
        task: title,
        title,
        driver,
        modelSelection,
        remoteChild: {
          environmentId: box.environmentId,
          threadId: childId,
          label: box.label,
          title,
        },
      });
    yield* delegateChild(childAId, "child-a");
    yield* delegateChild(childBId, "child-b");

    const readParentTasks = () =>
      here.threads
        .getThreadRecords(parentId, ["subagents"])
        .pipe(Effect.map(({ subagents }) => subagents));
    const initialTasks = yield* readParentTasks();
    const taskA = initialTasks.find((task) => task.remoteChild?.threadId === childAId)!;
    const taskB = initialTasks.find((task) => task.remoteChild?.threadId === childBId)!;
    yield* here.threads.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make("command:complete:race-child-a"),
      parentThreadId: parentId,
      taskId: taskA.id,
      status: "completed",
      result: "done-a",
      remoteResultRunId: RunId.make(`run:${childAId}`),
    });

    const startedWatching = yield* Deferred.make<void>();
    const releaseEntered = Promise.withResolvers<void>();
    const releaseProceed = Promise.withResolvers<void>();
    const realResolve = here.links.resolve;
    const realFetch = yield* FetchHttpClient.Fetch;
    const readyLinks: PeerLinks.PeerLinks["Service"] = {
      ...here.links,
      resolve: (environmentId) =>
        realResolve(environmentId).pipe(
          Effect.tap(() => Deferred.succeed(startedWatching, undefined)),
        ),
    };
    const controlledHere = yield* makeMachine(laptop, {
      database: here.kept.database,
      linking: Context.add(here.kept.linking, PeerLinks.PeerLinks, readyLinks),
    });
    yield* controlledHere.claims.start().pipe(
      Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
        if (body.includes('"t3_thread_captain_claim"')) {
          releaseEntered.resolve();
          await releaseProceed.promise;
        }
        return realFetch(input, init);
      }),
    );
    yield* Deferred.await(startedWatching);

    // Pause the event consumer on the other captain's remote release.
    yield* controlledHere.threads.dispatch({
      type: "thread.captain.set",
      commandId: CommandId.make("command:demote-blocker"),
      threadId: captainId,
      captain: false,
    });
    yield* Effect.promise(() => releaseEntered.promise);

    // Queue B's completion before parent's promotion so B runs first while shell already shows promotion.
    yield* controlledHere.threads.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make("command:complete:race-child-b"),
      parentThreadId: parentId,
      taskId: taskB.id,
      status: "completed",
      result: "done-b",
      remoteResultRunId: RunId.make(`run:${childBId}`),
    });
    yield* controlledHere.setRun(parentId, "completed", "done");
    yield* controlledHere.threads.dispatch({
      type: "thread.captain.set",
      commandId: CommandId.make("command:promote-race-parent"),
      threadId: parentId,
      captain: true,
    });
    releaseProceed.resolve();

    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:race-child-a"),
      threadId: childAId,
      orderKey: "gm",
    });
    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:race-child-b"),
      threadId: childBId,
      orderKey: "gn",
    });
    const afterPin = yield* until(controlledHere, parentId, readParentTasks(), (all) => {
      const a = all.find((task) => task.remoteChild?.threadId === childAId);
      const b = all.find((task) => task.remoteChild?.threadId === childBId);
      return a?.remoteChild?.pinned === true && b?.remoteChild?.pinned === true;
    });
    assert.strictEqual(
      afterPin.find((task) => task.remoteChild?.threadId === childAId)?.remoteChild?.pinned,
      true,
    );
    assert.strictEqual(
      afterPin.find((task) => task.remoteChild?.threadId === childBId)?.remoteChild?.pinned,
      true,
    );
  }),
);

live(
  "giving back and deleting a pinned remote thread while offline clears the stale claim on reconnect",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:before-offline-delete"),
      threadId: loginId,
      orderKey: "gm",
    });
    assert.deepEqual(yield* move(here, "take"), { settled: true });
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.include(claim, { pinned: true });

    yield* there.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:offline-release-before-delete"),
      threadId: loginId,
      captainThreadId: null,
    });
    yield* there.threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("command:offline-delete"),
      threadId: loginId,
    });

    const callWatch = (
      threadId: ThreadId,
      claimId: string,
      access: "full-access" | "auto",
      sessionId: string,
    ) =>
      there.claims
        .watchPins({
          claims: [{ threadId, claimId, pinned: true }],
          timeoutMs: 25,
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: box.environmentId,
            requestNamespace: "test",
            thread: undefined,
            client: {
              sessionId,
              label: "Laptop",
              access,
              linked: true,
            },
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Effect.provideService(ThreadManagement.ThreadManagementService, there.threads),
        );

    // Denied access and unknown IDs must not report a claim as confirmed deleted.
    assert.deepEqual(yield* callWatch(loginId, claim!.claimId, "auto", "other-session"), {
      updates: [],
      timedOut: true,
    });
    assert.deepEqual(
      yield* callWatch(
        ThreadId.make("thread:never-existed"),
        claim!.claimId,
        "full-access",
        "peer",
      ),
      { updates: [], timedOut: true },
    );

    // Reconnecting with full access clears the claim for the confirmed deleted thread.
    const restarted = yield* makeMachine(laptop, here.kept);
    yield* restarted.claims.start();
    const afterReconnect = yield* until(
      restarted,
      captainId,
      restarted.read(captainId),
      (captain) => captain.linkedThreads?.length === 0,
    );
    assert.deepEqual(afterReconnect.linkedThreads, []);
  }),
);

live(
  "a finished ordinary remote child unpinned and deleted while offline clears its cached pin on reconnect",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    const childId = ThreadId.make("thread:deleted-remote-helper");
    yield* there.threads.dispatch({
      type: "thread.create",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:create:deleted-remote-helper"),
      threadId: childId,
      projectId: ProjectId.make(`project:${box.label}`),
      title: "deleted-remote-helper",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      linkOrigin: {
        sessionId: "peer-session",
        label: laptop.label,
        access: "full-access",
      },
      delegatedFrom: {
        environmentId: laptop.environmentId,
        threadId: captainId,
        title: "captain",
      },
    });
    const captainRun = yield* here.setRun(captainId, "running");
    yield* here.threads.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("command:delegate:deleted-remote-helper"),
      parentThreadId: captainId,
      parentRunId: captainRun,
      parentNodeId: NodeId.make(`node:${captainId}`),
      task: "Finished helper to delete",
      title: "deleted-remote-helper",
      driver,
      modelSelection,
      remoteChild: {
        environmentId: box.environmentId,
        threadId: childId,
        label: box.label,
        title: "deleted-remote-helper",
      },
    });
    const [delegated] = yield* tasks(here);
    yield* here.threads.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make("command:complete:deleted-remote-helper"),
      parentThreadId: captainId,
      taskId: delegated!.id,
      status: "completed",
      result: "done",
      remoteResultRunId: RunId.make(`run:${childId}`),
    });
    yield* here.setRun(captainId, "completed", "done");

    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:deleted-remote-helper"),
      threadId: childId,
      orderKey: "gm",
    });
    yield* here.claims.start();
    const pinnedTask = yield* until(
      here,
      captainId,
      tasks(here),
      ([task]) => task?.remoteChild?.pinned === true,
    );
    assert.strictEqual(pinnedTask[0]?.remoteChild?.pinned, true);

    yield* there.threads.dispatch({
      type: "thread.unpin",
      commandId: CommandId.make("command:unpin:deleted-remote-helper"),
      threadId: childId,
    });
    yield* there.threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("command:delete:deleted-remote-helper"),
      threadId: childId,
    });

    const callWatch = (
      threadId: ThreadId,
      ownerThreadId: ThreadId,
      access: "full-access" | "auto",
      sessionId: string,
    ) =>
      there.claims
        .watchPins({
          claims: [],
          delegated: [
            {
              threadId,
              captainEnvironmentId: laptop.environmentId,
              captainThreadId: ownerThreadId,
              pinned: true,
            },
          ],
          timeoutMs: 25,
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: box.environmentId,
            requestNamespace: "test",
            thread: undefined,
            client: {
              sessionId,
              label: "Laptop",
              access,
              linked: true,
            },
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Effect.provideService(ThreadManagement.ThreadManagementService, there.threads),
        );

    // Denied access, wrong captain, and unknown IDs must not clear the cached pin.
    assert.deepEqual(yield* callWatch(childId, captainId, "auto", "other-session"), {
      updates: [],
      timedOut: true,
    });
    assert.deepEqual(
      yield* callWatch(childId, ThreadId.make("thread:other-captain"), "full-access", "peer"),
      { updates: [], timedOut: true },
    );
    assert.deepEqual(
      yield* callWatch(ThreadId.make("thread:never-existed"), captainId, "full-access", "peer"),
      { updates: [], timedOut: true },
    );

    // Reconnecting with full access clears the cached pin while keeping task history.
    const restarted = yield* makeMachine(laptop, here.kept);
    yield* restarted.claims.start();
    const afterReconnect = yield* until(
      restarted,
      captainId,
      tasks(restarted),
      ([task]) => task?.remoteChild?.pinned === false,
    );
    assert.lengthOf(afterReconnect, 1);
    assert.strictEqual(afterReconnect[0]?.id, delegated!.id);
    assert.strictEqual(afterReconnect[0]?.status, "completed");
    assert.strictEqual(afterReconnect[0]?.remoteChild?.pinned, false);
  }),
);

live(
  "a live thread deletion wakes watchPins and reports the claim lost",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.claims.start();
    assert.deepEqual(yield* move(here, "take"), { settled: true });
    assert.lengthOf((yield* here.read(captainId)).linkedThreads!, 1);

    yield* there.threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("command:live-delete-claimed"),
      threadId: loginId,
    });
    const afterDelete = yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.length === 0,
    );
    assert.deepEqual(afterDelete.linkedThreads, []);
  }),
);

live(
  "a watch lostClaims event arriving before a captain give_back reply preserves byCaptain attribution",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    assert.deepEqual(yield* move(here, "take", true), { settled: true });
    const realFetch = yield* FetchHttpClient.Fetch;
    const lostSawWatcher = Promise.withResolvers<void>();
    const releaseReply = Promise.withResolvers<void>();

    const watchFetch: typeof realFetch = async (input, init) => {
      const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
      const response = await realFetch(input, init);
      if (body.includes('"t3_thread_captain_claim_pins"')) {
        const cloned = await response.clone().text();
        if (cloned.includes("lostClaims")) {
          lostSawWatcher.resolve();
        }
      }
      return response;
    };
    const giveBackFetch: typeof realFetch = async (input, init) => {
      const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
      const response = await realFetch(input, init);
      if (body.includes('"t3_thread_captain_claim"')) {
        await lostSawWatcher.promise;
        await releaseReply.promise;
      }
      return response;
    };

    yield* here.claims.start().pipe(Effect.provideService(FetchHttpClient.Fetch, watchFetch));
    // Ensure the watch is open before issuing give_back.
    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:ensure-watch-open"),
      threadId: loginId,
      orderKey: "gm",
    });
    yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.[0]?.pinned === true,
    );

    const givingBack = yield* Effect.forkScoped(
      move(here, "give_back", true).pipe(
        Effect.provideService(FetchHttpClient.Fetch, giveBackFetch),
      ),
    );
    yield* Effect.promise(() => lostSawWatcher.promise);
    // While give_back is still awaiting its reply, the watcher must NOT have removed the claim.
    assert.lengthOf((yield* here.read(captainId)).linkedThreads!, 1);
    releaseReply.resolve();

    assert.deepEqual(yield* Fiber.join(givingBack), { settled: true });
    assert.deepEqual((yield* here.read(captainId)).linkedThreads, []);
    assert.deepEqual(yield* notices(here), [
      { taken: true, told: true },
      { taken: false, told: true },
    ]);
  }),
);

live(
  "a failed captain give_back whose peer already released still lets the watcher clear the claim",
  Effect.gen(function* () {
    const { here } = yield* setup();
    assert.deepEqual(yield* move(here, "take", true), { settled: true });
    yield* here.claims.start();

    const failed = yield* move(here, "give_back", true).pipe(yield* losingReplies, Effect.flip);
    assert.strictEqual(failed.reason, "unreachable");
    const afterCleared = yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.length === 0,
    );
    assert.deepEqual(afterCleared.linkedThreads, []);
    assert.deepEqual(yield* notices(here), [
      { taken: true, told: true },
      { taken: false, told: true },
    ]);
  }),
);

live(
  "a captain give_back whose reply drops before the watcher connects preserves byCaptain attribution",
  Effect.gen(function* () {
    const { here } = yield* setup();
    assert.deepEqual(yield* move(here, "take", true), { settled: true });

    const failed = yield* move(here, "give_back", true).pipe(yield* losingReplies, Effect.flip);
    assert.strictEqual(failed.reason, "unreachable");

    yield* here.claims.start();
    const afterCleared = yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.length === 0,
    );
    assert.deepEqual(afterCleared.linkedThreads, []);
    assert.deepEqual(yield* notices(here), [
      { taken: true, told: true },
      { taken: false, told: true },
    ]);
  }),
);

live(
  "removing and unpinning an idle claimed remote thread clears the stale claim on reconnect",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* there.threads.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("command:pin:before-offline-release"),
      threadId: loginId,
      orderKey: "gm",
    });
    assert.deepEqual(yield* move(here, "take"), { settled: true });
    assert.include((yield* here.read(captainId)).linkedThreads![0], { pinned: true });

    // Remove and unpin on the remote machine while the captain machine is offline.
    yield* there.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:offline-release"),
      threadId: loginId,
      captainThreadId: null,
    });
    yield* there.threads.dispatch({
      type: "thread.unpin",
      commandId: CommandId.make("command:offline-unpin"),
      threadId: loginId,
    });

    const restarted = yield* makeMachine(laptop, here.kept);
    yield* restarted.claims.start();
    const afterReconnect = yield* until(
      restarted,
      captainId,
      restarted.read(captainId),
      (captain) => captain.linkedThreads?.length === 0,
    );
    assert.deepEqual(afterReconnect.linkedThreads, []);
  }),
);

live(
  "removing an idle claimed remote thread while both machines are online clears the claim",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.claims.start();
    assert.deepEqual(yield* move(here, "take"), { settled: true });
    assert.lengthOf((yield* here.read(captainId)).linkedThreads!, 1);

    yield* there.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:live-idle-release"),
      threadId: loginId,
      captainThreadId: null,
    });
    const afterRelease = yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.length === 0,
    );
    assert.deepEqual(afterRelease.linkedThreads, []);
  }),
);

live(
  "a thread on another machine is news again only when it worked while it was away",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* there.setRun(loginId, "completed");
    // As its captain took it, the captain knows of it.
    yield* move(here, "take", true);
    yield* move(here, "give_back");
    yield* move(here, "take");
    assert.deepEqual(yield* notices(here), [{ taken: true, told: true }]);

    yield* move(here, "give_back");
    yield* there.setRun(loginId, "running", "again");
    yield* there.setRun(loginId, "completed", "again");
    yield* move(here, "take");
    assert.deepEqual(yield* notices(here), [
      { taken: true, told: true },
      { taken: false, told: false },
      { taken: true, told: false },
    ]);
  }),
);

live(
  "work under way there wakes a captain that has not run yet",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    const runId = yield* there.setRun(loginId, "running");
    yield* move(here, "take");
    const [task] = yield* tasks(here);
    assert.include(task, { status: "running", runId: null });
    assert.strictEqual(task?.remoteChild?.runId, runId);
    // The run it has since owns the wake.
    const captainRun = yield* here.setRun(captainId, "running");
    yield* there.setRun(loginId, "completed");
    const [ended] = yield* until(
      here,
      captainId,
      tasks(here),
      ([current]) => current?.result != null,
    );
    assert.include(ended, { status: "completed", runId: captainRun });
    assert.notStrictEqual(ended?.completionDelivery?.state, "disposed");
  }),
);

live(
  "a thread given back keeps working, and neither reports to the captain nor stops with it",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* here.setRun(captainId, "running");
    yield* there.setRun(loginId, "running");
    yield* move(here, "take");
    yield* move(here, "give_back");
    const [task] = yield* tasks(here);
    assert.include(task, { status: "cancelled" });
    assert.strictEqual(task?.completionDelivery?.state, "disposed");
    yield* here.threads.stopDelegatedTasks({
      threadId: captainId,
      commandId: CommandId.make("command:stop-captain"),
      reason: undefined,
      stoppedBy: undefined,
    });
    assert.isUndefined((yield* tasks(here))[0]?.remoteChild?.stopCount);
    const { runs } = yield* there.threads.getThreadRecords(loginId, ["runs"]);
    assert.strictEqual(runs[0]?.status, "running");
  }),
);

live(
  "what the captain sends to a taken thread reports back, until the user has it again",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.setRun(captainId, "running");
    yield* move(here, "take");
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    const runId = yield* there.setRun(loginId, "running");
    const send = (captainClaimId: string | null) =>
      here.remote.followUp(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "captain",
          thread: {
            threadId: captainId,
            providerSessionId: "captain",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        box.environmentId,
        { message: "Fix the failing test." },
        {
          threadId: loginId,
          messageId: MessageId.make(`message:send:${captainClaimId}`),
          runId,
          status: "running",
          delivery: "started",
          captainClaimId,
        },
      );
    assert.isDefined((yield* send(claim!.claimId)).taskId);
    const [task] = yield* tasks(here);
    assert.include(task, { prompt: "Fix the failing test.", title: "login" });
    assert.strictEqual(task?.remoteChild?.claimId, claim!.claimId);

    assert.isUndefined((yield* send(null)).taskId);
    assert.deepEqual((yield* here.read(captainId)).linkedThreads, []);
    assert.lengthOf(yield* tasks(here), 1);
  }),
);

live(
  "a user who takes the thread back on its own machine ends the takeover here too",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* here.setRun(captainId, "running");
    yield* there.setRun(loginId, "running");
    yield* move(here, "take");
    yield* there.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:take-back-there"),
      threadId: loginId,
      captainThreadId: null,
    });
    yield* there.setRun(loginId, "completed");
    yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.length === 0,
    );
    const [task] = yield* tasks(here);
    assert.include(task, { status: "cancelled" });
    assert.strictEqual(task?.completionDelivery?.state, "disposed");
  }),
);

live(
  "moving a thread back to the captain works when the user freed it unseen",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* move(here, "take");
    yield* there.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:take-back-there"),
      threadId: loginId,
      captainThreadId: null,
    });
    assert.deepEqual(yield* move(here, "take"), { settled: true });
    const claims = (yield* here.read(captainId)).linkedThreads!;
    assert.lengthOf(claims, 1);
    assert.strictEqual((yield* there.read(loginId)).delegatedFrom?.claimId, claims[0]!.claimId);
  }),
);

live(
  "a release meant for another captain, or from a link that may not, frees nothing",
  Effect.gen(function* () {
    const { here, there, served } = yield* setup();
    yield* move(here, "take");
    const stale = yield* there.threads
      .dispatch({
        type: "thread.captain.assign",
        commandId: CommandId.make("command:stale-local-removal"),
        threadId: loginId,
        captainThreadId: null,
        expectedCaptainThreadId: ThreadId.make("thread:local-captain"),
      })
      .pipe(Effect.flip);
    assert.include(String(stale.cause), "Another captain");
    // The claim id is no secret: whoever can read the thread can read it.
    yield* linkTo(here.links, served, "auto");
    assert.deepEqual(yield* move(here, "give_back"), { settled: false });
    assert.isDefined((yield* there.read(loginId)).delegatedFrom);
  }),
);

live(
  "ending the role drops the results of its threads here and there from one wake",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    const docsId = ThreadId.make("thread:docs");
    yield* here.addThread(docsId);
    const captainRun = yield* here.setRun(captainId, "completed");
    yield* here.setRun(docsId, "running");
    yield* there.setRun(loginId, "running");
    yield* here.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:take-docs"),
      threadId: docsId,
      captainThreadId: captainId,
    });
    yield* move(here, "take");
    yield* here.setRun(docsId, "completed");
    yield* there.setRun(loginId, "completed");
    yield* until(here, captainId, tasks(here), (all) =>
      all.every((task) => task.completionDelivery?.state === "claimed"),
    );
    yield* here.threads.dispatch({
      type: "thread.captain.set",
      commandId: CommandId.make("command:end-role"),
      threadId: captainId,
      captain: false,
    });
    assert.deepEqual(
      (yield* tasks(here)).map((task) => task.completionDelivery?.state),
      ["disposed", "disposed"],
    );
    const { runs } = yield* here.threads.getThreadRecords(captainId, ["runs"]);
    const owner = runs.find((run) => run.id === captainRun);
    assert.isNull(owner?.delegatedCompletion?.delivery ?? null);
  }),
);

live(
  "a lost reply is an error and leaves the thread with the user",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    const failed = yield* move(here, "take").pipe(yield* losingReplies, Effect.flip);
    assert.strictEqual(failed.reason, "unreachable");
    assert.isUndefined((yield* there.read(loginId)).delegatedFrom);
    assert.isUndefined((yield* here.read(captainId)).linkedThreads);
  }),
);

live(
  "a machine that is asleep keeps its thread listed under the captain, to give back later",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* move(here, "take");
    const asleep = yield* move(here, "give_back").pipe(
      Effect.provideService(FetchHttpClient.Fetch, () =>
        Promise.reject(new TypeError("fetch failed")),
      ),
      Effect.flip,
    );
    assert.strictEqual(asleep.reason, "unreachable");
    assert.lengthOf((yield* here.read(captainId)).linkedThreads!, 1);
    assert.deepEqual(yield* move(here, "give_back"), { settled: true });
    assert.deepEqual((yield* here.read(captainId)).linkedThreads, []);
    assert.isUndefined((yield* there.read(loginId)).delegatedFrom);
  }),
);

live(
  "without a link, a captain keeps a thread it cannot give back, and its user can remove it",
  Effect.gen(function* () {
    const { here } = yield* setup();
    yield* move(here, "take");
    yield* here.links.unlink(box.environmentId);
    assert.strictEqual((yield* move(here, "give_back", true).pipe(Effect.flip)).reason, "refused");
    assert.lengthOf((yield* here.read(captainId)).linkedThreads!, 1);
    // The user's client then asks the thread's machine itself.
    assert.deepEqual(yield* move(here, "give_back"), { settled: false });
    assert.deepEqual((yield* here.read(captainId)).linkedThreads, []);
  }),
);

live(
  "a thread freed without a link is news again only when it worked while it was away",
  Effect.gen(function* () {
    const { here, there, served } = yield* setup();
    const freeWithoutLink = Effect.fn(function* (turn: string) {
      yield* here.links.unlink(box.environmentId);
      assert.deepEqual(yield* move(here, "give_back"), { settled: false });
      yield* there.threads.dispatch({
        type: "thread.captain.assign",
        commandId: CommandId.make(`command:take-back-there:${turn}`),
        threadId: loginId,
        captainThreadId: null,
      });
      yield* linkTo(here.links, served, "full-access");
    });
    yield* there.setRun(loginId, "completed");
    yield* move(here, "take", true);
    yield* freeWithoutLink("undone");
    yield* move(here, "take");
    assert.deepEqual(yield* notices(here), [{ taken: true, told: true }]);

    yield* freeWithoutLink("worked");
    yield* there.setRun(loginId, "running", "again");
    yield* there.setRun(loginId, "completed", "again");
    yield* move(here, "take");
    assert.deepEqual(yield* notices(here), [
      { taken: true, told: true },
      { taken: false, told: false },
      { taken: true, told: false },
    ]);
  }),
);

live(
  "ending the role gives its linked threads back",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.claims.start();
    yield* move(here, "take");
    yield* here.threads.dispatch({
      type: "thread.captain.set",
      commandId: CommandId.make("command:end-role"),
      threadId: captainId,
      captain: false,
    });
    yield* until(there, loginId, there.read(loginId), (thread) => !thread.delegatedFrom);
  }),
);

live(
  "a missing link is named as the reason, and nothing is written",
  Effect.gen(function* () {
    const { here, there } = yield* setup({ access: null });
    assert.strictEqual((yield* move(here, "take").pipe(Effect.flip)).reason, "link_missing");
    assert.isUndefined((yield* here.read(captainId)).linkedThreads);
    assert.isUndefined((yield* there.read(loginId)).delegatedFrom);
  }),
);

live(
  "a link below full access is named as the reason",
  Effect.gen(function* () {
    const { here } = yield* setup({ access: "auto" });
    assert.strictEqual((yield* move(here, "take").pipe(Effect.flip)).reason, "link_access");
  }),
);

live(
  "a machine on an older version is named as the reason",
  Effect.gen(function* () {
    const { here } = yield* setup({ box: descriptorOf("environment-box", "Box") });
    assert.strictEqual((yield* move(here, "take").pipe(Effect.flip)).reason, "incompatible");
  }),
);
