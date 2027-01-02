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
import * as Effect from "effect/Effect";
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
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import {
  CAPTAIN_CLAIM_RELEASED_CAUSE,
  stoppedClaimsFromEvents,
} from "../orchestration-v2/captain.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CaptainClaims from "./CaptainClaims.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

// Both machines are real: each has its own orchestrator and database, and the captain's reaches
// the other through a real link to its real /mcp.

const laptop = descriptorOf("environment-laptop", "Laptop", { captainClaims: true });
const box = descriptorOf("environment-box", "Box", {
  captainClaims: true,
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
  options?: {
    readonly fetch?:
      | ((
          real: typeof globalThis.fetch,
          input: Parameters<typeof globalThis.fetch>[0],
          init?: RequestInit,
        ) => Promise<Response>)
      | undefined;
  },
) {
  const layerFetch =
    options?.fetch === undefined
      ? FetchHttpClient.layer
      : FetchHttpClient.layer.pipe(
          Layer.provide(
            Layer.succeed(FetchHttpClient.Fetch, (input, init) =>
              options.fetch!(globalThis.fetch, input, init),
            ),
          ),
        );
  const database = kept?.database ?? (yield* SqlitePersistence.layerMemory.pipe(Layer.build));
  const linking =
    kept?.linking ??
    (yield* layerLinkingEnvironment(descriptor, undefined, undefined, undefined, layerFetch).pipe(
      Layer.build,
    ));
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
  /** Writes a running turn with a provider thread so thread.stop emits run_interrupt_request. */
  const startActiveRun = Effect.fn(function* (threadId: ThreadId) {
    const runId = yield* setRun(threadId, "running");
    const now = yield* DateTime.now;
    yield* Context.get(context, EventSink.EventSinkV2).write({
      commandId: CommandId.make(`command:run:${threadId}:provider-thread`),
      events: [
        {
          id: EventId.make(`event:run:${threadId}:provider-thread`),
          type: "run.updated",
          threadId,
          runId,
          nodeId: NodeId.make(`node:${threadId}`),
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: ProviderThreadId.make(`provider-thread:${threadId}`),
            userMessageId: MessageId.make(`message:${threadId}`),
            rootNodeId: NodeId.make(`node:${threadId}`),
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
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
    startActiveRun,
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
  readonly fetch?:
    | ((
        real: typeof globalThis.fetch,
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => Promise<Response>)
    | undefined;
}) {
  const here = yield* makeMachine(laptop, undefined, { fetch: options?.fetch });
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
  machine.orchestrator.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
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
    assert.include(claim, { threadId: loginId, title: "login" });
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
  "stopping a captain stops a claim-only remote thread that started work after takeover",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    // Claim an idle lead with no task record.
    yield* move(here, "take");
    assert.lengthOf(yield* tasks(here), 0);
    // Start work on the claimed lead directly on that machine while the captain is idle.
    yield* there.startActiveRun(loginId);
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:stop-captain-claim-only"),
      threadId: captainId,
    });
    yield* until(
      there,
      loginId,
      there.threads.getThreadRecords(loginId, ["turnItems"]),
      ({ turnItems }) => turnItems.some((item) => item.type === "run_interrupt_request"),
    );
    const captain = yield* until(
      here,
      captainId,
      here.read(captainId),
      (thread) => thread.linkedThreads?.[0]?.stoppedThere === true,
    );
    assert.strictEqual(captain.linkedThreads?.[0]?.stopCount, 1);
  }),
);

live(
  "stopping an idle captain stops an active worker under an idle claim-only remote lead",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* move(here, "take");
    assert.lengthOf(yield* tasks(here), 0);
    const workerId = ThreadId.make("thread:remote-worker");
    const lead = yield* there.read(loginId);
    const now = yield* DateTime.now;
    yield* Context.get(there.context, EventSink.EventSinkV2).write({
      commandId: CommandId.make(`command:create:${workerId}`),
      events: [
        {
          id: EventId.make(`event:create:${workerId}`),
          type: "thread.created",
          threadId: workerId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...lead,
            id: workerId,
            title: "remote-worker",
            delegatedFrom: undefined,
            lineage: {
              rootThreadId: loginId,
              parentThreadId: loginId,
              relationshipToParent: "subagent",
            },
          },
        },
      ],
    });
    yield* there.startActiveRun(workerId);
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:stop-idle-captain-remote-worker"),
      threadId: captainId,
    });
    yield* until(
      there,
      workerId,
      there.threads.getThreadRecords(workerId, ["turnItems"]),
      ({ turnItems }) => turnItems.some((item) => item.type === "run_interrupt_request"),
    );
    const captain = yield* until(
      here,
      captainId,
      here.read(captainId),
      (thread) => thread.linkedThreads?.[0]?.stoppedThere === true,
    );
    assert.strictEqual(captain.linkedThreads?.[0]?.stopCount, 1);
  }),
);

live(
  "stopping a captain does not stop a claim-only remote thread taken back there unseen",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* move(here, "take");
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.isDefined(claim);
    // User takes it back directly on the remote machine without the captain learning.
    yield* there.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:take-back-unseen"),
      threadId: loginId,
      captainThreadId: null,
    });
    yield* there.startActiveRun(loginId);
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:stop-captain-stale-claim"),
      threadId: captainId,
    });
    yield* until(
      here,
      captainId,
      here.read(captainId),
      (thread) => (thread.linkedThreads ?? []).length === 0,
    );
    const { runs, turnItems } = yield* there.threads.getThreadRecords(loginId, [
      "runs",
      "turnItems",
    ]);
    assert.isFalse(turnItems.some((item) => item.type === "run_interrupt_request"));
    assert.strictEqual(runs[0]?.status, "running");
  }),
);

