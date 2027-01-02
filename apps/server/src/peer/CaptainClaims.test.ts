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
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Hex from "effect/encoding/Hex";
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

live(
  "stops a taken thread with valid ids verbatim and hashes only overflowing stop ids",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    const realFetch = yield* FetchHttpClient.Fetch;
    const interruptCalls: Array<{
      readonly clientRequestId?: string;
      readonly stop?: boolean;
      readonly runId?: string;
    }> = [];
    const capturingFetch: typeof FetchHttpClient.Fetch.Service = async (input, init) => {
      if (init?.body instanceof Uint8Array) {
        const text = new TextDecoder().decode(init.body);
        if (text.includes('"t3_thread_interrupt"')) {
          const parsed = JSON.parse(text) as {
            params?: {
              arguments?: { clientRequestId?: string; stop?: boolean; runId?: string };
            };
          };
          interruptCalls.push(parsed.params?.arguments ?? {});
        }
      }
      return realFetch(input, init);
    };
    const shortId = ThreadId.make("thread:short-stop");
    const longRunningId = ThreadId.make(
      `thread:mcp:provider-session-1234567890-abcdef:${"a".repeat(220)}:0`,
    );
    const longQueuedId = ThreadId.make(
      `thread:mcp:provider-session-1234567890-abcdef:${"q".repeat(220)}:0`,
    );
    assert.isAbove(longRunningId.length, 256);
    assert.isAbove(longQueuedId.length, 256);
    yield* there.addThread(shortId);
    yield* there.addThread(longRunningId);
    yield* there.addThread(longQueuedId);
    yield* here.setRun(captainId, "running");
    yield* there.setRun(shortId, "running");
    yield* there.setRun(longRunningId, "running");
    const queuedRunId = yield* there.setRun(longQueuedId, "queued");
    for (const threadId of [shortId, longRunningId, longQueuedId]) {
      assert.deepEqual(
        yield* here.claims.move({
          captainThreadId: captainId,
          environmentId: box.environmentId,
          threadId,
          move: "take",
        }),
        { settled: true },
      );
    }
    const shortScope = {
      environmentId: laptop.environmentId,
      requestNamespace: "cancel-ns",
      thread: {
        threadId: captainId,
        providerSessionId: "captain",
        providerInstanceId: instanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    };
    const longScope = {
      ...shortScope,
      requestNamespace: `cancel-ns:${"b".repeat(120)}`,
    };
    const runWithCapture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, FetchHttpClient.Fetch, capturingFetch);

    // Valid stop IDs stay verbatim so retries match receipts written by older versions.
    const shortTask = (yield* tasks(here)).find((task) => task.remoteChild?.threadId === shortId)!;
    yield* runWithCapture(
      here.remote.cancel(shortScope, shortTask, {
        reason: "Stop short thread",
        clientRequestId: "short-key",
      }),
    );

    const runningTask = (yield* tasks(here)).find(
      (task) => task.remoteChild?.threadId === longRunningId,
    )!;
    yield* runWithCapture(
      here.remote.cancel(longScope, runningTask, {
        reason: "Stop long running thread",
        clientRequestId: "c".repeat(200),
      }),
    );
    const afterRunning = (yield* tasks(here)).find((task) => task.id === runningTask.id)!;
    assert.strictEqual(afterRunning.remoteChild?.stoppedThere, true);
    assert.strictEqual(afterRunning.result, "Cancelled: Stop long running thread");

    // Retry with the same clientRequestId produces the exact same bounded forwarded key.
    yield* runWithCapture(
      here.remote.cancel(longScope, afterRunning, {
        reason: "Stop long running thread",
        clientRequestId: "c".repeat(200),
      }),
    );

    const queuedTask = (yield* tasks(here)).find(
      (task) => task.remoteChild?.threadId === longQueuedId,
    )!;
    yield* runWithCapture(
      here.remote.cancel(longScope, queuedTask, {
        reason: "Stop long queued run",
        clientRequestId: "d".repeat(200),
      }),
    );
    const afterQueued = (yield* tasks(here)).find((task) => task.id === queuedTask.id)!;
    assert.strictEqual(afterQueued.remoteChild?.stoppedThere, true);
    assert.strictEqual(afterQueued.result, "Cancelled: Stop long queued run");
    assert.strictEqual(
      (yield* there.threads.getThreadRecords(longQueuedId, ["runs"])).runs.find(
        (run) => run.id === queuedRunId,
      )?.status,
      "cancelled",
    );

    const crypto = Context.get(here.context, Digest.Digest);
    const sha256Hex = (value: string) =>
      crypto
        .digest(Digest.sha256, new TextEncoder().encode(value))
        .pipe(Effect.map(Hex.encode), Effect.orDie);
    const forwardedId = (clientRequestId: string) =>
      sha256Hex(`remote-task:${captainId}\n${clientRequestId}`).pipe(
        Effect.map((hex) => `fwd:${hex}`),
      );
    const expectedShortId = yield* forwardedId(`cancel:cancel-ns:short-key:${shortId}`);
    const longNs = encodeURIComponent(longScope.requestNamespace);
    const expectedLongRunningId = yield* sha256Hex(
      JSON.stringify([`cancel:${longNs}:${"c".repeat(200)}`, longRunningId]),
    ).pipe(Effect.flatMap((hex) => forwardedId(`stop-sha256:${hex}`)));
    const expectedLongQueuedId = yield* sha256Hex(
      JSON.stringify([`cancel:${longNs}:${"d".repeat(200)}`, longQueuedId]),
    ).pipe(Effect.flatMap((hex) => forwardedId(`stop-sha256:${hex}`)));

    assert.lengthOf(interruptCalls, 4);
    assert.strictEqual(interruptCalls[0]?.stop, true);
    assert.strictEqual(interruptCalls[0]?.clientRequestId, expectedShortId);
    assert.strictEqual(interruptCalls[1]?.stop, true);
    assert.strictEqual(interruptCalls[1]?.clientRequestId, expectedLongRunningId);
    assert.strictEqual(interruptCalls[2]?.stop, true);
    assert.strictEqual(interruptCalls[2]?.clientRequestId, expectedLongRunningId);
    assert.strictEqual(interruptCalls[3]?.runId, queuedRunId);
    assert.strictEqual(interruptCalls[3]?.clientRequestId, expectedLongQueuedId);
    for (const call of interruptCalls) {
      assert.isString(call.clientRequestId);
      assert.isAtMost(call.clientRequestId!.length, 256);
    }
  }),
);

