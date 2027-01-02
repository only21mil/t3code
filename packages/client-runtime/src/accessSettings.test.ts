import {
  type AuthEnvironmentScope,
  AuthRelayConfigureScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "@effect/vitest";

import {
  accessSettingTarget,
  type AccessSettingsEnvironment,
  createAccessSettingsAtom,
  createAccessSettingWriter,
  tunnelOffQuestion,
  tunnelUse,
} from "./accessSettings.ts";
import { BearerConnectionProfile, type ConnectionRoute } from "./connection/catalog.ts";
import type {
  EnvironmentConnectionPhase,
  EnvironmentPresentation,
  EnvironmentServerConfig,
} from "./connection/presentation.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./connection/model.ts";
import {
  createPhoneAlertHoldPublishingAtom,
  createPhoneAlertHoldSnapshotKeyAtom,
  phoneAlertHoldPublishingIds,
  phoneAlertHoldSnapshotKey,
  phoneAlertHoldTargets,
  readPhoneAlertHoldPublishing,
  refreshPhoneAlertHoldPublishing,
  type PhoneAlertHoldLinkState,
} from "./phoneAlertHold.ts";
import { setManagedRelaySession } from "./relay/index.ts";
import { scopedSwitch, type SwitchTarget } from "./scopedSwitch.ts";
import { createRuntimeCommand } from "./state/runtime.ts";

const PHONE: ReadonlyArray<AuthEnvironmentScope> = [AuthRelayReadScope, AuthRelayWriteScope];
const environment = (label: string, scopes = PHONE): AccessSettingsEnvironment["environment"] => ({
  environmentId: EnvironmentId.make(label),
  label,
  machine: "server",
  online: true,
  read: "ready",
  failure: null,
  retrying: false,
  canWrite: true,
  canCreateLink: true,
  lists: null,
  approvalRequired: true,
  scopes,
});

describe("scopedSwitch", () => {
  const target = (
    label: string,
    on: boolean,
    blocked: SwitchTarget<never>["blocked"] = { on: null, off: null },
  ) => ({ environment: environment(label), on, blocked });
  const names = (list: ReadonlyArray<{ readonly label: string }>) => list.map(({ label }) => label);

  it("is off while environments differ, and then turns on only the others", () => {
    const state = scopedSwitch(
      [target("mac", true), target("mini", true), target("hetzner-1", false)],
      mSource,
    );
    expect(state).toMatchObject({ value: false, note: "Mixed · off on hetzner-1" });
    expect(names(state.writes(true))).toEqual(["hetzner-1"]);
  });

  it("neither writes to nor counts an environment that can't be changed", () => {
    const hostOnly = { on: "Only there", off: null };
    const state = scopedSwitch(
      [target("mac", true), target("hetzner-1", false, hostOnly)],
      mSource,
    );
    expect(state).toMatchObject({
      value: true,
      mixed: false,
      disabled: false,
      note: "Can't change hetzner-1",
      details: "hetzner-1: Only there",
    });
    expect(names(state.writes(false))).toEqual(["mac"]);
    expect(scopedSwitch([target("hetzner-1", false, hostOnly)], mSource)).toMatchObject({
      disabled: true,
      note: "Only there",
      details: null,
    });
  });

  it("gives the reason, not Mixed, when none of the differing environments can be changed", () => {
    const locked = { on: "Locked", off: "Locked" };
    expect(
      scopedSwitch([target("mac", true, locked), target("mini", false, locked)], mSource),
    ).toMatchObject({
      mixed: false,
      disabled: true,
      note: "Locked",
      details: "mac: On\nmini: Off",
    });
  });
});

class CommandError extends Schema.TaggedError<CommandError>()("CommandError", {}) {}

describe("createAccessSettingWriter", () => {
  it.effect("keeps what another switch or device changed when it saves a T3 Connect setting", () =>
    Effect.gen(function* () {
      const mini = environment("mini");
      const server: EnvironmentCloudLinkStateResult = {
        linked: true,
        cloudUserId: "account",
        relayUrl: null,
        relayIssuer: null,
        managedTunnelActive: true,
        publishAgentActivity: false,
        holdWebhooksWhileOffline: false,
      };
      let current = server;
      let preferencesFail = false;
      const linkState = Atom.make(Effect.promise(async () => current)).pipe(
        Atom.swr({ staleTime: 5_000, revalidateOnMount: true }),
        Atom.keepAlive,
      );
      const settingsAtom = createAccessSettingsAtom({
        accessEnvironmentsAtom: Atom.make([mini]),
        presentationsAtom: Atom.make(
          new Map([[mini.environmentId, { serverConfig: null } as EnvironmentPresentation]]),
        ),
        preparedConnectionValueAtom: () => Atom.make(Option.none()),
        linkStateAtom: () => linkState,
        relayDiscoveryAtom: Atom.make({ environments: new Map() }),
        cloudConfigured: () => true,
      });
      const command = <W, A>(label: string, execute: (input: W) => A) =>
        createRuntimeCommand(Atom.runtime(Layer.empty), {
          label,
          execute: (input: W) =>
            Effect.try({ try: () => execute(input), catch: () => new CommandError({}) }),
        });
      const registry = AtomRegistry.make();
      let undoneElsewhere = false;
      const readLink = Effect.suspend(() =>
        AtomRegistry.getResult(registry, linkState, { suspendOnWaiting: true }),
      );
      const undoElsewhere = Effect.gen(function* () {
        yield* readLink;
        current = { ...current, holdWebhooksWhileOffline: false };
        registry.refresh(linkState);
        yield* readLink;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      setManagedRelaySession(registry, {
        accountId: "account",
        readClerkToken: async () => "token",
      });
      const { save } = createAccessSettingWriter({
        registry,
        settingsAtom,
        linkStateAtom: () => linkState,
        commands: {
          link: command("link", () => undefined),
          unlink: command("unlink", () => current),
          updatePreferences: command("preferences", ({ target: _, ...changed }) => {
            if (preferencesFail) throw new Error("Refused");
            current = { ...current, ...changed };
            return current;
          }),
        },
        saveSettings: async () => AsyncResult.success(undefined),
        refreshRelayEnvironments: createRuntimeCommand(Atom.runtime(Layer.empty), {
          label: "refresh",
          execute: () => (undoneElsewhere ? undoElsewhere : Effect.void),
        }),
        onTunnelsChanged: () => {},
      });
      yield* AtomRegistry.getResult(registry, linkState);

      // Another device turns activity on, and this one still has the old answer.
      current = { ...current, publishAgentActivity: true };
      expect(registry.get(settingsAtom)[0]?.link?.publishAgentActivity).toBe(false);
      yield* Effect.promise(() => save("webhooks", [mini], true, mSource));
      expect(current).toMatchObject({ publishAgentActivity: true, holdWebhooksWhileOffline: true });

      yield* Effect.promise(() =>
        Promise.all([
          save("activity", [mini], false, mSource),
          save("webhooks", [mini], false, mSource),
        ]),
      );
      expect(current).toMatchObject({
        publishAgentActivity: false,
        holdWebhooksWhileOffline: false,
      });

      // The new value shows from the tap on, and nothing changes again until it is reported.
      const seen: Array<boolean | undefined> = [];
      const release = registry.subscribe(settingsAtom, ([entry]) =>
        seen.push(entry && accessSettingTarget("webhooks", entry)?.on),
      );
      yield* Effect.promise(() => save("webhooks", [mini], true, mSource));
      yield* AtomRegistry.getResult(registry, linkState, { suspendOnWaiting: true });
      expect(new Set(seen)).toEqual(new Set([true]));
      preferencesFail = true;
      yield* Effect.promise(() => save("webhooks", [mini], false, mSource));
      expect(seen.at(-1)).toBe(true);
      expect(seen).toContain(false);
      release();

      // Another device undoes a save before it has settled here: the newer value shows.
      preferencesFail = false;
      current = { ...current, holdWebhooksWhileOffline: false };
      registry.refresh(linkState);
      yield* readLink;
      undoneElsewhere = true;
      yield* Effect.promise(() => save("webhooks", [mini], true, mSource));
      const [entry] = registry.get(settingsAtom);
      expect(entry && accessSettingTarget("webhooks", entry)?.on).toBe(false);
    }),
  );
});

describe("the managed tunnel", () => {
  const id = EnvironmentId.make("mini");
  const relay: ConnectionRoute = {
    target: new RelayConnectionTarget({ environmentId: id, label: "mini" }),
    profile: Option.none(),
  };
  const address = (connectionId: string, learned: boolean): ConnectionRoute => ({
    target: new BearerConnectionTarget({ environmentId: id, label: "mini", connectionId }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId,
        environmentId: id,
        label: "mini",
        httpBaseUrl: "http://192.168.1.20:3773",
        wsBaseUrl: "ws://192.168.1.20:3773",
        ...(learned ? { learned: true, authorization: "t3-connect" as const } : {}),
      }),
    ),
  });
  const use = (active: ConnectionRoute, ...others: ReadonlyArray<ConnectionRoute>) =>
    tunnelUse({ ...active, enabled: true, alternateRoutes: others }, active);
  const settings = (
    connection: AccessSettingsEnvironment["connection"],
    publishAgentActivity: boolean,
    scopes = PHONE,
  ): AccessSettingsEnvironment => ({
    environment: environment("mini", scopes),
    config: null,
    link: {
      linked: true,
      cloudUserId: "account",
      relayUrl: null,
      relayIssuer: null,
      managedTunnelActive: true,
      publishAgentActivity,
    },
    linkPending: false,
    linkFailure: null,
    relayProviderKind: "cloudflare_tunnel",
    connection,
  });

  it("asks before a device cuts itself off, or can't undo it", () => {
    const paired = address("paired", false);
    const learned = address("learned", true);
    expect(use(paired, relay).needsTunnel).toBe(false);
    expect(use(learned, relay, paired).needsTunnel).toBe(false);
    expect(use(learned, relay).needsTunnel).toBe(true);
    expect(use(relay, paired)).toEqual({ throughTunnel: true, needsTunnel: true });

    const admin = [...PHONE, AuthRelayConfigureScope];
    expect(tunnelOffQuestion([settings(use(paired, relay), false, admin)], mSource)).toBeNull();
    expect(tunnelOffQuestion([settings(use(relay), false)], mSource)?.message).toBe(
      "This device loses its connection to mini. You can't turn it back on from here for mini.",
    );
  });

  it("isn't replaced by a new link through itself", () => {
    const admin = [...PHONE, AuthRelayConfigureScope];
    const off = (publish: boolean) =>
      accessSettingTarget("tunnel", settings(use(relay), publish, admin))?.blocked.off;
    expect(off(true)).toBe("Turn off Agent activity first");
    expect(off(false)).toBeNull();
  });
});

describe("phoneAlertHoldTargets", () => {
  const makeEnvironment = (
    id: string,
    capabilities: {
      readonly agentActivityPublishing?: boolean;
      readonly phoneAlertHold?: boolean;
    },
    phase: EnvironmentConnectionPhase = "connected",
  ) => {
    const environmentId = EnvironmentId.make(id);
    return {
      environmentId,
      label: id,
      connection: { phase },
      serverConfig: {
        environment: {
          environmentId,
          label: id,
          platform: { os: "linux", arch: "x64" },
          capabilities,
        },
        settings: DEFAULT_SERVER_SETTINGS,
      } as EnvironmentServerConfig,
    };
  };

  it("overrides stale connection snapshots in both directions for multiple environments", () => {
    const turnedOn = makeEnvironment("turned-on", {
      agentActivityPublishing: false,
      phoneAlertHold: true,
    });
    const turnedOff = makeEnvironment("turned-off", {
      agentActivityPublishing: true,
      phoneAlertHold: true,
    });
    const fallbackOn = makeEnvironment("fallback-on", {
      agentActivityPublishing: true,
      phoneAlertHold: true,
    });
    const fallbackOff = makeEnvironment("fallback-off", {
      agentActivityPublishing: false,
      phoneAlertHold: true,
    });
    const unsupported = makeEnvironment("unsupported", {
      agentActivityPublishing: false,
      phoneAlertHold: false,
    });
    const offline = makeEnvironment(
      "offline",
      { agentActivityPublishing: true, phoneAlertHold: true },
      "offline",
    );
    const environments = [turnedOn, turnedOff, fallbackOn, fallbackOff, unsupported, offline];

    const readable = new Set([
      turnedOn.environmentId,
      turnedOff.environmentId,
      fallbackOn.environmentId,
      unsupported.environmentId,
      offline.environmentId,
    ]);
    const eligibleIds = phoneAlertHoldPublishingIds(environments, (id) => readable.has(id));
    expect(eligibleIds).toEqual([
      turnedOn.environmentId,
      turnedOff.environmentId,
      fallbackOn.environmentId,
    ]);

    const linkResults = new Map<
      EnvironmentId,
      AsyncResult.AsyncResult<PhoneAlertHoldLinkState, unknown>
    >([
      [
        turnedOn.environmentId,
        AsyncResult.success({
          linked: true,
          linkRevoked: false,
          relayUrl: "https://relay.example",
          publishAgentActivity: true,
        }),
      ],
      [
        turnedOff.environmentId,
        AsyncResult.success({
          linked: true,
          linkRevoked: false,
          relayUrl: "https://relay.example",
          publishAgentActivity: false,
        }),
      ],
      [fallbackOn.environmentId, AsyncResult.initial()],
    ]);
    const livePublishing = readPhoneAlertHoldPublishing(eligibleIds, (id) => {
      return linkResults.get(id) ?? AsyncResult.fail(new Error("unavailable"));
    });

    const targets = phoneAlertHoldTargets(environments, () => true, mSource, livePublishing);
    expect(targets.map((target) => target.environment.environmentId)).toEqual([
      turnedOn.environmentId,
      fallbackOn.environmentId,
    ]);

    // Direct map call overrides stale snapshot true -> false and false -> true.
    expect(
      phoneAlertHoldTargets(
        [turnedOn, turnedOff],
        () => true,
        mSource,
        new Map([
          [turnedOn.environmentId, true],
          [turnedOff.environmentId, false],
        ]),
      ).map((target) => target.environment.environmentId),
    ).toEqual([turnedOn.environmentId]);
  });

  it("treats unlinked, revoked, or unconfigured links as not publishing", () => {
    const unlinked = makeEnvironment("unlinked", {
      agentActivityPublishing: false,
      phoneAlertHold: true,
    });
    const revoked = makeEnvironment("revoked", {
      agentActivityPublishing: true,
      phoneAlertHold: true,
    });
    const missingRelay = makeEnvironment("missing-relay", {
      agentActivityPublishing: true,
      phoneAlertHold: true,
    });
    const emptyRelay = makeEnvironment("empty-relay", {
      agentActivityPublishing: true,
      phoneAlertHold: true,
    });
    const active = makeEnvironment("active", {
      agentActivityPublishing: false,
      phoneAlertHold: true,
    });
    const environments = [unlinked, revoked, missingRelay, emptyRelay, active];
    const results = new Map<
      EnvironmentId,
      AsyncResult.AsyncResult<PhoneAlertHoldLinkState, unknown>
    >([
      [
        unlinked.environmentId,
        AsyncResult.success({
          linked: false,
          linkRevoked: false,
          relayUrl: null,
          publishAgentActivity: true,
        }),
      ],
      [
        revoked.environmentId,
        AsyncResult.success({
          linked: true,
          linkRevoked: true,
          relayUrl: "https://relay.example",
          publishAgentActivity: true,
        }),
      ],
      [
        missingRelay.environmentId,
        AsyncResult.success({
          linked: true,
          linkRevoked: false,
          relayUrl: null,
          publishAgentActivity: true,
        }),
      ],
      [
        emptyRelay.environmentId,
        AsyncResult.success({
          linked: true,
          linkRevoked: false,
          relayUrl: "",
          publishAgentActivity: true,
        }),
      ],
      [
        active.environmentId,
        AsyncResult.success({
          linked: true,
          linkRevoked: false,
          relayUrl: "https://relay.example",
          publishAgentActivity: true,
        }),
      ],
    ]);

    const livePublishing = readPhoneAlertHoldPublishing(
      environments.map((entry) => entry.environmentId),
      (id) => results.get(id) ?? AsyncResult.initial(),
    );

    expect(
      phoneAlertHoldTargets(environments, () => true, mSource, livePublishing).map(
        (target) => target.environment.environmentId,
      ),
    ).toEqual([active.environmentId]);
  });

  it("omits failed link reads so callers fall back to the connection snapshot", () => {
    const env = makeEnvironment("mini", {
      agentActivityPublishing: true,
      phoneAlertHold: true,
    });
    const livePublishing = readPhoneAlertHoldPublishing([env.environmentId], () =>
      AsyncResult.fail(new Error("network")),
    );
    expect(livePublishing.size).toBe(0);
    expect(
      phoneAlertHoldTargets([env], () => true, mSource, livePublishing).map(
        (target) => target.environment.environmentId,
      ),
    ).toEqual([env.environmentId]);
  });

  it.effect("refreshes cached link state atoms past idle cache on focus or snapshot change", () =>
    Effect.gen(function* () {
      const env = makeEnvironment("mini", {
        agentActivityPublishing: false,
        phoneAlertHold: true,
      });
      const updatedEnv = makeEnvironment("mini", {
        agentActivityPublishing: true,
        phoneAlertHold: true,
      });
      let reads = 0;
      let publishing = false;
      const linkStateAtom = Atom.family((_id: EnvironmentId) =>
        Atom.make(
          Effect.promise(async (): Promise<PhoneAlertHoldLinkState> => {
            reads += 1;
            return {
              linked: true,
              linkRevoked: false,
              relayUrl: "https://relay.example",
              publishAgentActivity: publishing,
            };
          }),
        ).pipe(Atom.swr({ staleTime: 5_000, revalidateOnMount: true }), Atom.setIdleTTL(300_000)),
      );

      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

      const initialKey = phoneAlertHoldSnapshotKey(
        [env],
        () => true,
        () => 1,
      );
      const updatedKey = phoneAlertHoldSnapshotKey(
        [updatedEnv],
        () => true,
        () => 2,
      );
      expect(updatedKey).not.toBe(initialKey);

      // An unstarted Initial atom is skipped so subscription does not double-fetch.
      expect(refreshPhoneAlertHoldPublishing(registry, linkStateAtom, initialKey)).toBe(0);
      expect(reads).toBe(1);

      yield* AtomRegistry.getResult(registry, linkStateAtom(env.environmentId), {
        suspendOnWaiting: true,
      });
      expect(
        phoneAlertHoldTargets(
          [env],
          () => true,
          mSource,
          readPhoneAlertHoldPublishing(
            [env.environmentId],
            (id) => registry.get(linkStateAtom(id)),
            { registry, key: initialKey },
          ),
        ),
      ).toEqual([]);

      // Flipping the server value leaves the cached atom stale until refreshed.
      publishing = true;
      expect(
        phoneAlertHoldTargets(
          [updatedEnv],
          () => true,
          mSource,
          readPhoneAlertHoldPublishing(
            [updatedEnv.environmentId],
            (id) => registry.get(linkStateAtom(id)),
            { registry, key: updatedKey },
          ),
        ).map((target) => target.environment.environmentId),
      ).toEqual([env.environmentId]);

      expect(refreshPhoneAlertHoldPublishing(registry, linkStateAtom, updatedKey)).toBe(1);
      yield* AtomRegistry.getResult(registry, linkStateAtom(env.environmentId), {
        suspendOnWaiting: true,
      });
      expect(
        phoneAlertHoldTargets(
          [updatedEnv],
          () => true,
          mSource,
          readPhoneAlertHoldPublishing(
            [updatedEnv.environmentId],
            (id) => registry.get(linkStateAtom(id)),
            { registry, key: updatedKey },
          ),
        ).map((target) => target.environment.environmentId),
      ).toEqual([env.environmentId]);
    }),
  );

  it.effect(
    "masks stale waiting results and restarts in-flight reads when an environment reconnects",
    () =>
      Effect.gen(function* () {
        const publishingEnv = makeEnvironment("mini", {
          agentActivityPublishing: true,
          phoneAlertHold: true,
        });
        const nonPublishingEnv = makeEnvironment("mini", {
          agentActivityPublishing: false,
          phoneAlertHold: true,
        });
        const connectionState = Atom.make(AsyncResult.success({ generation: 1 }));
        const pendingReads: Array<{
          readonly read: number;
          readonly resolve: (value: boolean) => void;
        }> = [];
        const linkStateAtom = Atom.family((_id: EnvironmentId) =>
          Atom.make(
            Effect.callback<PhoneAlertHoldLinkState>((resume) => {
              const read = pendingReads.length + 1;
              pendingReads.push({
                read,
                resolve: (publishAgentActivity) =>
                  resume(
                    Effect.succeed({
                      linked: true,
                      linkRevoked: false,
                      relayUrl: "https://relay.example",
                      publishAgentActivity,
                    }),
                  ),
              });
            }),
          ).pipe(Atom.swr({ staleTime: 5_000, revalidateOnMount: true }), Atom.setIdleTTL(300_000)),
        );

        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const baseTrueKey = phoneAlertHoldSnapshotKey([publishingEnv], () => true);
        const trueKeyAtom = createPhoneAlertHoldSnapshotKeyAtom(baseTrueKey, () => connectionState);
        const gen1Key = registry.get(trueKeyAtom);
        const gen1PublishingAtom = createPhoneAlertHoldPublishingAtom(
          gen1Key,
          linkStateAtom,
          registry,
        );
        const unmountGen1 = registry.mount(gen1PublishingAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmountGen1));

        // Initial read starts once; completing it caches `true`.
        expect(refreshPhoneAlertHoldPublishing(registry, linkStateAtom, gen1Key)).toBe(0);
        expect(pendingReads).toHaveLength(1);
        pendingReads[0]?.resolve(true);
        yield* AtomRegistry.getResult(registry, linkStateAtom(publishingEnv.environmentId), {
          suspendOnWaiting: true,
        });
        expect(registry.get(gen1PublishingAtom).get(publishingEnv.environmentId)).toBe(true);

        // A slow pre-reconnect refresh retains the cached `true` with `waiting=true`, which must be masked.
        expect(refreshPhoneAlertHoldPublishing(registry, linkStateAtom, gen1Key)).toBe(1);
        expect(pendingReads).toHaveLength(2);
        const baseFalseKey = phoneAlertHoldSnapshotKey([nonPublishingEnv], () => true);
        const falseKeyAtom = createPhoneAlertHoldSnapshotKeyAtom(
          baseFalseKey,
          () => connectionState,
        );
        registry.set(connectionState, AsyncResult.success({ generation: 2 }));
        const gen2FalseKey = registry.get(falseKeyAtom);
        expect(gen2FalseKey).not.toBe(gen1Key);

        // Even before refresh runs on reconnect, the cached pre-reconnect `true` is masked.
        const gen2FalsePublishingAtom = createPhoneAlertHoldPublishingAtom(
          gen2FalseKey,
          linkStateAtom,
          registry,
        );
        expect(
          phoneAlertHoldTargets(
            [nonPublishingEnv],
            () => true,
            mSource,
            registry.get(gen2FalsePublishingAtom),
          ),
        ).toEqual([]);

        // Even with read #2 still pending, reconnect interrupts it and starts read #3.
        expect(refreshPhoneAlertHoldPublishing(registry, linkStateAtom, gen2FalseKey)).toBe(1);
        expect(pendingReads).toHaveLength(3);

        // While read #3 is in flight, the cached `true` stays hidden under the `false` snapshot.
        expect(
          phoneAlertHoldTargets(
            [nonPublishingEnv],
            () => true,
            mSource,
            registry.get(gen2FalsePublishingAtom),
          ),
        ).toEqual([]);

        // A late response from pre-reconnect read #2 must not win; read #3 decides.
        pendingReads[1]?.resolve(true);
        yield* Effect.yieldNow;
        expect(registry.get(gen2FalsePublishingAtom).size).toBe(0);
        pendingReads[2]?.resolve(false);
        yield* AtomRegistry.getResult(registry, linkStateAtom(nonPublishingEnv.environmentId), {
          suspendOnWaiting: true,
        });
        expect(registry.get(gen2FalsePublishingAtom).get(nonPublishingEnv.environmentId)).toBe(
          false,
        );

        // Reconnecting again with the same `true` snapshot bumps the generation key so cooldowns reset.
        registry.set(connectionState, AsyncResult.success({ generation: 3 }));
        const gen3TrueKey = registry.get(trueKeyAtom);
        expect(gen3TrueKey).not.toBe(gen1Key);
        expect(refreshPhoneAlertHoldPublishing(registry, linkStateAtom, gen3TrueKey)).toBe(1);
        expect(pendingReads).toHaveLength(4);
        pendingReads[3]?.resolve(true);
        yield* AtomRegistry.getResult(registry, linkStateAtom(publishingEnv.environmentId), {
          suspendOnWaiting: true,
        });
        const gen3TruePublishingAtom = createPhoneAlertHoldPublishingAtom(
          gen3TrueKey,
          linkStateAtom,
          registry,
        );
        expect(registry.get(gen3TruePublishingAtom).get(publishingEnv.environmentId)).toBe(true);
      }),
  );

  it.effect("restarts a pre-existing pending Initial read when opened after a reconnect", () =>
    Effect.gen(function* () {
      const nonPublishingEnv = makeEnvironment("mini", {
        agentActivityPublishing: false,
        phoneAlertHold: true,
      });
      const connectionState = Atom.make(AsyncResult.success({ generation: 1 }));
      const pendingReads: Array<(value: boolean) => void> = [];
      const linkStateAtom = Atom.family((_id: EnvironmentId) =>
        Atom.make(
          Effect.callback<PhoneAlertHoldLinkState>((resume) => {
            pendingReads.push((publishAgentActivity) =>
              resume(
                Effect.succeed({
                  linked: true,
                  linkRevoked: false,
                  relayUrl: "https://relay.example",
                  publishAgentActivity,
                }),
              ),
            );
          }),
        ).pipe(Atom.swr({ staleTime: 5_000, revalidateOnMount: true }), Atom.setIdleTTL(300_000)),
      );

      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

      // Sharing & access starts the cached atom in generation 1 before Notifications mounts.
      const unmountAccess = registry.mount(linkStateAtom(nonPublishingEnv.environmentId));
      yield* Effect.addFinalizer(() => Effect.sync(unmountAccess));
      expect(pendingReads).toHaveLength(1);

      // Reconnect happens with a false descriptor before that first GET finishes.
      registry.set(connectionState, AsyncResult.success({ generation: 2 }));
      const baseFalseKey = phoneAlertHoldSnapshotKey([nonPublishingEnv], () => true);
      const falseKeyAtom = createPhoneAlertHoldSnapshotKeyAtom(baseFalseKey, () => connectionState);
      const gen2FalseKey = registry.get(falseKeyAtom);
      const gen2FalsePublishingAtom = createPhoneAlertHoldPublishingAtom(
        gen2FalseKey,
        linkStateAtom,
        registry,
      );
      const unmountNotifications = registry.mount(gen2FalsePublishingAtom);
      yield* Effect.addFinalizer(() => Effect.sync(unmountNotifications));

      expect(refreshPhoneAlertHoldPublishing(registry, linkStateAtom, gen2FalseKey)).toBe(1);
      expect(pendingReads).toHaveLength(2);

      // Late true response from the generation-1 read must not win.
      pendingReads[0]?.(true);
      yield* Effect.yieldNow;
      expect(registry.get(gen2FalsePublishingAtom).size).toBe(0);
      expect(
        phoneAlertHoldTargets(
          [nonPublishingEnv],
          () => true,
          mSource,
          registry.get(gen2FalsePublishingAtom),
        ),
      ).toEqual([]);

      pendingReads[1]?.(false);
      yield* AtomRegistry.getResult(registry, linkStateAtom(nonPublishingEnv.environmentId), {
        suspendOnWaiting: true,
      });
      expect(registry.get(gen2FalsePublishingAtom).get(nonPublishingEnv.environmentId)).toBe(false);
      expect(
        phoneAlertHoldTargets(
          [nonPublishingEnv],
          () => true,
          mSource,
          registry.get(gen2FalsePublishingAtom),
        ),
      ).toEqual([]);
    }),
  );

  it.effect(
    "preserves confirmed false during same-generation revalidation while masking after reconnect",
    () =>
      Effect.gen(function* () {
        const disabledEnv = makeEnvironment("disabled", {
          agentActivityPublishing: true,
          phoneAlertHold: true,
        });
        const publishingEnv = makeEnvironment("publishing", {
          agentActivityPublishing: true,
          phoneAlertHold: true,
        });
        const disabledState = Atom.make(AsyncResult.success({ generation: 1 }));
        const publishingState = Atom.make(AsyncResult.success({ generation: 1 }));
        const connectionStates = new Map<
          EnvironmentId,
          Atom.Atom<AsyncResult.AsyncResult<{ generation: number }>>
        >([
          [disabledEnv.environmentId, disabledState],
          [publishingEnv.environmentId, publishingState],
        ]);
        const pendingReads = new Map<EnvironmentId, Array<(value: boolean) => void>>([
          [disabledEnv.environmentId, []],
          [publishingEnv.environmentId, []],
        ]);
        const linkStateAtom = Atom.family((id: EnvironmentId) =>
          Atom.make(
            Effect.callback<PhoneAlertHoldLinkState>((resume) => {
              pendingReads.get(id)?.push((publishAgentActivity) =>
                resume(
                  Effect.succeed({
                    linked: true,
                    linkRevoked: false,
                    relayUrl: "https://relay.example",
                    publishAgentActivity,
                  }),
                ),
              );
            }),
          ).pipe(Atom.swr({ staleTime: 5_000, revalidateOnMount: true }), Atom.setIdleTTL(300_000)),
        );

        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const baseKey = phoneAlertHoldSnapshotKey([disabledEnv, publishingEnv], () => true);
        const keyAtom = createPhoneAlertHoldSnapshotKeyAtom(
          baseKey,
          (id) => connectionStates.get(id) ?? disabledState,
        );
        const gen1Key = registry.get(keyAtom);
        const gen1PublishingAtom = createPhoneAlertHoldPublishingAtom(
          gen1Key,
          linkStateAtom,
          registry,
        );
        const unmountGen1 = registry.mount(gen1PublishingAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmountGen1));

        expect(refreshPhoneAlertHoldPublishing(registry, linkStateAtom, gen1Key)).toBe(0);
        pendingReads.get(disabledEnv.environmentId)?.[0]?.(false);
        pendingReads.get(publishingEnv.environmentId)?.[0]?.(true);
        yield* AtomRegistry.getResult(registry, linkStateAtom(disabledEnv.environmentId), {
          suspendOnWaiting: true,
        });
        yield* AtomRegistry.getResult(registry, linkStateAtom(publishingEnv.environmentId), {
          suspendOnWaiting: true,
        });
        expect(registry.get(gen1PublishingAtom).get(disabledEnv.environmentId)).toBe(false);
        expect(registry.get(gen1PublishingAtom).get(publishingEnv.environmentId)).toBe(true);

        // Start a slow same-generation refresh on refocus: confirmed false must stay in force.
        expect(refreshPhoneAlertHoldPublishing(registry, linkStateAtom, gen1Key)).toBe(2);
        expect(registry.get(linkStateAtom(disabledEnv.environmentId)).waiting).toBe(true);
        expect(registry.get(gen1PublishingAtom).get(disabledEnv.environmentId)).toBe(false);
        expect(
          phoneAlertHoldTargets(
            [disabledEnv, publishingEnv],
            () => true,
            mSource,
            registry.get(gen1PublishingAtom),
          ).map((target) => target.environment.environmentId),
        ).toEqual([publishingEnv.environmentId]);

        // After reconnect, the older generation's cached value is masked again.
        registry.set(disabledState, AsyncResult.success({ generation: 2 }));
        const gen2Key = registry.get(keyAtom);
        const gen2PublishingAtom = createPhoneAlertHoldPublishingAtom(
          gen2Key,
          linkStateAtom,
          registry,
        );
        expect(registry.get(gen2PublishingAtom).has(disabledEnv.environmentId)).toBe(false);
        expect(refreshPhoneAlertHoldPublishing(registry, linkStateAtom, gen2Key)).toBe(1);
        expect(registry.get(gen2PublishingAtom).has(disabledEnv.environmentId)).toBe(false);
      }),
  );

  it.effect("reflects activity toggles immediately through a shared linkStateAtom", () =>
    Effect.gen(function* () {
      const env = makeEnvironment("mini", {
        agentActivityPublishing: false,
        phoneAlertHold: true,
      });
      const accessEnv = environment("mini");
      let current: EnvironmentCloudLinkStateResult = {
        linked: true,
        cloudUserId: "account",
        relayUrl: "https://relay.example",
        relayIssuer: null,
        managedTunnelActive: true,
        publishAgentActivity: false,
        holdWebhooksWhileOffline: false,
      };
      const linkStateAtom = Atom.family((_id: EnvironmentId) =>
        Atom.make(Effect.promise(async () => current)).pipe(
          Atom.swr({ staleTime: 5_000, revalidateOnMount: true }),
          Atom.keepAlive,
        ),
      );
      const settingsAtom = createAccessSettingsAtom({
        accessEnvironmentsAtom: Atom.make([accessEnv]),
        presentationsAtom: Atom.make(
          new Map([[accessEnv.environmentId, { serverConfig: null } as EnvironmentPresentation]]),
        ),
        preparedConnectionValueAtom: () => Atom.make(Option.none()),
        linkStateAtom,
        relayDiscoveryAtom: Atom.make({ environments: new Map() }),
        cloudConfigured: () => true,
      });
      const command = <W, A>(label: string, execute: (input: W) => A) =>
        createRuntimeCommand(Atom.runtime(Layer.empty), {
          label,
          execute: (input: W) =>
            Effect.try({ try: () => execute(input), catch: () => new CommandError({}) }),
        });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      setManagedRelaySession(registry, {
        accountId: "account",
        readClerkToken: async () => "token",
      });
      const { save } = createAccessSettingWriter({
        registry,
        settingsAtom,
        linkStateAtom,
        commands: {
          link: command("link", () => undefined),
          unlink: command("unlink", () => current),
          updatePreferences: command("preferences", ({ target: _, ...changed }) => {
            current = { ...current, ...changed };
            return current;
          }),
        },
        saveSettings: async () => AsyncResult.success(undefined),
        refreshRelayEnvironments: createRuntimeCommand(Atom.runtime(Layer.empty), {
          label: "refresh",
          execute: () => Effect.void,
        }),
        onTunnelsChanged: () => {},
      });

      const readTargetIds = () => {
        const ids = phoneAlertHoldPublishingIds([env], () => true);
        const live = readPhoneAlertHoldPublishing(ids, (id) => registry.get(linkStateAtom(id)));
        return phoneAlertHoldTargets([env], () => true, mSource, live).map(
          (target) => target.environment.environmentId,
        );
      };

      yield* AtomRegistry.getResult(registry, linkStateAtom(env.environmentId));
      expect(readTargetIds()).toEqual([]);

      yield* Effect.promise(() => save("activity", [accessEnv], true, mSource));
      yield* AtomRegistry.getResult(registry, linkStateAtom(env.environmentId), {
        suspendOnWaiting: true,
      });
      expect(readTargetIds()).toEqual([env.environmentId]);

      yield* Effect.promise(() => save("activity", [accessEnv], false, mSource));
      yield* AtomRegistry.getResult(registry, linkStateAtom(env.environmentId), {
        suspendOnWaiting: true,
      });
      expect(readTargetIds()).toEqual([]);
    }),
  );
});