live(
  "stopping a captain settles without waiting on an unanswered claim stop and still stops finished remote tasks",
  Effect.gen(function* () {
    const releaseInterrupt = Promise.withResolvers<void>();
    const interruptStarted = Promise.withResolvers<void>();
    const { here, there } = yield* setup({
      fetch: async (real, input, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
        if (body.includes('"t3_thread_interrupt"')) {
          interruptStarted.resolve();
          await releaseInterrupt.promise;
        }
        return real(input, init);
      },
    });
    yield* here.remote.start();
    yield* move(here, "take");
    const captainRunId = yield* here.setRun(captainId, "running");
    const otherThreadId = ThreadId.make("thread:finished-remote");
    yield* here.threads.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("command:create-finished-remote"),
      parentThreadId: captainId,
      parentRunId: captainRunId,
      parentNodeId: NodeId.make(`node:${captainId}`),
      task: "Finished task",
      driver,
      modelSelection,
      remoteChild: {
        environmentId: box.environmentId,
        threadId: otherThreadId,
        label: "Box",
        title: "finished-remote",
      },
    });
    const [created] = yield* tasks(here);
    assert.isDefined(created);
    yield* here.threads.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make("command:complete-finished-remote"),
      parentThreadId: captainId,
      taskId: created!.id,
      status: "completed",
      result: "Done.",
      stoppedThere: "ran-out",
    });
    yield* there.startActiveRun(loginId);
    // Both thread.stop and stopDelegatedTasks return immediately while the remote interrupt hangs.
    const stopCommandId = CommandId.make("command:stop-captain-hanging-peer");
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    yield* here.threads.stopDelegatedTasks({
      threadId: captainId,
      commandId: stopCommandId,
      reason: undefined,
      stoppedBy: undefined,
    });
    // The finished remote task still received its local durable stop command.
    const [afterStop] = yield* tasks(here);
    assert.strictEqual(afterStop?.remoteChild?.stopCount, 1);
    assert.strictEqual(afterStop?.remoteChild?.stoppedThere, false);
    // The claim-only stop is queued locally and sent in the background.
    assert.strictEqual((yield* here.read(captainId)).linkedThreads?.[0]?.stoppedThere, false);
    yield* Effect.promise(() => interruptStarted.promise);
    releaseInterrupt.resolve();
    yield* until(
      there,
      loginId,
      there.threads.getThreadRecords(loginId, ["turnItems"]),
      ({ turnItems }) => turnItems.some((item) => item.type === "run_interrupt_request"),
    );
    yield* until(
      here,
      captainId,
      here.read(captainId),
      (thread) => thread.linkedThreads?.[0]?.stoppedThere === true,
    );
  }),
);

live(
  "retrying a stop does not stop a claim-only remote thread added afterward",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* move(here, "take");
    const stopCommandId = CommandId.make("command:stop-captain-replay");
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    yield* here.threads.stopDelegatedTasks({
      threadId: captainId,
      commandId: stopCommandId,
      reason: undefined,
      stoppedBy: undefined,
    });
    yield* until(
      here,
      captainId,
      here.read(captainId),
      (thread) => thread.linkedThreads?.[0]?.stoppedThere === true,
    );
    const laterId = ThreadId.make("thread:later");
    yield* there.addThread(laterId);
    yield* here.claims.move({
      captainThreadId: captainId,
      environmentId: box.environmentId,
      threadId: laterId,
      move: "take",
    });
    yield* there.startActiveRun(laterId);
    // Replay the original stop receipt and delegated-task walk.
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    yield* here.threads.stopDelegatedTasks({
      threadId: captainId,
      commandId: stopCommandId,
      reason: undefined,
      stoppedBy: undefined,
    });
    const laterClaim = (yield* here.read(captainId)).linkedThreads?.find(
      (claim) => claim.threadId === laterId,
    );
    assert.isUndefined(laterClaim?.stoppedThere);
    assert.isUndefined(laterClaim?.stopCount);
    const { runs, turnItems } = yield* there.threads.getThreadRecords(laterId, [
      "runs",
      "turnItems",
    ]);
    assert.isFalse(turnItems.some((item) => item.type === "run_interrupt_request"));
    assert.strictEqual(runs[0]?.status, "running");
  }),
);

live(
  "stopping a captain stops a claim-only remote thread whose id exceeds the request id limit",
  Effect.gen(function* () {
    let seenClientRequestId: string | undefined;
    const { here, there } = yield* setup({
      fetch: async (real, input, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
        if (body.includes('"t3_thread_interrupt"')) {
          const parsed = JSON.parse(body) as {
            params?: { arguments?: { clientRequestId?: string } };
          };
          seenClientRequestId = parsed.params?.arguments?.clientRequestId;
        }
        return real(input, init);
      },
    });
    yield* here.remote.start();
    const longId = ThreadId.make(`thread:mcp:${"a".repeat(180)}`);
    yield* there.addThread(longId);
    yield* here.claims.move({
      captainThreadId: captainId,
      environmentId: box.environmentId,
      threadId: longId,
      move: "take",
    });
    yield* there.startActiveRun(longId);
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:stop-captain-long-thread-id"),
      threadId: captainId,
    });
    yield* until(
      there,
      longId,
      there.threads.getThreadRecords(longId, ["turnItems"]),
      ({ turnItems }) => turnItems.some((item) => item.type === "run_interrupt_request"),
    );
    yield* until(
      here,
      captainId,
      here.read(captainId),
      (thread) => thread.linkedThreads?.[0]?.stoppedThere === true,
    );
    assert.isDefined(seenClientRequestId);
    assert.isAtMost(seenClientRequestId!.length, 256);
  }),
);