live(
  "retrying a run-scoped cancel with the same 256-char key does not stop the thread while a fresh key does",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    const realFetch = yield* FetchHttpClient.Fetch;
    const interruptCalls: Array<{
      readonly clientRequestId?: string;
      readonly stop?: boolean;
      readonly runId?: string;
    }> = [];
    const capturingFetch: typeof FetchHttpClient.Fetch.Service = async (input, init) => {
      if (init?.body instanceof Uint8Array) {
        const text = new TextDecoder().decode(init.body);
        if (text.includes('"t3_thread_interrupt"')) {
          const parsed = JSON.parse(text) as {
            params?: {
              arguments?: { clientRequestId?: string; stop?: boolean; runId?: string };
            };
          };
          interruptCalls.push(parsed.params?.arguments ?? {});
        }
      }
      return realFetch(input, init);
    };
    const remoteThreadId = ThreadId.make("thread:shared-remote");
    yield* there.addThread(remoteThreadId);
    yield* here.setRun(captainId, "running");
    const activeRunId = yield* there.setRun(remoteThreadId, "running");
    const now = yield* DateTime.now;
    const addQueuedRun = (suffix: string, ordinal: number) => {
      const runId = RunId.make(`run:${remoteThreadId}:${suffix}`);
      const nodeId = NodeId.make(`node:${remoteThreadId}:${suffix}`);
      return Context.get(there.context, EventSink.EventSinkV2)
        .write({
          commandId: CommandId.make(`command:run:${remoteThreadId}:${suffix}`),
          events: [
            {
              threadId: remoteThreadId,
              runId,
              nodeId,
              providerInstanceId: instanceId,
              occurredAt: now,
              id: EventId.make(`event:node:${remoteThreadId}:${suffix}`),
              type: "node.updated",
              driver,
              payload: {
                id: nodeId,
                threadId: remoteThreadId,
                runId,
                parentNodeId: null,
                rootNodeId: nodeId,
                kind: "root_turn",
                status: "running",
                countsForRun: true,
                providerThreadId: ProviderThreadId.make(`provider-thread:${remoteThreadId}`),
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
            {
              threadId: remoteThreadId,
              runId,
              nodeId,
              providerInstanceId: instanceId,
              occurredAt: now,
              id: EventId.make(`event:run:${remoteThreadId}:${suffix}`),
              type: "run.updated",
              payload: {
                id: runId,
                threadId: remoteThreadId,
                ordinal,
                providerInstanceId: instanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make(`message:${remoteThreadId}:${suffix}`),
                rootNodeId: nodeId,
                activeAttemptId: null,
                status: "queued",
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        })
        .pipe(Effect.as(runId));
    };
    const queuedTaskRunId = yield* addQueuedRun("b", 2);
    const otherQueuedRunId = yield* addQueuedRun("c", 3);

    // Take the thread so here records the remote child task, then attach it to queued run B.
    assert.deepEqual(
      yield* here.claims.move({
        captainThreadId: captainId,
        environmentId: box.environmentId,
        threadId: remoteThreadId,
        move: "take",
      }),
      { settled: true },
    );
    const taken = (yield* tasks(here)).find(
      (task) => task.remoteChild?.threadId === remoteThreadId,
    )!;
    const queuedTask = {
      ...taken,
      remoteChild: { ...taken.remoteChild!, runId: queuedTaskRunId },
    };
    const scope = {
      environmentId: laptop.environmentId,
      requestNamespace: "cancel-ns",
      thread: {
        threadId: captainId,
        providerSessionId: "captain",
        providerInstanceId: instanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    };
    const longKey = "k".repeat(256);
    const runWithCapture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, FetchHttpClient.Fetch, capturingFetch);

    // First cancel targets only queued run B.
    yield* runWithCapture(
      here.remote.cancel(scope, queuedTask, {
        reason: "Cancel queued follow-up",
        clientRequestId: longKey,
      }),
    );
    const cancelledTask = {
      ...(yield* tasks(here)).find((task) => task.id === taken.id)!,
      remoteChild: {
        ...(yield* tasks(here)).find((task) => task.id === taken.id)!.remoteChild!,
        runId: queuedTaskRunId,
      },
    };
    assert.strictEqual(cancelledTask.status, "cancelled");
    let runs = (yield* there.threads.getThreadRecords(remoteThreadId, ["runs"])).runs;
    assert.strictEqual(runs.find((run) => run.id === queuedTaskRunId)?.status, "cancelled");
    assert.strictEqual(runs.find((run) => run.id === activeRunId)?.status, "running");
    assert.strictEqual(runs.find((run) => run.id === otherQueuedRunId)?.queueHeld ?? false, false);

    // Retrying with the exact same 256-char key stays scoped to B and leaves A and C alone.
    yield* runWithCapture(
      here.remote.cancel(scope, cancelledTask, {
        reason: "Cancel queued follow-up",
        clientRequestId: longKey,
      }),
    );
    runs = (yield* there.threads.getThreadRecords(remoteThreadId, ["runs"])).runs;
    assert.strictEqual(runs.find((run) => run.id === activeRunId)?.status, "running");
    assert.strictEqual(runs.find((run) => run.id === otherQueuedRunId)?.queueHeld ?? false, false);

    // A fresh key stops the thread and holds remaining queued work.
    yield* runWithCapture(
      here.remote.cancel(scope, cancelledTask, {
        reason: "Stop later work",
        clientRequestId: "fresh-stop-key",
      }),
    );
    runs = (yield* there.threads.getThreadRecords(remoteThreadId, ["runs"])).runs;
    assert.strictEqual(runs.find((run) => run.id === otherQueuedRunId)?.queueHeld, true);

    const crypto = Context.get(here.context, Digest.Digest);
    const sha256Hex = (value: string) =>
      crypto
        .digest(Digest.sha256, new TextEncoder().encode(value))
        .pipe(Effect.map(Hex.encode), Effect.orDie);
    const expectedLongCancelId = yield* sha256Hex(
      JSON.stringify([`cancel:cancel-ns:${longKey}`, remoteThreadId]),
    ).pipe(
      Effect.flatMap((hex) =>
        sha256Hex(`remote-task:${captainId}\nstop-sha256:${hex}`).pipe(
          Effect.map((fwd) => `fwd:${fwd}`),
        ),
      ),
    );

    assert.lengthOf(interruptCalls, 3);
    assert.strictEqual(interruptCalls[0]?.runId, queuedTaskRunId);
    assert.isUndefined(interruptCalls[0]?.stop);
    assert.strictEqual(interruptCalls[1]?.runId, queuedTaskRunId);
    assert.isUndefined(interruptCalls[1]?.stop);
    assert.strictEqual(interruptCalls[0]?.clientRequestId, expectedLongCancelId);
    assert.strictEqual(interruptCalls[1]?.clientRequestId, expectedLongCancelId);
    assert.strictEqual(interruptCalls[2]?.stop, true);
  }),
);

const setupSharedQueuedCancel = Effect.fn(function* (threadSuffix: string) {
  const { here, there } = yield* setup();
  const realFetch = yield* FetchHttpClient.Fetch;
  const remoteThreadId = ThreadId.make(`thread:shared-remote-${threadSuffix}`);
  yield* there.addThread(remoteThreadId);
  yield* here.setRun(captainId, "running");
  const activeRunId = yield* there.setRun(remoteThreadId, "running");
  const now = yield* DateTime.now;
  const addQueuedRun = (suffix: string, ordinal: number) => {
    const runId = RunId.make(`run:${remoteThreadId}:${suffix}`);
    const nodeId = NodeId.make(`node:${remoteThreadId}:${suffix}`);
    return Context.get(there.context, EventSink.EventSinkV2)
      .write({
        commandId: CommandId.make(`command:run:${remoteThreadId}:${suffix}`),
        events: [
          {
            threadId: remoteThreadId,
            runId,
            nodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            id: EventId.make(`event:node:${remoteThreadId}:${suffix}`),
            type: "node.updated",
            driver,
            payload: {
              id: nodeId,
              threadId: remoteThreadId,
              runId,
              parentNodeId: null,
              rootNodeId: nodeId,
              kind: "root_turn",
              status: "running",
              countsForRun: true,
              providerThreadId: ProviderThreadId.make(`provider-thread:${remoteThreadId}`),
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            threadId: remoteThreadId,
            runId,
            nodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            id: EventId.make(`event:run:${remoteThreadId}:${suffix}`),
            type: "run.updated",
            payload: {
              id: runId,
              threadId: remoteThreadId,
              ordinal,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`message:${remoteThreadId}:${suffix}`),
              rootNodeId: nodeId,
              activeAttemptId: null,
              status: "queued",
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      })
      .pipe(Effect.as(runId));
  };
  const queuedTaskRunId = yield* addQueuedRun("b", 2);
  const otherQueuedRunId = yield* addQueuedRun("c", 3);
  assert.deepEqual(
    yield* here.claims.move({
      captainThreadId: captainId,
      environmentId: box.environmentId,
      threadId: remoteThreadId,
      move: "take",
    }),
    { settled: true },
  );
  const taken = (yield* tasks(here)).find((task) => task.remoteChild?.threadId === remoteThreadId)!;
  const queuedTask = {
    ...taken,
    remoteChild: { ...taken.remoteChild!, runId: queuedTaskRunId },
  };
  yield* Context.get(here.context, EventSink.EventSinkV2).write({
    commandId: CommandId.make(`command:attach-queued-run:${remoteThreadId}`),
    events: [
      {
        id: EventId.make(`event:attach-queued-run:${remoteThreadId}`),
        type: "subagent.updated",
        threadId: captainId,
        ...(taken.runId === null ? {} : { runId: taken.runId }),
        nodeId: taken.id,
        driver: taken.driver,
        occurredAt: now,
        payload: queuedTask,
      },
    ],
  });
  const scope = {
    environmentId: laptop.environmentId,
    requestNamespace: "cancel-ns",
    thread: {
      threadId: captainId,
      providerSessionId: "captain",
      providerInstanceId: instanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"] as const),
    issuedAt: 0,
  };
  const taskWithQueuedRun = Effect.fnUntraced(function* () {
    const current = (yield* tasks(here)).find((task) => task.id === taken.id)!;
    return {
      ...current,
      remoteChild: { ...current.remoteChild!, runId: queuedTaskRunId },
    };
  });
  return {
    here,
    there,
    realFetch,
    remoteThreadId,
    activeRunId,
    queuedTaskRunId,
    otherQueuedRunId,
    queuedTask,
    scope,
    taskWithQueuedRun,
  };
});

live(
  "retrying a run-scoped 256-char cancel stays scoped when the follower records stoppedThere first",
  Effect.gen(function* () {
    const {
      here,
      there,
      realFetch,
      remoteThreadId,
      activeRunId,
      queuedTaskRunId,
      otherQueuedRunId,
      queuedTask,
      scope,
      taskWithQueuedRun,
    } = yield* setupSharedQueuedCancel("follower-race");
    const interruptCalls: Array<{
      readonly clientRequestId?: string;
      readonly stop?: boolean;
      readonly runId?: string;
    }> = [];
    const interruptDone = Promise.withResolvers<void>();
    const releaseInterrupt = Promise.withResolvers<void>();
    let followerBeatCancel = false;
    const racingFetch: typeof FetchHttpClient.Fetch.Service = async (input, init) => {
      const response = await realFetch(input, init);
      if (init?.body instanceof Uint8Array) {
        const text = new TextDecoder().decode(init.body);
        if (text.includes('"t3_thread_interrupt"')) {
          const parsed = JSON.parse(text) as {
            params?: {
              arguments?: { clientRequestId?: string; stop?: boolean; runId?: string };
            };
          };
          interruptCalls.push(parsed.params?.arguments ?? {});
          if (!followerBeatCancel) {
            followerBeatCancel = true;
            interruptDone.resolve();
            await releaseInterrupt.promise;
          }
        }
      }
      return response;
    };
    const longKey = "r".repeat(256);
    const runWithCapture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, FetchHttpClient.Fetch, racingFetch);

    const cancelFiber = yield* Effect.forkScoped(
      runWithCapture(
        here.remote.cancel(scope, queuedTask, {
          reason: "Cancel queued follow-up",
          clientRequestId: longKey,
        }),
      ),
    );
    yield* Effect.promise(() => interruptDone.promise);
    // Simulate the follower observing B's cancellation and committing stoppedThere: true
    // before cancel()'s own delayed interrupt response returns.
    yield* here.threads.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make("command:follower-beat-cancel"),
      parentThreadId: captainId,
      taskId: queuedTask.id,
      status: "cancelled",
      result: "Cancelled on peer",
      stoppedThere: "ran-out",
      remoteResultRunId: queuedTaskRunId,
    });
    releaseInterrupt.resolve();
    yield* Fiber.join(cancelFiber);
    const cancelledTask = yield* taskWithQueuedRun();
    assert.strictEqual(cancelledTask.status, "cancelled");
    assert.strictEqual(cancelledTask.remoteChild?.stoppedThere, true);

    yield* runWithCapture(
      here.remote.cancel(scope, cancelledTask, {
        reason: "Cancel queued follow-up",
        clientRequestId: longKey,
      }),
    );
    let runs = (yield* there.threads.getThreadRecords(remoteThreadId, ["runs"])).runs;
    assert.strictEqual(runs.find((run) => run.id === queuedTaskRunId)?.status, "cancelled");
    assert.strictEqual(runs.find((run) => run.id === activeRunId)?.status, "running");
    assert.strictEqual(runs.find((run) => run.id === otherQueuedRunId)?.queueHeld ?? false, false);

    yield* runWithCapture(
      here.remote.cancel(scope, cancelledTask, {
        reason: "Stop later work",
        clientRequestId: "fresh-stop-after-race",
      }),
    );
    runs = (yield* there.threads.getThreadRecords(remoteThreadId, ["runs"])).runs;
    assert.strictEqual(runs.find((run) => run.id === otherQueuedRunId)?.queueHeld, true);

    assert.lengthOf(interruptCalls, 3);
    assert.strictEqual(interruptCalls[0]?.runId, queuedTaskRunId);
    assert.isUndefined(interruptCalls[0]?.stop);
    assert.strictEqual(interruptCalls[1]?.runId, queuedTaskRunId);
    assert.isUndefined(interruptCalls[1]?.stop);
    assert.strictEqual(interruptCalls[1]?.clientRequestId, interruptCalls[0]?.clientRequestId);
    assert.strictEqual(interruptCalls[2]?.stop, true);
  }),
);

live(
  "retrying a 256-char cancel after an offline read failure and follower recovery stays scoped",
  Effect.gen(function* () {
    const {
      here,
      there,
      realFetch,
      remoteThreadId,
      activeRunId,
      queuedTaskRunId,
      otherQueuedRunId,
      queuedTask,
      scope,
      taskWithQueuedRun,
    } = yield* setupSharedQueuedCancel("offline-recovery");
    const interruptCalls: Array<{
      readonly clientRequestId?: string;
      readonly stop?: boolean;
      readonly runId?: string;
    }> = [];
    let readUnavailable = true;
    const flakyFetch: typeof FetchHttpClient.Fetch.Service = async (input, init) => {
      if (init?.body instanceof Uint8Array) {
        const text = new TextDecoder().decode(init.body);
        if (readUnavailable && text.includes('"t3_thread_read"')) {
          throw new TypeError("peer temporarily unreachable");
        }
        if (text.includes('"t3_thread_interrupt"')) {
          const parsed = JSON.parse(text) as {
            params?: {
              arguments?: { clientRequestId?: string; stop?: boolean; runId?: string };
            };
          };
          interruptCalls.push(parsed.params?.arguments ?? {});
        }
      }
      return realFetch(input, init);
    };
    const longKey = "f".repeat(256);
    const runWithCapture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, FetchHttpClient.Fetch, flakyFetch);

    // First cancel happens while the peer cannot be read.
    yield* runWithCapture(
      here.remote.cancel(scope, queuedTask, {
        reason: "Cancel queued follow-up offline",
        clientRequestId: longKey,
      }),
    );
    const pendingTask = yield* taskWithQueuedRun();
    assert.strictEqual(pendingTask.status, "cancelled");
    assert.isUndefined(pendingTask.remoteChild?.stoppedThere);
    assert.isString(pendingTask.remoteChild?.cancelRequestId);
    assert.lengthOf(interruptCalls, 0);

    // Restore the link and let the follower recover and cancel B using the preserved cancel key.
    readUnavailable = false;
    yield* Effect.provideService(
      Effect.gen(function* () {
        yield* here.remote.start();
        const recovered = yield* here.threads
          .streamStoredEventsFrom({
            threadId: captainId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === queuedTask.id &&
                stored.event.payload.remoteChild?.stoppedThere === true,
            ),
            Stream.runHead,
          );
        assert.isTrue(Option.isSome(recovered));
      }),
      FetchHttpClient.Fetch,
      flakyFetch,
    );
    const recoveredTask = yield* taskWithQueuedRun();
    assert.strictEqual(recoveredTask.remoteChild?.stoppedThere, true);
    assert.isUndefined(recoveredTask.remoteChild?.cancelRequestId);
    assert.lengthOf(interruptCalls, 1);
    const crypto = Context.get(here.context, Digest.Digest);
    const expectedForwardedCancelId = yield* crypto
      .digest(
        Digest.sha256,
        new TextEncoder().encode(
          `remote-task:${captainId}\n${pendingTask.remoteChild!.cancelRequestId}`,
        ),
      )
      .pipe(
        Effect.map((digest) => `fwd:${Hex.encode(digest)}`),
        Effect.orDie,
      );
    assert.strictEqual(interruptCalls[0]?.clientRequestId, expectedForwardedCancelId);
    let runs = (yield* there.threads.getThreadRecords(remoteThreadId, ["runs"])).runs;
    assert.strictEqual(runs.find((run) => run.id === queuedTaskRunId)?.status, "cancelled");
    assert.strictEqual(runs.find((run) => run.id === activeRunId)?.status, "running");
    assert.strictEqual(runs.find((run) => run.id === otherQueuedRunId)?.queueHeld ?? false, false);

    // Retry the original 256-char request: it must stay scoped to B.
    yield* runWithCapture(
      here.remote.cancel(scope, recoveredTask, {
        reason: "Cancel queued follow-up offline",
        clientRequestId: longKey,
      }),
    );
    runs = (yield* there.threads.getThreadRecords(remoteThreadId, ["runs"])).runs;
    assert.strictEqual(runs.find((run) => run.id === activeRunId)?.status, "running");
    assert.strictEqual(runs.find((run) => run.id === otherQueuedRunId)?.queueHeld ?? false, false);

    // A fresh request stops later work on the thread.
    yield* runWithCapture(
      here.remote.cancel(scope, recoveredTask, {
        reason: "Stop later work",
        clientRequestId: "fresh-stop-after-recovery",
      }),
    );
    runs = (yield* there.threads.getThreadRecords(remoteThreadId, ["runs"])).runs;
    assert.strictEqual(runs.find((run) => run.id === otherQueuedRunId)?.queueHeld, true);

    assert.lengthOf(interruptCalls, 3);
    assert.strictEqual(interruptCalls[0]?.runId, queuedTaskRunId);
    assert.isUndefined(interruptCalls[0]?.stop);
    assert.strictEqual(interruptCalls[1]?.runId, queuedTaskRunId);
    assert.isUndefined(interruptCalls[1]?.stop);
    assert.strictEqual(interruptCalls[1]?.clientRequestId, interruptCalls[0]?.clientRequestId);
    assert.strictEqual(interruptCalls[2]?.stop, true);
  }),
);
