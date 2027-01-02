import {
  AuthRelayReadScope,
  AuthRelayWriteScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { mSource } from "gt-i18n";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, vi } from "vite-plus/test";
import { createAccessSettingsAtom, createAccessSettingWriter } from "./accessSettings.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  EnvironmentSupervisor,
} from "./connection/index.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { createPhoneAlertPublishingAtom } from "./phoneAlertHold.ts";
import { type RpcSession } from "./rpc/index.ts";
import { EnvironmentRegistry } from "./connection/index.ts";
import { ManagedRelay, setManagedRelaySession } from "./relay/index.ts";
import { layerRemoteHttpClient } from "./rpc/index.ts";
import { createRuntimeCommand } from "./state/runtime.ts";

import {
  cloudLinkResponseSession,
  createCloudLinkStateAtom,
  readCloudLinkState,
  unlinkEnvironmentFromCloud,
} from "./cloudLink.ts";

const TARGET = {
  environmentId: "environment-1",
  label: "Desktop",
  httpBaseUrl: "http://127.0.0.1:3000",
  wsBaseUrl: "ws://127.0.0.1:3000",
};

const SAVED_SERVICE_TARGET = {
  environmentId: "saved-service",
  label: "Service",
  httpBaseUrl: "http://127.0.0.1:3773",
  wsBaseUrl: "ws://127.0.0.1:3773",
};

const createProof = vi.fn(() => Effect.succeed("dpop-proof"));
const layerDpopSigner = Layer.succeed(
  ManagedRelay.ManagedRelayDpopSigner,
  ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("thumbprint"),
    createProof,
  }),
);

function layerRelay() {
  const layerHttp = layerRemoteHttpClient(globalThis.fetch);
  return Layer.mergeAll(
    layerHttp,
    ManagedRelay.layer({
      relayUrl: "https://relay.example.test",
      clientId: RelayWebClientId,
    }).pipe(Layer.provideMerge(layerDpopSigner), Layer.provide(layerHttp)),
  );
}

function layerRegistry() {
  return Layer.effect(
    EnvironmentRegistry.EnvironmentRegistry,
    Effect.gen(function* () {
      const client = {} as unknown as RpcSession["client"];
      const session: RpcSession = {
        client,
        initialConfig: Effect.never,
        subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
        ready: Effect.void,
        probe: Effect.void,
        socketOpened: Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      };
      const makeSupervisor = Effect.fn(function* (prepared: Option.Option<PreparedConnection>) {
        return EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({
            environmentId: EnvironmentId.make(TARGET.environmentId),
            label: TARGET.label,
            httpBaseUrl: TARGET.httpBaseUrl,
            wsBaseUrl: TARGET.wsBaseUrl,
          }),
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make(prepared),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      });
      const supervisors = new Map([
        [
          TARGET.environmentId,
          yield* makeSupervisor(
            Option.some({
              environmentId: EnvironmentId.make(TARGET.environmentId),
              label: TARGET.label,
              httpBaseUrl: TARGET.httpBaseUrl,
              socketUrl: `${TARGET.wsBaseUrl}/ws`,
              httpAuthorization: { _tag: "Bearer", token: "desktop-bearer-token" },
              target: new PrimaryConnectionTarget({
                environmentId: EnvironmentId.make(TARGET.environmentId),
                label: TARGET.label,
                httpBaseUrl: TARGET.httpBaseUrl,
                wsBaseUrl: TARGET.wsBaseUrl,
              }),
            }),
          ),
        ],
        [
          SAVED_SERVICE_TARGET.environmentId,
          yield* makeSupervisor(
            Option.some({
              environmentId: EnvironmentId.make(SAVED_SERVICE_TARGET.environmentId),
              label: SAVED_SERVICE_TARGET.label,
              httpBaseUrl: SAVED_SERVICE_TARGET.httpBaseUrl,
              socketUrl: `${SAVED_SERVICE_TARGET.wsBaseUrl}/ws`,
              httpAuthorization: { _tag: "Bearer", token: "saved-service-token" },
              target: new BearerConnectionTarget({
                environmentId: EnvironmentId.make(SAVED_SERVICE_TARGET.environmentId),
                label: SAVED_SERVICE_TARGET.label,
                connectionId: "saved-service-connection",
              }),
            }),
          ),
        ],
      ]);
      const supervisorFor = (environmentId: EnvironmentId) => supervisors.get(environmentId)!;
      const registry = {
        run: <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorFor(environmentId),
          ),
        runStream: <A, E, R>(environmentId: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorFor(environmentId),
          ),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      return EnvironmentRegistry.EnvironmentRegistry.of(registry);
    }),
  );
}