live(
  "stopping a captain with a pull request watch and an idle claim-only lead clears the watch",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* move(here, "take");
    const captain = yield* here.read(captainId);
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    yield* Context.get(here.context, EventSink.EventSinkV2).write({
      commandId: CommandId.make("command:captain-pr-watch"),
      events: [
        {
          id: EventId.make("event:captain-pr-watch"),
          type: "thread.pull-request-synced",
          threadId: captainId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...captain,
            pullRequests: [
              {
                host: "github.com",
                repository: "acme/app",
                number: 1,
                url: "https://github.com/acme/app/pull/1",
                source: "agent",
                linkedAt: nowIso,
                snapshot: null,
                stack: null,
                watch: {
                  startedAt: nowIso,
                  headSha: null,
                  failedChecks: [],
                  passed: false,
                  passedChecks: [],
                  remarksThrough: nowIso,
                  remarkIds: [],
                  conflicting: false,
                  wakes: 0,
                },
              },
            ],
          },
        },
      ],
    });
    yield* there.startActiveRun(loginId);
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:stop-captain-with-watch"),
      threadId: captainId,
    });
    const stopped = yield* until(
      here,
      captainId,
      here.read(captainId),
      (thread) => thread.linkedThreads?.[0]?.stoppedThere === true,
    );
    assert.isUndefined(stopped.pullRequests?.[0]?.watch);
  }),
);

live(
  "a stale expectedCaptainClaimId refuses to stop a released lead or its worker",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* move(here, "take");
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.isDefined(claim);
    const workerId = ThreadId.make("thread:released-worker");
    const lead = yield* there.read(loginId);
    const now = yield* DateTime.now;
    yield* Context.get(there.context, EventSink.EventSinkV2).write({
      commandId: CommandId.make(`command:create:${workerId}`),
      events: [
        {
          id: EventId.make(`event:create:${workerId}`),
          type: "thread.created",
          threadId: workerId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...lead,
            id: workerId,
            title: "released-worker",
            delegatedFrom: undefined,
            lineage: {
              rootThreadId: loginId,
              parentThreadId: loginId,
              relationshipToParent: "subagent",
            },
          },
        },
      ],
    });
    yield* there.startActiveRun(loginId);
    yield* there.startActiveRun(workerId);
    yield* there.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:release-before-stop"),
      threadId: loginId,
      captainThreadId: null,
    });
    const error = yield* there.threads
      .dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop-with-stale-claim"),
        threadId: loginId,
        expectedCaptainClaimId: claim!.claimId,
      })
      .pipe(Effect.flip);
    assert.strictEqual(error._tag, "OrchestratorDispatchError");
    assert.strictEqual(error.cause, CAPTAIN_CLAIM_RELEASED_CAUSE);
    const leadRecords = yield* there.threads.getThreadRecords(loginId, ["runs", "turnItems"]);
    const workerRecords = yield* there.threads.getThreadRecords(workerId, ["runs", "turnItems"]);
    assert.isFalse(leadRecords.turnItems.some((item) => item.type === "run_interrupt_request"));
    assert.isFalse(workerRecords.turnItems.some((item) => item.type === "run_interrupt_request"));
    assert.strictEqual(leadRecords.runs[0]?.status, "running");
    assert.strictEqual(workerRecords.runs[0]?.status, "running");
  }),
);

live(
  "retrying a recorded remote task stop preserves a previously valid legacy request id",
  Effect.gen(function* () {
    const seenRequestIds: string[] = [];
    const { here, there } = yield* setup({
      fetch: async (real, input, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
        if (body.includes('"t3_thread_interrupt"')) {
          const parsed = JSON.parse(body) as {
            params?: { arguments?: { clientRequestId?: string } };
          };
          if (parsed.params?.arguments?.clientRequestId !== undefined) {
            seenRequestIds.push(parsed.params.arguments.clientRequestId);
          }
        }
        return real(input, init);
      },
    });
    const oldRunId = yield* there.setRun(loginId, "running", "old");
    yield* move(here, "take");
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    const [task] = yield* tasks(here);
    assert.isDefined(claim);
    assert.isDefined(task?.remoteChild);
    const legacyRequestId = `stop-1:${oldRunId}:${loginId}`;
    // Simulate the pre-upgrade server having applied the stop on the peer before saving the ack.
    const forwarding = Context.get(here.context, PeerForwarding.PeerForwarding);
    yield* forwarding.interruptThread(
      {
        environmentId: laptop.environmentId,
        requestNamespace: `remote-task:${captainId}`,
        thread: {
          threadId: captainId,
          providerSessionId: `remote-task:${loginId}`,
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      },
      box.environmentId,
      { threadId: loginId, stop: true, clientRequestId: legacyRequestId },
      claim!.claimId,
    );
    yield* there.setRun(loginId, "completed", "old");
    // Start a brand-new turn on the peer thread before the sender retries the pending stop.
    const now = yield* DateTime.now;
    const newerRunId = RunId.make(`run:${loginId}:after-upgrade`);
    yield* Context.get(there.context, EventSink.EventSinkV2).write({
      commandId: CommandId.make("command:new-turn-after-upgrade"),
      events: [
        {
          id: EventId.make("event:new-turn-after-upgrade"),
          type: "run.updated",
          threadId: loginId,
          runId: newerRunId,
          nodeId: NodeId.make(`node:${loginId}`),
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: newerRunId,
            threadId: loginId,
            ordinal: 2,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: ProviderThreadId.make(`provider-thread:${loginId}:after`),
            userMessageId: MessageId.make(`message:${loginId}:after`),
            rootNodeId: NodeId.make(`node:${loginId}`),
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    yield* Context.get(here.context, EventSink.EventSinkV2).write({
      commandId: CommandId.make("command:pending-stop-before-upgrade"),
      events: [
        {
          id: EventId.make("event:pending-stop-before-upgrade"),
          type: "subagent.updated",
          threadId: captainId,
          nodeId: task!.id,
          driver,
          occurredAt: now,
          payload: {
            ...task!,
            status: "interrupted",
            result: "Stopped with its parent.",
            completedAt: now,
            remoteChild: {
              ...task!.remoteChild!,
              runId: oldRunId,
              stopCount: 1,
              stoppedThere: false,
            },
            updatedAt: now,
          },
        },
      ],
    });
    yield* here.remote.start();
    yield* until(
      here,
      captainId,
      tasks(here),
      ([current]) => current?.remoteChild?.stoppedThere === true,
    );
    assert.lengthOf(seenRequestIds, 2);
    assert.strictEqual(seenRequestIds[0], seenRequestIds[1]);
    const { runs, turnItems } = yield* there.threads.getThreadRecords(loginId, [
      "runs",
      "turnItems",
    ]);
    assert.strictEqual(runs.find((run) => run.id === newerRunId)?.status, "running");
    assert.isFalse(
      turnItems.some((item) => item.type === "run_interrupt_request" && item.runId === newerRunId),
    );
  }),
);

live(
  "stopping a captain stops an active worker after a recorded task run fell outside the recent 50 runs",
  Effect.gen(function* () {
    let interruptCalls = 0;
    const { here, there } = yield* setup({
      fetch: async (real, input, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
        if (body.includes('"t3_thread_interrupt"')) interruptCalls += 1;
        return real(input, init);
      },
    });
    yield* here.remote.start();
    yield* there.setRun(loginId, "running");
    yield* move(here, "take");
    assert.lengthOf(yield* tasks(here), 1);
    yield* there.setRun(loginId, "completed");
    yield* until(here, captainId, tasks(here), ([current]) => current?.result != null);
    const now = yield* DateTime.now;
    const leadSink = Context.get(there.context, EventSink.EventSinkV2);
    for (let ordinal = 2; ordinal <= 51; ordinal += 1) {
      const runId = RunId.make(`run:${loginId}:direct:${ordinal}`);
      yield* leadSink.write({
        commandId: CommandId.make(`command:${runId}`),
        events: [
          {
            id: EventId.make(`event:${runId}`),
            type: "run.updated",
            threadId: loginId,
            runId,
            nodeId: NodeId.make(`node:${loginId}`),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId: loginId,
              ordinal,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`message:${runId}`),
              rootNodeId: NodeId.make(`node:${loginId}`),
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
    }
    const latestRunId = RunId.make(`run:${loginId}:direct:52`);
    yield* leadSink.write({
      commandId: CommandId.make(`command:${latestRunId}`),
      events: [
        {
          id: EventId.make(`event:${latestRunId}`),
          type: "run.updated",
          threadId: loginId,
          runId: latestRunId,
          nodeId: NodeId.make(`node:${loginId}`),
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: latestRunId,
            threadId: loginId,
            ordinal: 52,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: ProviderThreadId.make(`provider-thread:${latestRunId}`),
            userMessageId: MessageId.make(`message:${latestRunId}`),
            rootNodeId: NodeId.make(`node:${loginId}`),
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    const workerId = ThreadId.make("thread:late-worker");
    const lead = yield* there.read(loginId);
    yield* leadSink.write({
      commandId: CommandId.make(`command:create:${workerId}`),
      events: [
        {
          id: EventId.make(`event:create:${workerId}`),
          type: "thread.created",
          threadId: workerId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...lead,
            id: workerId,
            title: "late-worker",
            delegatedFrom: undefined,
            lineage: {
              rootThreadId: loginId,
              parentThreadId: loginId,
              relationshipToParent: "subagent",
            },
          },
        },
      ],
    });
    yield* there.startActiveRun(workerId);
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:stop-captain-after-50-runs"),
      threadId: captainId,
    });
    yield* until(
      there,
      workerId,
      there.threads.getThreadRecords(workerId, ["turnItems"]),
      ({ turnItems }) => turnItems.some((item) => item.type === "run_interrupt_request"),
    );
    const captain = yield* until(
      here,
      captainId,
      here.read(captainId),
      (thread) => thread.linkedThreads?.[0]?.stoppedThere === true,
    );
    assert.strictEqual(captain.linkedThreads?.[0]?.stopCount, 1);
    assert.strictEqual(interruptCalls, 1);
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
  "replaying a legacy delegated-tasks.stop without claimStopIds still stops a recorded claimed run",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* there.startActiveRun(loginId);
    yield* move(here, "take");
    assert.lengthOf(yield* tasks(here), 1);
    // Simulate a pre-upgrade delegated-tasks.stop effect: no markClaimedStopsOwed ran
    // and claimStopIds is undefined.
    yield* here.threads.stopDelegatedTasks({
      threadId: captainId,
      commandId: CommandId.make("command:legacy-stop-replay"),
      reason: undefined,
      stoppedBy: undefined,
    });
    const [afterLocalStop] = yield* tasks(here);
    assert.strictEqual(afterLocalStop?.status, "interrupted");
    assert.isUndefined((yield* here.read(captainId)).linkedThreads?.[0]?.stoppedThere);
    yield* until(
      there,
      loginId,
      there.threads.getThreadRecords(loginId, ["turnItems"]),
      ({ turnItems }) => turnItems.some((item) => item.type === "run_interrupt_request"),
    );
    yield* until(
      here,
      captainId,
      tasks(here),
      ([current]) => current?.remoteChild?.stoppedThere === true,
    );
  }),
);

live(
  "stopDelegatedTasks stops interrupting workers once the claimed lead is taken back",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* move(here, "take");
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.isDefined(claim);
    const worker1 = ThreadId.make("thread:worker-1");
    const worker2 = ThreadId.make("thread:worker-2");
    const lead = yield* there.read(loginId);
    const now = yield* DateTime.now;
    const sink = Context.get(there.context, EventSink.EventSinkV2);
    for (const workerId of [worker1, worker2]) {
      yield* sink.write({
        commandId: CommandId.make(`command:create:${workerId}`),
        events: [
          {
            id: EventId.make(`event:create:${workerId}`),
            type: "thread.created",
            threadId: workerId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...lead,
              id: workerId,
              title: workerId,
              delegatedFrom: undefined,
              lineage: {
                rootThreadId: loginId,
                parentThreadId: loginId,
                relationshipToParent: "subagent",
              },
            },
          },
        ],
      });
      yield* there.startActiveRun(workerId);
    }
    yield* there.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:take-back-before-worker-stops"),
      threadId: loginId,
      captainThreadId: null,
    });
    const error = yield* there.threads
      .stopDelegatedTasks({
        threadId: loginId,
        commandId: CommandId.make("command:stop-after-takeback"),
        expectedCaptainClaim: { threadId: loginId, claimId: claim!.claimId },
      })
      .pipe(Effect.flip);
    assert.strictEqual(error._tag, "OrchestratorDispatchError");
    assert.strictEqual(error.cause, CAPTAIN_CLAIM_RELEASED_CAUSE);
    for (const workerId of [worker1, worker2]) {
      const records = yield* there.threads.getThreadRecords(workerId, ["runs", "turnItems"]);
      assert.isFalse(records.turnItems.some((item) => item.type === "run_interrupt_request"));
      assert.strictEqual(records.runs[0]?.status, "running");
    }
  }),
);

live(
  "retrying a stop does not interrupt a recorded remote task claimed after the original stop",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* move(here, "take");
    const stopCommandId = CommandId.make("command:stop-captain-before-recorded-claim");
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    const laterId = ThreadId.make("thread:later-recorded");
    yield* there.addThread(laterId);
    yield* there.startActiveRun(laterId);
    yield* here.claims.move({
      captainThreadId: captainId,
      environmentId: box.environmentId,
      threadId: laterId,
      move: "take",
    });
    const laterTaskBefore = (yield* tasks(here)).find(
      (task) => task.remoteChild?.threadId === laterId,
    );
    assert.strictEqual(laterTaskBefore?.status, "running");
    // Replay the original stop receipt and run stopDelegatedTasks with the claims it covered.
    const replayed = yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    const claimStops = stoppedClaimsFromEvents(captainId, replayed.storedEvents);
    yield* here.threads.stopDelegatedTasks({
      threadId: captainId,
      commandId: stopCommandId,
      ...(claimStops === undefined ? {} : { claimStops }),
    });
    const laterTaskAfter = (yield* tasks(here)).find(
      (task) => task.remoteChild?.threadId === laterId,
    );
    assert.strictEqual(laterTaskAfter?.status, "running");
    assert.isNull(laterTaskAfter?.result ?? null);
    assert.isUndefined(laterTaskAfter?.remoteChild?.stoppedThere);
    const { runs, turnItems } = yield* there.threads.getThreadRecords(laterId, [
      "runs",
      "turnItems",
    ]);
    assert.isFalse(turnItems.some((item) => item.type === "run_interrupt_request"));
    assert.strictEqual(runs[0]?.status, "running");
  }),
);

live(
  "retrying a stop after ack does not interrupt a follow-up recorded under the same claim",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* there.startActiveRun(loginId);
    yield* move(here, "take");
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.isDefined(claim);
    const stopCommandId = CommandId.make("command:stop-captain-before-followup");
    const firstStop = yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    const firstClaimStops = stoppedClaimsFromEvents(captainId, firstStop.storedEvents);
    assert.deepEqual(firstClaimStops, [{ claimId: claim!.claimId, stopCount: 1 }]);
    yield* here.threads.stopDelegatedTasks({
      threadId: captainId,
      commandId: stopCommandId,
      claimStops: firstClaimStops,
    });
    yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.[0]?.stoppedThere === true,
    );
    // Start a new captain turn and record a follow-up under the same still-held claim.
    yield* here.startActiveRun(captainId);
    const captainRun = (yield* here.threads.getThreadRecords(captainId, ["runs"])).runs.findLast(
      (run) => run.status === "running",
    );
    assert.isDefined(captainRun?.rootNodeId);
    yield* here.threads.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("command:followup-same-claim-after-stop"),
      parentThreadId: captainId,
      parentRunId: captainRun!.id,
      parentNodeId: captainRun!.rootNodeId!,
      task: "Follow up after the previous stop.",
      title: "follow-up",
      driver,
      modelSelection,
      remoteChild: {
        environmentId: box.environmentId,
        threadId: loginId,
        label: "Box",
        title: "follow-up",
        claimId: claim!.claimId,
      },
      completionWake: "always",
    });
    const followUpBefore = (yield* tasks(here)).find((task) => task.title === "follow-up");
    assert.strictEqual(followUpBefore?.status, "running");
    assert.strictEqual(followUpBefore?.remoteChild?.claimStopCount, 1);

    // Retry the original Stop with the same commandId.
    const replayed = yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    const replayedClaimStops = stoppedClaimsFromEvents(captainId, replayed.storedEvents);
    yield* here.threads.stopDelegatedTasks({
      threadId: captainId,
      commandId: stopCommandId,
      ...(replayedClaimStops === undefined ? {} : { claimStops: replayedClaimStops }),
    });
    const followUpAfter = (yield* tasks(here)).find((task) => task.title === "follow-up");
    assert.strictEqual(followUpAfter?.status, "running");
    assert.isNull(followUpAfter?.result ?? null);
    assert.isUndefined(followUpAfter?.remoteChild?.stoppedThere);
  }),
);