function layerServices() {
  return Layer.mergeAll(layerRelay(), layerRegistry());
}

function withServices<A, E>(
  effect: Effect.Effect<
    A,
    E,
    | HttpClient.HttpClient
    | ManagedRelay.ManagedRelayClient
    | EnvironmentRegistry.EnvironmentRegistry
  >,
) {
  return effect.pipe(Effect.provide(layerServices()));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("readCloudLinkState", () => {
  it.effect("reads link state from the chosen environment with its own credentials", () =>
    Effect.gen(function* () {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({
          linked: true,
          cloudUserId: "user-1",
          relayUrl: "https://relay.example.test",
          relayIssuer: "https://relay.example.test",
          managedTunnelActive: true,
          publishAgentActivity: false,
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      for (const [target, token] of [
        [TARGET, "desktop-bearer-token"],
        [SAVED_SERVICE_TARGET, "saved-service-token"],
      ] as const) {
        fetchMock.mockClear();
        yield* withServices(
          readCloudLinkState({
            target: { environmentId: EnvironmentId.make(target.environmentId) },
          }),
        );

        const [input, init] = fetchMock.mock.calls[0]!;
        const request = new Request(input, init);
        expect(new URL(request.url).origin).toBe(target.httpBaseUrl);
        expect(request.credentials).not.toBe("include");
        expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
      }
    }),
  );
});

describe("unlinkEnvironmentFromCloud", () => {
  const unlink = (input: { readonly throughTunnel?: boolean }) =>
    withServices(
      unlinkEnvironmentFromCloud(
        { relayUrl: "https://relay.example.test", m: mSource, prepareTunnel: () => Effect.void },
        {
          target: { environmentId: EnvironmentId.make(TARGET.environmentId) },
          clerkToken: "clerk-token",
          ...input,
        },
      ),
    );

  it.effect("removes the link from T3 Connect when the tunnel closes before it can answer", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const { origin } = new URL(new Request(input, init).url);
        requested.push(origin);
        return origin === TARGET.httpBaseUrl
          ? new Response("The tunnel is gone", { status: 530 })
          : Response.json({ ok: true });
      });

      yield* unlink({ throughTunnel: true });
      expect(requested).toEqual([TARGET.httpBaseUrl, "https://relay.example.test"]);

      requested.length = 0;
      yield* Effect.flip(unlink({}));
      expect(requested).toEqual([TARGET.httpBaseUrl]);
    }),
  );
});

describe("createCloudLinkStateAtom", () => {
  const makeSession = (): RpcSession => {
    const client = {} as unknown as RpcSession["client"];
    return {
      client,
      initialConfig: Effect.never,
      subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
      ready: Effect.void,
      probe: Effect.void,
      socketOpened: Effect.void,
      inboundFrames: Effect.succeed(0),
      awaitingReply: Effect.succeed(false),
      closed: Effect.never,
    };
  };

  it.effect("re-reads link state on reconnect both while mounted and after remounting", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make(TARGET.environmentId);
      const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
        Option.some(makeSession()),
      );
      const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some({
          environmentId,
          label: TARGET.label,
          httpBaseUrl: TARGET.httpBaseUrl,
          socketUrl: `${TARGET.wsBaseUrl}/ws`,
          httpAuthorization: { _tag: "Bearer", token: "desktop-bearer-token" },
          target: new PrimaryConnectionTarget({
            environmentId,
            label: TARGET.label,
            httpBaseUrl: TARGET.httpBaseUrl,
            wsBaseUrl: TARGET.wsBaseUrl,
          }),
        }),
      );
      const stateRef = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: new PrimaryConnectionTarget({
          environmentId,
          label: TARGET.label,
          httpBaseUrl: TARGET.httpBaseUrl,
          wsBaseUrl: TARGET.wsBaseUrl,
        }),
        state: stateRef,
        session: sessionRef,
        prepared: preparedRef,
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run: <A, E, R>(_id: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        runStream: <A, E, R>(_id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: <A, E, R>(_id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      let publish = true;
      const fetchMock = vi.fn(async () =>
        Response.json({
          linked: true,
          cloudUserId: "user-1",
          relayUrl: "https://relay.example.test",
          relayIssuer: "https://relay.example.test",
          managedTunnelActive: true,
          publishAgentActivity: publish,
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const services = Layer.mergeAll(
        layerRelay(),
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      );
      const linkStateAtom = createCloudLinkStateAtom(Atom.runtime(services))(environmentId);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

      // Mounted: reads on first session.
      const firstSession = makeSession();
      yield* SubscriptionRef.set(sessionRef, Option.some(firstSession));
      const stopMounted = registry.subscribe(linkStateAtom, () => {});
      const first = yield* AtomRegistry.getResult(registry, linkStateAtom);
      expect(first.publishAgentActivity).toBe(true);
      expect(cloudLinkResponseSession(first)).toBe(firstSession);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Disconnect fails promptly instead of parking in waiting:true; reconnect re-reads.
      publish = false;
      yield* SubscriptionRef.set(sessionRef, Option.none());
      const offlineExit = yield* Effect.exit(
        AtomRegistry.getResult(registry, linkStateAtom, { suspendOnWaiting: true }),
      );
      expect(offlineExit._tag).toBe("Failure");
      expect(registry.get(linkStateAtom).waiting).toBe(false);
      const secondSession = makeSession();
      yield* SubscriptionRef.set(sessionRef, Option.some(secondSession));
      const second = yield* AtomRegistry.getResult(registry, linkStateAtom, {
        suspendOnWaiting: true,
      });
      expect(second.publishAgentActivity).toBe(false);
      expect(cloudLinkResponseSession(second)).toBe(secondSession);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      stopMounted();

      // Reconnect while unmounted (within idle TTL): remounting marks waiting and re-reads.
      publish = true;
      yield* SubscriptionRef.set(sessionRef, Option.none());
      const thirdSession = makeSession();
      yield* SubscriptionRef.set(sessionRef, Option.some(thirdSession));
      const remounted = registry.get(linkStateAtom);
      expect(remounted.waiting).toBe(true);
      const stopRemounted = registry.subscribe(linkStateAtom, () => {});
      const third = yield* AtomRegistry.getResult(registry, linkStateAtom, {
        suspendOnWaiting: true,
      });
      expect(third.publishAgentActivity).toBe(true);
      expect(cloudLinkResponseSession(third)).toBe(thirdSession);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(AsyncResult.isSuccess(registry.get(linkStateAtom))).toBe(true);
      stopRemounted();
    }),
  );

  it.effect("settles withFreshLink without queueing a stale write when the session drops", () =>
    Effect.gen(function* () {
      const idA = EnvironmentId.make("env-a");
      const idB = EnvironmentId.make("env-b");
      const makeEnvSupervisor = Effect.fn(function* (
        environmentId: EnvironmentId,
        label: string,
        httpBaseUrl: string,
        wsBaseUrl: string,
      ) {
        const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
          Option.some(makeSession()),
        );
        const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some({
            environmentId,
            label,
            httpBaseUrl,
            socketUrl: `${wsBaseUrl}/ws`,
            httpAuthorization: { _tag: "Bearer", token: `${environmentId}-token` },
            target: new PrimaryConnectionTarget({
              environmentId,
              label,
              httpBaseUrl,
              wsBaseUrl,
            }),
          }),
        );
        const stateRef = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({ environmentId, label, httpBaseUrl, wsBaseUrl }),
          state: stateRef,
          session: sessionRef,
          prepared: preparedRef,
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        return { supervisor, sessionRef, preparedRef };
      });
      const envA = yield* makeEnvSupervisor(
        idA,
        "A",
        "http://127.0.0.1:3001",
        "ws://127.0.0.1:3001",
      );
      const envB = yield* makeEnvSupervisor(
        idB,
        "B",
        "http://127.0.0.1:3002",
        "ws://127.0.0.1:3002",
      );
      const supervisors = new Map([
        [idA, envA.supervisor],
        [idB, envB.supervisor],
      ]);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run: <A, E, R>(id: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(id)!,
          ),
        runStream: <A, E, R>(id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(id)!,
          ),
        followStream: <A, E, R>(id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(id)!,
          ),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      let bReadStarted!: () => void;
      const bReadPending = new Promise<void>((resolve) => {
        bReadStarted = resolve;
      });
      let bLinkReads = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const isB = new URL(request.url).port === "3002";
        if (isB) {
          bLinkReads += 1;
          if (bLinkReads === 2) {
            bReadStarted();
            // Hang until aborted when B disconnects.
            return await new Promise<Response>((_resolve, reject) => {
              request.signal.addEventListener("abort", () => {
                reject(request.signal.reason ?? new DOMException("Aborted", "AbortError"));
              });
            });
          }
        }
        return Response.json({
          linked: true,
          cloudUserId: "user-1",
          relayUrl: "https://relay.example.test",
          relayIssuer: "https://relay.example.test",
          managedTunnelActive: true,
          publishAgentActivity: false,
          holdWebhooksWhileOffline: false,
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const services = Layer.mergeAll(
        layerRelay(),
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      );
      const linkStateAtom = createCloudLinkStateAtom(Atom.runtime(services));
      const accessEnv = (environmentId: EnvironmentId, label: string, online = true) => ({
        environmentId,
        label,
        machine: "server" as const,
        online,
        read: "ready" as const,
        failure: null,
        retrying: false,
        canWrite: true,
        canCreateLink: true,
        lists: null,
        approvalRequired: true,
        scopes: [AuthRelayReadScope, AuthRelayWriteScope],
      });
      const accessEnvironmentsAtom = Atom.make([accessEnv(idA, "A"), accessEnv(idB, "B")]);
      const presentationsAtom = Atom.make(
        new Map<EnvironmentId, EnvironmentPresentation>([
          [idA, { serverConfig: null } as EnvironmentPresentation],
          [idB, { serverConfig: null } as EnvironmentPresentation],
        ]),
      );
      const settingsAtom = createAccessSettingsAtom({
        accessEnvironmentsAtom,
        presentationsAtom,
        preparedConnectionValueAtom: () => Atom.make(Option.none()),
        linkStateAtom,
        relayDiscoveryAtom: Atom.make({ environments: new Map() }),
        cloudConfigured: () => true,
      });

      const writes: EnvironmentId[] = [];
      const noopCommand = <W, A>(label: string, execute: (input: W) => A) =>
        createRuntimeCommand(Atom.runtime(Layer.empty), {
          label,
          execute: (input: W) => Effect.sync(() => execute(input)),
        });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      setManagedRelaySession(registry, {
        accountId: "user-1",
        readClerkToken: async () => "clerk-token",
      });
      const { save } = createAccessSettingWriter({
        registry,
        settingsAtom,
        linkStateAtom,
        commands: {
          link: noopCommand("link", () => undefined),
          unlink: noopCommand("unlink", () => undefined),
          updatePreferences: noopCommand(
            "preferences",
            ({ target }: { target: { environmentId: EnvironmentId } }) => {
              writes.push(target.environmentId);
              return {} as EnvironmentCloudLinkStateResult;
            },
          ),
        },
        saveSettings: async () => AsyncResult.success(undefined),
        refreshRelayEnvironments: createRuntimeCommand(Atom.runtime(Layer.empty), {
          label: "refresh",
          execute: () => Effect.void,
        }),
        onTunnelsChanged: () => {},
      });

      const stopA = registry.subscribe(linkStateAtom(idA), () => {});
      const stopB = registry.subscribe(linkStateAtom(idB), () => {});
      yield* AtomRegistry.getResult(registry, linkStateAtom(idA));
      yield* AtomRegistry.getResult(registry, linkStateAtom(idB));

      const savePromise = save(
        "activity",
        [accessEnv(idA, "A"), accessEnv(idB, "B")],
        true,
        mSource,
      );
      yield* Effect.promise(() => bReadPending);

      // B drops offline while its pre-write link read is still running.
      registry.set(accessEnvironmentsAtom, [accessEnv(idA, "A"), accessEnv(idB, "B", false)]);
      yield* SubscriptionRef.set(envB.sessionRef, Option.none());
      yield* SubscriptionRef.set(envB.preparedRef, Option.none());

      const outcome = yield* Effect.promise(() => savePromise);
      expect(outcome.saved.map((env) => env.environmentId)).toEqual([idA]);
      expect(outcome.failed.map(({ environment }) => environment.environmentId)).toEqual([idB]);
      expect(writes).toEqual([idA]);
      expect(
        registry
          .get(settingsAtom)
          .find((entry) => entry.environment.environmentId === idA)
          ?.pending?.get("activity")?.saving,
      ).toBe(false);

      // Reconnecting B later must not replay the old toggle, and its pending entry is cleared.
      registry.set(accessEnvironmentsAtom, [accessEnv(idA, "A"), accessEnv(idB, "B", true)]);
      yield* SubscriptionRef.set(
        envB.preparedRef,
        Option.some({
          environmentId: idB,
          label: "B",
          httpBaseUrl: "http://127.0.0.1:3002",
          socketUrl: "ws://127.0.0.1:3002/ws",
          httpAuthorization: { _tag: "Bearer", token: "env-b-token" },
          target: new PrimaryConnectionTarget({
            environmentId: idB,
            label: "B",
            httpBaseUrl: "http://127.0.0.1:3002",
            wsBaseUrl: "ws://127.0.0.1:3002",
          }),
        }),
      );
      yield* SubscriptionRef.set(envB.sessionRef, Option.some(makeSession()));
      yield* AtomRegistry.getResult(registry, linkStateAtom(idB), { suspendOnWaiting: true });
      expect(writes).toEqual([idA]);
      expect(
        registry.get(settingsAtom).find((entry) => entry.environment.environmentId === idB)
          ?.pending,
      ).toBeUndefined();
      // A subsequent write for B runs cleanly without being blocked by the earlier dropped read.
      const retryOutcome = yield* Effect.promise(() =>
        save("activity", [accessEnv(idB, "B")], true, mSource),
      );
      expect(retryOutcome.saved.map((env) => env.environmentId)).toEqual([idB]);
      expect(writes).toEqual([idA, idB]);
      stopA();
      stopB();
    }),
  );

  it.effect("tags link responses with the session that started each read across takeover", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make(TARGET.environmentId);
      const firstSession = makeSession();
      const secondSession = makeSession();
      const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
        Option.some(firstSession),
      );
      const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some({
          environmentId,
          label: TARGET.label,
          httpBaseUrl: TARGET.httpBaseUrl,
          socketUrl: `${TARGET.wsBaseUrl}/ws`,
          httpAuthorization: { _tag: "Bearer", token: "desktop-bearer-token" },
          target: new PrimaryConnectionTarget({
            environmentId,
            label: TARGET.label,
            httpBaseUrl: TARGET.httpBaseUrl,
            wsBaseUrl: TARGET.wsBaseUrl,
          }),
        }),
      );
      const stateRef = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: new PrimaryConnectionTarget({
          environmentId,
          label: TARGET.label,
          httpBaseUrl: TARGET.httpBaseUrl,
          wsBaseUrl: TARGET.wsBaseUrl,
        }),
        state: stateRef,
        session: sessionRef,
        prepared: preparedRef,
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run: <A, E, R>(_id: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        runStream: <A, E, R>(_id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: <A, E, R>(_id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      let resolveSecond!: (response: Response) => void;
      let calls = 0;
      vi.stubGlobal("fetch", async () => {
        calls += 1;
        if (calls === 1) {
          return Response.json({
            linked: true,
            cloudUserId: "user-1",
            relayUrl: "https://relay.example.test",
            relayIssuer: "https://relay.example.test",
            managedTunnelActive: true,
            publishAgentActivity: true,
          });
        }
        return await new Promise<Response>((resolve) => {
          resolveSecond = resolve;
        });
      });

      const services = Layer.mergeAll(
        layerRelay(),
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      );
      const linkStateAtom = createCloudLinkStateAtom(Atom.runtime(services));
      const transportSessionAtom = Atom.make<
        AsyncResult.AsyncResult<Option.Option<object>, unknown>
      >(AsyncResult.success(Option.some(firstSession)));
      const publishingAtom = createPhoneAlertPublishingAtom({
        presentationsAtom: Atom.make(
          new Map([
            [
              environmentId,
              {
                connection: { phase: "connected" as const },
                serverConfig: {
                  environment: {
                    capabilities: { agentActivityPublishing: false, phoneAlertHold: true },
                  },
                } as unknown as NonNullable<EnvironmentPresentation["serverConfig"]>,
              },
            ],
          ]),
        ),
        sessionStateAtom: () =>
          Atom.make(
            AsyncResult.success({
              authenticated: true,
              auth: { policy: "remote-reachable", bootstrapMethods: [], sessionMethods: [] },
              permissions: [AuthRelayReadScope, AuthRelayWriteScope],
            } as unknown as AuthSessionState),
          ),
        linkStateAtom,
        linkResponseSession: cloudLinkResponseSession,
        transportSessionAtom: () => transportSessionAtom,
        cloudConfigured: () => true,
      });

      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const stopLink = registry.subscribe(linkStateAtom(environmentId), () => {});
      const stopPublishing = registry.subscribe(publishingAtom, () => {});
      const first = yield* AtomRegistry.getResult(registry, linkStateAtom(environmentId));
      expect(cloudLinkResponseSession(first)).toBe(firstSession);
      expect(registry.get(publishingAtom).get(environmentId)).toBe(true);

      // Seamless route takeover: transportSessionAtom flips to secondSession before linkStateAtom marks waiting.
      registry.set(transportSessionAtom, AsyncResult.success(Option.some(secondSession)));
      expect(registry.get(publishingAtom).has(environmentId)).toBe(false);

      yield* SubscriptionRef.set(sessionRef, Option.some(secondSession));
      expect(registry.get(publishingAtom).has(environmentId)).toBe(false);

      resolveSecond(
        Response.json({
          linked: true,
          cloudUserId: "user-1",
          relayUrl: "https://relay.example.test",
          relayIssuer: "https://relay.example.test",
          managedTunnelActive: true,
          publishAgentActivity: false,
        }),
      );
      const second = yield* AtomRegistry.getResult(registry, linkStateAtom(environmentId), {
        suspendOnWaiting: true,
      });
      expect(cloudLinkResponseSession(second)).toBe(secondSession);
      expect(registry.get(publishingAtom).get(environmentId)).toBe(false);
      stopPublishing();
      stopLink();
    }),
  );
});