live(
  "remote complete and stop recheck expectedCaptainClaim under the lead lock after takeover races ahead",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* move(here, "take");
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.isDefined(claim);
    const workerId = ThreadId.make("thread:worker-remote-race");
    const otherThreadId = ThreadId.make("thread:remote-race-target");
    const lead = yield* there.read(loginId);
    const now = yield* DateTime.now;
    const sink = Context.get(there.context, EventSink.EventSinkV2);
    yield* sink.write({
      commandId: CommandId.make(`command:create:${workerId}`),
      events: [
        {
          id: EventId.make(`event:create:${workerId}`),
          type: "thread.created",
          threadId: workerId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...lead,
            id: workerId,
            title: workerId,
            delegatedFrom: undefined,
            lineage: {
              rootThreadId: loginId,
              parentThreadId: loginId,
              relationshipToParent: "subagent",
            },
          },
        },
      ],
    });
    yield* there.startActiveRun(workerId);
    const workerRun = (yield* there.threads.getThreadRecords(workerId, ["runs"])).runs[0]!;
    yield* there.threads.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("command:worker-remote-running"),
      parentThreadId: workerId,
      parentRunId: workerRun.id,
      parentNodeId: workerRun.rootNodeId!,
      task: "Running remote task.",
      title: "worker-remote-running",
      driver,
      modelSelection,
      remoteChild: {
        environmentId: box.environmentId,
        threadId: otherThreadId,
        label: "Box",
        title: "worker-remote-running",
      },
      completionWake: "always",
    });
    yield* there.threads.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("command:worker-remote-finished"),
      parentThreadId: workerId,
      parentRunId: workerRun.id,
      parentNodeId: workerRun.rootNodeId!,
      task: "Finished remote task.",
      title: "worker-remote-finished",
      driver,
      modelSelection,
      remoteChild: {
        environmentId: box.environmentId,
        threadId: ThreadId.make("thread:remote-race-finished"),
        label: "Box",
        title: "worker-remote-finished",
      },
      completionWake: "always",
    });
    const workerTasks = (yield* there.threads.getThreadRecords(workerId, ["subagents"])).subagents;
    const finishedTask = workerTasks.find((task) => task.title === "worker-remote-finished")!;
    yield* there.threads.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make("command:finish-worker-remote"),
      parentThreadId: workerId,
      taskId: finishedTask.id,
      status: "completed",
      result: "Done.",
      stoppedThere: "ran-out",
    });

    // Simulate takeover committing after assertExpectedCaptainClaim read the old claim,
    // right before each remote command acquires the lead lock.
    const thereOrchestrator = Context.get(there.context, Orchestrator.OrchestratorV2);
    let takeoverCommitted = false;
    const raceDispatch: typeof thereOrchestrator.dispatch = (command) =>
      Effect.gen(function* () {
        if (!takeoverCommitted) {
          takeoverCommitted = true;
          yield* thereOrchestrator.dispatch({
            type: "thread.captain.assign",
            commandId: CommandId.make("command:take-back-during-remote-stop"),
            threadId: loginId,
            captainThreadId: null,
          });
        }
        return yield* thereOrchestrator.dispatch(command);
      });

    const runningError = yield* there.threads
      .stopDelegatedTasks({
        threadId: workerId,
        commandId: CommandId.make("command:stop-worker-running-race"),
        expectedCaptainClaim: { threadId: loginId, claimId: claim!.claimId },
        remoteDispatch: raceDispatch,
      })
      .pipe(Effect.flip);
    assert.strictEqual(runningError._tag, "OrchestratorDispatchError");
    assert.strictEqual(runningError.cause, CAPTAIN_CLAIM_RELEASED_CAUSE);

    const finishedError = yield* there.threads
      .dispatch({
        type: "delegated_task.remote.stop",
        commandId: CommandId.make("command:stop-worker-finished-race"),
        parentThreadId: workerId,
        taskId: finishedTask.id,
        expectedCaptainClaimId: claim!.claimId,
        expectedCaptainClaimThreadId: loginId,
      })
      .pipe(Effect.flip);
    assert.strictEqual(finishedError._tag, "OrchestratorDispatchError");
    assert.strictEqual(finishedError.cause, CAPTAIN_CLAIM_RELEASED_CAUSE);

    const after = (yield* there.threads.getThreadRecords(workerId, ["subagents"])).subagents;
    const runningAfter = after.find((task) => task.title === "worker-remote-running");
    const finishedAfter = after.find((task) => task.title === "worker-remote-finished");
    assert.strictEqual(runningAfter?.status, "running");
    assert.isNull(runningAfter?.result ?? null);
    assert.isUndefined(runningAfter?.remoteChild?.stoppedThere);
    assert.strictEqual(finishedAfter?.remoteChild?.stoppedThere, true);
  }),
);

live(
  "retrying a legacy MCP Stop receipt without a claim-stop event still stops the claimed remote run",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* there.startActiveRun(loginId);
    yield* move(here, "take");
    assert.lengthOf(yield* tasks(here), 1);
    // A base-server MCP Stop receipt has no claim-stop thread.tags-updated event.
    assert.isUndefined(stoppedClaimsFromEvents(captainId, []));
    const claimStops = stoppedClaimsFromEvents(captainId, []);
    yield* here.threads.stopDelegatedTasks({
      threadId: captainId,
      commandId: CommandId.make("command:legacy-mcp-stop-replay"),
      reason: undefined,
      stoppedBy: undefined,
      ...(claimStops === undefined ? {} : { claimStops }),
    });
    const [afterLocalStop] = yield* tasks(here);
    assert.strictEqual(afterLocalStop?.status, "interrupted");
    assert.isUndefined(afterLocalStop?.remoteChild?.stoppedThere);
    yield* until(
      there,
      loginId,
      there.threads.getThreadRecords(loginId, ["turnItems"]),
      ({ turnItems }) => turnItems.some((item) => item.type === "run_interrupt_request"),
    );
    yield* until(
      here,
      captainId,
      tasks(here),
      ([current]) => current?.remoteChild?.stoppedThere === true,
    );
  }),
);

live(
  "retrying a zero-claim captain Stop does not interrupt a remote task claimed afterward",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    const stopCommandId = CommandId.make("command:stop-zero-claim-captain");
    const firstStop = yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    assert.deepEqual(stoppedClaimsFromEvents(captainId, firstStop.storedEvents), []);
    assert.isDefined(firstStop.acceptedAt);

    // Take over an already-running remote lead after the zero-claim Stop committed.
    yield* there.startActiveRun(loginId);
    yield* move(here, "take");
    assert.lengthOf(yield* tasks(here), 1);

    // Replay the original zero-claim Stop receipt (as a retry or race before
    // stopDelegatedTasks runs). The explicit empty claim set prevents stopping the new claim.
    const replayed = yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    const claimStops = stoppedClaimsFromEvents(captainId, replayed.storedEvents);
    assert.deepEqual(claimStops, []);
    yield* here.threads.stopDelegatedTasks({
      threadId: captainId,
      commandId: stopCommandId,
      ...(replayed.acceptedAt === undefined
        ? {}
        : { requestedAt: DateTime.formatIso(replayed.acceptedAt) }),
      ...(claimStops === undefined ? {} : { claimStops }),
    });

    const [afterRetry] = yield* tasks(here);
    assert.strictEqual(afterRetry?.status, "running");
    assert.isNull(afterRetry?.result ?? null);
    assert.isUndefined(afterRetry?.remoteChild?.stoppedThere);
    const { runs, turnItems } = yield* there.threads.getThreadRecords(loginId, [
      "runs",
      "turnItems",
    ]);
    assert.isFalse(turnItems.some((item) => item.type === "run_interrupt_request"));
    assert.strictEqual(runs[0]?.status, "running");

    // Pre-upgrade captain Stop events without a claim-stop linkedThreads update stay legacy.
    const captain = yield* here.read(captainId);
    const now = yield* DateTime.now;
    const legacyUndefinedEvent = {
      event: {
        id: EventId.make("event:legacy-undefined-claims"),
        type: "thread.tags-updated" as const,
        threadId: captainId,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: { ...captain, linkedThreads: undefined },
      },
    };
    assert.isUndefined(stoppedClaimsFromEvents(captainId, [legacyUndefinedEvent]));
    const unnumberedClaimEvent = {
      event: {
        id: EventId.make("event:legacy-unnumbered-claims"),
        type: "thread.tags-updated" as const,
        threadId: captainId,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          ...captain,
          linkedThreads: captain.linkedThreads?.map(
            ({ stoppedThere: _stopped, stopCount: _count, ...rest }) => rest,
          ),
        },
      },
    };
    assert.isUndefined(stoppedClaimsFromEvents(captainId, [unnumberedClaimEvent]));
  }),
);

live(
  "retrying a completed Stop on a claimed lead does not interrupt a worker started afterward",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* move(here, "take");
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.isDefined(claim);
    const lead = yield* there.read(loginId);
    const sink = Context.get(there.context, EventSink.EventSinkV2);
    const createChild = (workerId: ThreadId, createdAt: DateTime.Utc) =>
      sink.write({
        commandId: CommandId.make(`command:create:${workerId}`),
        events: [
          {
            id: EventId.make(`event:create:${workerId}`),
            type: "thread.created",
            threadId: workerId,
            providerInstanceId: instanceId,
            occurredAt: createdAt,
            payload: {
              ...lead,
              id: workerId,
              title: workerId,
              createdAt,
              updatedAt: createdAt,
              delegatedFrom: undefined,
              lineage: {
                rootThreadId: loginId,
                parentThreadId: loginId,
                relationshipToParent: "subagent",
              },
            },
          },
        ],
      });

    const idleWorker = ThreadId.make("thread:worker-idle-before-stop");
    yield* createChild(idleWorker, yield* DateTime.now);
    const stopCommandId = CommandId.make("command:stop-lead-dropped-reply");
    const firstStop = yield* there.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: loginId,
      stopDelegatedTasks: false,
      expectedCaptainClaimId: claim!.claimId,
    });
    yield* there.threads.stopDelegatedTasks({
      threadId: loginId,
      commandId: stopCommandId,
      ...(firstStop.acceptedAt === undefined
        ? {}
        : { requestedAt: DateTime.formatIso(firstStop.acceptedAt) }),
      expectedCaptainClaim: { threadId: loginId, claimId: claim!.claimId },
    });

    // After Stop succeeded and its reply was dropped, start a new worker and a new run on the idle one.
    const laterWorker = ThreadId.make("thread:worker-started-after-stop");
    yield* createChild(laterWorker, DateTime.add(yield* DateTime.now, { seconds: 1 }));
    yield* there.startActiveRun(laterWorker);
    yield* there.startActiveRun(idleWorker);

    const replayed = yield* there.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: loginId,
      stopDelegatedTasks: false,
      expectedCaptainClaimId: claim!.claimId,
    });
    assert.isTrue(replayed.replayed);
    yield* there.threads.stopDelegatedTasks({
      threadId: loginId,
      commandId: stopCommandId,
      ...(replayed.acceptedAt === undefined
        ? {}
        : { requestedAt: DateTime.formatIso(replayed.acceptedAt) }),
      expectedCaptainClaim: { threadId: loginId, claimId: claim!.claimId },
    });

    for (const workerId of [laterWorker, idleWorker]) {
      const records = yield* there.threads.getThreadRecords(workerId, ["runs", "turnItems"]);
      assert.isFalse(records.turnItems.some((item) => item.type === "run_interrupt_request"));
      assert.strictEqual(records.runs[0]?.status, "running");
    }
  }),
);

live(
  "retrying an unfinished Stop honors requestedAt cutoff for newer workers and runs",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* move(here, "take");
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.isDefined(claim);
    const lead = yield* there.read(loginId);
    const sink = Context.get(there.context, EventSink.EventSinkV2);
    const createChild = (workerId: ThreadId, createdAt: DateTime.Utc) =>
      sink.write({
        commandId: CommandId.make(`command:create:${workerId}`),
        events: [
          {
            id: EventId.make(`event:create:${workerId}`),
            type: "thread.created",
            threadId: workerId,
            providerInstanceId: instanceId,
            occurredAt: createdAt,
            payload: {
              ...lead,
              id: workerId,
              title: workerId,
              createdAt,
              updatedAt: createdAt,
              delegatedFrom: undefined,
              lineage: {
                rootThreadId: loginId,
                parentThreadId: loginId,
                relationshipToParent: "subagent",
              },
            },
          },
        ],
      });

    const beforeAt = yield* DateTime.now;
    const idleWorker = ThreadId.make("thread:cutoff-idle-worker");
    const existingActiveWorker = ThreadId.make("thread:cutoff-existing-active");
    yield* createChild(idleWorker, beforeAt);
    yield* createChild(existingActiveWorker, beforeAt);
    yield* there.startActiveRun(existingActiveWorker);

    const stopCommandId = CommandId.make("command:stop-lead-unfinished-cutoff");
    const stopped = yield* there.threads.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: loginId,
      stopDelegatedTasks: false,
      expectedCaptainClaimId: claim!.claimId,
    });
    assert.isDefined(stopped.acceptedAt);
    const afterAt = DateTime.add(stopped.acceptedAt!, { seconds: 5 });

    // Simulate a worker created and an idle worker starting a run after the original Stop committed.
    const newerWorker = ThreadId.make("thread:cutoff-newer-worker");
    yield* createChild(newerWorker, afterAt);
    yield* there.startActiveRun(newerWorker);
    const idleRunId = RunId.make(`run:${idleWorker}:after-stop`);
    const idleNodeId = NodeId.make(`node:${idleWorker}:after-stop`);
    yield* sink.write({
      commandId: CommandId.make(`command:run:${idleWorker}:after-stop`),
      events: [
        {
          id: EventId.make(`event:node:${idleWorker}:after-stop`),
          type: "node.updated",
          threadId: idleWorker,
          runId: idleRunId,
          nodeId: idleNodeId,
          providerInstanceId: instanceId,
          driver,
          occurredAt: afterAt,
          payload: {
            id: idleNodeId,
            threadId: idleWorker,
            runId: idleRunId,
            parentNodeId: null,
            rootNodeId: idleNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: ProviderThreadId.make(`provider-thread:${idleWorker}`),
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: afterAt,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`event:run:${idleWorker}:after-stop`),
          type: "run.updated",
          threadId: idleWorker,
          runId: idleRunId,
          nodeId: idleNodeId,
          providerInstanceId: instanceId,
          occurredAt: afterAt,
          payload: {
            id: idleRunId,
            threadId: idleWorker,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: ProviderThreadId.make(`provider-thread:${idleWorker}`),
            userMessageId: MessageId.make(`message:${idleWorker}:after-stop`),
            rootNodeId: idleNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: afterAt,
            startedAt: afterAt,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });

    // No completion receipt was written yet, so stopDelegatedTasks walks with requestedAt cutoff.
    yield* there.threads.stopDelegatedTasks({
      threadId: loginId,
      commandId: stopCommandId,
      requestedAt: DateTime.formatIso(stopped.acceptedAt!),
      expectedCaptainClaim: { threadId: loginId, claimId: claim!.claimId },
    });

    const activeRecords = yield* there.threads.getThreadRecords(existingActiveWorker, [
      "runs",
      "turnItems",
    ]);
    assert.isTrue(activeRecords.turnItems.some((item) => item.type === "run_interrupt_request"));
    for (const workerId of [newerWorker, idleWorker]) {
      const records = yield* there.threads.getThreadRecords(workerId, ["runs", "turnItems"]);
      assert.isFalse(records.turnItems.some((item) => item.type === "run_interrupt_request"));
      assert.strictEqual(records.runs[0]?.status, "running");
    }
  }),
);

live(
  "thread.linked-thread.stopped is accepted as a zero-event no-op when stale, released, or deleted",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* move(here, "take");
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.isDefined(claim);

    // Stop #1 and Stop #2 bump stopCount to 2 before Stop #1's ack arrives.
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:claim-stop-1"),
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:claim-stop-2"),
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    const staleAck = yield* here.threads.dispatch({
      type: "thread.linked-thread.stopped",
      commandId: CommandId.make("command:linked-thread-stopped:stale"),
      threadId: captainId,
      claimId: claim!.claimId,
      stopCount: 1,
    });
    assert.deepEqual(staleAck.storedEvents, []);
    assert.strictEqual((yield* here.read(captainId)).linkedThreads?.[0]?.stoppedThere, false);
    assert.strictEqual((yield* here.read(captainId)).linkedThreads?.[0]?.stopCount, 2);

    // Release the claim; an in-flight ack must commit as a no-op instead of rejecting.
    yield* here.claims.lost(captainId, claim!.claimId);
    const releasedAck = yield* here.threads.dispatch({
      type: "thread.linked-thread.stopped",
      commandId: CommandId.make("command:linked-thread-stopped:released"),
      threadId: captainId,
      claimId: claim!.claimId,
      stopCount: 2,
    });
    assert.deepEqual(releasedAck.storedEvents, []);

    // Delete the captain; an ack targeting a deleted captain must also be a zero-event no-op.
    const secondThreadId = ThreadId.make("thread:second-remote-for-delete-ack");
    yield* there.addThread(secondThreadId);
    yield* here.claims.move({
      captainThreadId: captainId,
      environmentId: box.environmentId,
      threadId: secondThreadId,
      move: "take",
    });
    const [secondClaim] = (yield* here.read(captainId)).linkedThreads!;
    assert.isDefined(secondClaim);
    yield* here.threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:claim-stop-before-delete"),
      threadId: captainId,
      stopDelegatedTasks: false,
    });
    yield* here.threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("command:delete-captain-before-ack"),
      threadId: captainId,
    });
    const deletedAck = yield* here.threads.dispatch({
      type: "thread.linked-thread.stopped",
      commandId: CommandId.make("command:linked-thread-stopped:deleted"),
      threadId: captainId,
      claimId: secondClaim!.claimId,
      stopCount: secondClaim!.stopCount ?? 1,
    });
    assert.deepEqual(deletedAck.storedEvents, []);
  }),
);

live(
  "a machine on an older version is named as the reason",
  Effect.gen(function* () {
    const { here } = yield* setup({ box: descriptorOf("environment-box", "Box") });
    assert.strictEqual((yield* move(here, "take").pipe(Effect.flip)).reason, "incompatible");
  }),
);
