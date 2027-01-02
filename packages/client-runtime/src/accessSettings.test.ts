import {
  type AuthEnvironmentScope,
  AuthRelayConfigureScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  type AuthSessionState,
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
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./connection/model.ts";
import { setManagedRelaySession } from "./relay/index.ts";
import { createPhoneAlertPublishingAtom, phoneAlertHoldTargets } from "./phoneAlertHold.ts";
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
  const machine = (input: {
    readonly id: string;
    readonly label: string;
    readonly agentActivityPublishing: boolean;
    readonly holdPhoneAlertsAtComputer: boolean;
    readonly phoneAlertHold?: boolean;
  }) => ({
    environmentId: EnvironmentId.make(input.id),
    label: input.label,
    connection: { phase: "connected" as const },
    serverConfig: {
      environment: {
        capabilities: {
          agentActivityPublishing: input.agentActivityPublishing,
          phoneAlertHold: input.phoneAlertHold ?? true,
        },
      },
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        holdPhoneAlertsAtComputer: input.holdPhoneAlertsAtComputer,
      },
    } as unknown as NonNullable<EnvironmentPresentation["serverConfig"]>,
  });

  it("drops a machine when live publishing is confirmed false despite a stale true snapshot", () => {
    const primary = machine({
      id: "primary",
      label: "Primary",
      agentActivityPublishing: true,
      holdPhoneAlertsAtComputer: true,
    });
    expect(
      phoneAlertHoldTargets(
        [primary],
        () => true,
        mSource,
        (id) => (id === primary.environmentId ? false : undefined),
      ),
    ).toEqual([]);
  });

  it("excludes a nonpublishing primary machine from Mixed state and writes", () => {
    const primary = machine({
      id: "primary",
      label: "Primary",
      agentActivityPublishing: true,
      holdPhoneAlertsAtComputer: false,
    });
    const secondary = machine({
      id: "secondary",
      label: "Secondary",
      agentActivityPublishing: true,
      holdPhoneAlertsAtComputer: true,
    });
    const targets = phoneAlertHoldTargets(
      [primary, secondary],
      () => true,
      mSource,
      (id) => (id === primary.environmentId ? false : undefined),
    );
    const state = scopedSwitch(targets, mSource);
    expect(state).toMatchObject({ value: true, mixed: false, note: null });
    expect(state.writes(false).map(({ environmentId }) => environmentId)).toEqual([
      secondary.environmentId,
    ]);
  });

  it("keeps live true overrides and falls back to the snapshot when unknown", () => {
    const turnedOn = machine({
      id: "turned-on",
      label: "Turned on",
      agentActivityPublishing: false,
      holdPhoneAlertsAtComputer: true,
    });
    const unknown = machine({
      id: "unknown",
      label: "Unknown",
      agentActivityPublishing: true,
      holdPhoneAlertsAtComputer: true,
    });
    const unsupported = machine({
      id: "unsupported",
      label: "Unsupported",
      agentActivityPublishing: false,
      holdPhoneAlertsAtComputer: true,
      phoneAlertHold: false,
    });
    expect(
      phoneAlertHoldTargets(
        [turnedOn, unknown, unsupported],
        () => true,
        mSource,
        (id) => (id === unknown.environmentId ? undefined : true),
      ).map(({ environment: { environmentId } }) => environmentId),
    ).toEqual([turnedOn.environmentId, unknown.environmentId]);
  });
});

describe("createPhoneAlertPublishingAtom", () => {
  const session = (
    scopes: ReadonlyArray<AuthEnvironmentScope>,
  ): AsyncResult.AsyncResult<AuthSessionState, unknown> =>
    AsyncResult.success<AuthSessionState>({
      authenticated: true,
      auth: { policy: "remote-reachable", bootstrapMethods: [], sessionMethods: [] },
      permissions: scopes,
    } as unknown as AuthSessionState);

  const makeLinkTracker = () => {
    const sessions = new WeakMap<EnvironmentCloudLinkStateResult, object>();
    return {
      link: (publishAgentActivity: boolean, owner: object, linked = true) => {
        const value = {
          linked,
          publishAgentActivity,
        } as unknown as EnvironmentCloudLinkStateResult;
        sessions.set(value, owner);
        return AsyncResult.success(value);
      },
      linkResponseSession: (value: EnvironmentCloudLinkStateResult) => sessions.get(value) ?? null,
    };
  };

  const presentation = (input: {
    readonly id: string;
    readonly phase?: EnvironmentPresentation["connection"]["phase"];
    readonly agentActivityPublishing: boolean;
    readonly holdPhoneAlertsAtComputer?: boolean;
    readonly phoneAlertHold?: boolean;
  }) => ({
    environmentId: EnvironmentId.make(input.id),
    label: input.id,
    connection: { phase: input.phase ?? ("connected" as const) },
    serverConfig: {
      environment: {
        capabilities: {
          agentActivityPublishing: input.agentActivityPublishing,
          phoneAlertHold: input.phoneAlertHold ?? true,
        },
      },
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        holdPhoneAlertsAtComputer: input.holdPhoneAlertsAtComputer ?? true,
      },
    } as unknown as NonNullable<EnvironmentPresentation["serverConfig"]>,
  });

  it("tracks confirmed live publishing for every eligible connected environment", () => {
    const primary = presentation({
      id: "primary",
      agentActivityPublishing: true,
      holdPhoneAlertsAtComputer: true,
    });
    const secondary = presentation({
      id: "secondary",
      agentActivityPublishing: true,
      holdPhoneAlertsAtComputer: false,
    });
    const unlinked = presentation({
      id: "unlinked",
      agentActivityPublishing: false,
      holdPhoneAlertsAtComputer: false,
    });
    const noScope = presentation({ id: "no-scope", agentActivityPublishing: true });
    const loading = presentation({ id: "loading", agentActivityPublishing: true });
    const failed = presentation({ id: "failed", agentActivityPublishing: true });
    const offline = presentation({
      id: "offline",
      phase: "offline",
      agentActivityPublishing: true,
    });
    const unsupported = presentation({
      id: "unsupported",
      agentActivityPublishing: true,
      phoneAlertHold: false,
    });

    const readLinks: EnvironmentId[] = [];
    const presentationsAtom = Atom.make(
      new Map(
        [primary, secondary, unlinked, noScope, loading, failed, offline, unsupported].map(
          (env) => [env.environmentId, env],
        ),
      ),
    );
    const sessions = new Map<
      EnvironmentId,
      Atom.Writable<AsyncResult.AsyncResult<AuthSessionState, unknown>>
    >([
      [primary.environmentId, Atom.make(session(PHONE))],
      [secondary.environmentId, Atom.make(session(PHONE))],
      [unlinked.environmentId, Atom.make(session(PHONE))],
      [noScope.environmentId, Atom.make(session([AuthRelayWriteScope]))],
      [loading.environmentId, Atom.make(session(PHONE))],
      [failed.environmentId, Atom.make(session(PHONE))],
      [offline.environmentId, Atom.make(session(PHONE))],
      [unsupported.environmentId, Atom.make(session(PHONE))],
    ]);
    const tracker = makeLinkTracker();
    const activeSession = { id: "s1" };
    const secondaryLinkAtom = Atom.make<
      AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult, unknown>
    >(tracker.link(true, activeSession));
    const links = new Map<
      EnvironmentId,
      Atom.Atom<AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult, unknown>>
    >([
      [primary.environmentId, Atom.make(tracker.link(true, activeSession))],
      [secondary.environmentId, secondaryLinkAtom],
      [unlinked.environmentId, Atom.make(tracker.link(true, activeSession, false))],
      [noScope.environmentId, Atom.make(tracker.link(false, activeSession))],
      [loading.environmentId, Atom.make(AsyncResult.initial())],
      [failed.environmentId, Atom.make(AsyncResult.fail(new Error("boom")))],
      [offline.environmentId, Atom.make(tracker.link(false, activeSession))],
      [unsupported.environmentId, Atom.make(tracker.link(false, activeSession))],
    ]);

    const publishingAtom = createPhoneAlertPublishingAtom({
      presentationsAtom,
      sessionStateAtom: (id) => sessions.get(id)!,
      linkStateAtom: (id) => {
        readLinks.push(id);
        return links.get(id)!;
      },
      linkResponseSession: tracker.linkResponseSession,
      transportSessionAtom: () => Atom.make(AsyncResult.success(Option.some(activeSession))),
      cloudConfigured: () => true,
    });

    const registry = AtomRegistry.make();
    const initial = registry.get(publishingAtom);
    expect(readLinks).toEqual([
      primary.environmentId,
      secondary.environmentId,
      unlinked.environmentId,
      loading.environmentId,
      failed.environmentId,
    ]);
    expect(initial.get(primary.environmentId)).toBe(true);
    expect(initial.get(secondary.environmentId)).toBe(true);
    expect(initial.get(unlinked.environmentId)).toBe(false);
    expect(initial.has(noScope.environmentId)).toBe(false);
    expect(initial.has(loading.environmentId)).toBe(false);
    expect(initial.has(failed.environmentId)).toBe(false);

    // Turning off publishing on the secondary drops it (along with the unlinked machine) from Mixed state and writes.
    registry.set(secondaryLinkAtom, tracker.link(false, activeSession));
    const updated = registry.get(publishingAtom);
    expect(updated.get(secondary.environmentId)).toBe(false);
    expect(updated.get(unlinked.environmentId)).toBe(false);
    const targets = phoneAlertHoldTargets(
      [primary, secondary, unlinked],
      () => true,
      mSource,
      (id) => updated.get(id),
    );
    const state = scopedSwitch(targets, mSource);
    expect(state).toMatchObject({ value: true, mixed: false, note: null });
    expect(state.writes(false).map(({ environmentId }) => environmentId)).toEqual([
      primary.environmentId,
    ]);
  });

  it("skips link reads when cloud is not configured", () => {
    const primary = presentation({ id: "primary", agentActivityPublishing: true });
    const tracker = makeLinkTracker();
    const activeSession = { id: "s1" };
    let readLinkCount = 0;
    const publishingAtom = createPhoneAlertPublishingAtom({
      presentationsAtom: Atom.make(new Map([[primary.environmentId, primary]])),
      sessionStateAtom: () => Atom.make(session(PHONE)),
      linkStateAtom: () => {
        readLinkCount += 1;
        return Atom.make(tracker.link(false, activeSession));
      },
      linkResponseSession: tracker.linkResponseSession,
      transportSessionAtom: () => Atom.make(AsyncResult.success(Option.some(activeSession))),
      cloudConfigured: () => false,
    });

    const registry = AtomRegistry.make();
    const result = registry.get(publishingAtom);
    expect(result.size).toBe(0);
    expect(readLinkCount).toBe(0);
  });

  it("keeps the same map reference when unrelated presentation changes occur", () => {
    const primary = presentation({ id: "primary", agentActivityPublishing: true });
    const tracker = makeLinkTracker();
    const activeSession = { id: "s1" };
    const presentationsAtom = Atom.make(new Map([[primary.environmentId, primary]]));
    const publishingAtom = createPhoneAlertPublishingAtom({
      presentationsAtom,
      sessionStateAtom: () => Atom.make(session(PHONE)),
      linkStateAtom: () => Atom.make(tracker.link(false, activeSession)),
      linkResponseSession: tracker.linkResponseSession,
      transportSessionAtom: () => Atom.make(AsyncResult.success(Option.some(activeSession))),
      cloudConfigured: () => true,
    });

    const registry = AtomRegistry.make();
    const first = registry.get(publishingAtom);
    registry.set(
      presentationsAtom,
      new Map([[primary.environmentId, { ...primary, label: "renamed" }]]),
    );
    const second = registry.get(publishingAtom);
    expect(second).toBe(first);
  });

  it("drops the previous connection's override on reconnect until a fresh link read succeeds", () => {
    const tracker = makeLinkTracker();
    const firstSession = { id: "s1" };
    const secondSession = { id: "s2" };
    const firstLink = tracker.link(true, firstSession);
    const env = (phase: EnvironmentPresentation["connection"]["phase"], publishing: boolean) =>
      presentation({ id: "machine", phase, agentActivityPublishing: publishing });
    const targetIds = (
      current: ReturnType<typeof env>,
      publishing: ReadonlyMap<EnvironmentId, boolean>,
    ) =>
      phoneAlertHoldTargets(
        [current],
        () => true,
        mSource,
        (id) => publishing.get(id),
      ).map(({ environment: { environmentId } }) => environmentId);

    const presentationsAtom = Atom.make(
      new Map([[env("connected", true).environmentId, env("connected", true)]]),
    );
    const transportSessionAtom = Atom.make<AsyncResult.AsyncResult<Option.Option<object>, unknown>>(
      AsyncResult.success(Option.some(firstSession)),
    );
    const linkStateAtom =
      Atom.make<AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult, unknown>>(firstLink);

    const publishingAtom = createPhoneAlertPublishingAtom({
      presentationsAtom,
      sessionStateAtom: () => Atom.make(session(PHONE)),
      linkStateAtom: () => linkStateAtom,
      linkResponseSession: tracker.linkResponseSession,
      transportSessionAtom: () => transportSessionAtom,
      cloudConfigured: () => true,
    });

    const registry = AtomRegistry.make();
    // Connection 1 confirms publishing=true.
    expect(registry.get(publishingAtom).get(env("connected", true).environmentId)).toBe(true);

    // Same-connection refresh keeps the confirmed answer without flickering back to snapshot.
    registry.set(linkStateAtom, AsyncResult.waiting(firstLink));
    expect(registry.get(publishingAtom).get(env("connected", true).environmentId)).toBe(true);

    // Disconnect and disable publishing on the host; reconnect with fresh snapshot=false while link read is still waiting with old true.
    const id = env("connected", true).environmentId;
    registry.set(presentationsAtom, new Map([[id, env("offline", true)]]));
    registry.set(transportSessionAtom, AsyncResult.success(Option.none()));
    registry.set(presentationsAtom, new Map([[id, env("connected", false)]]));
    registry.set(transportSessionAtom, AsyncResult.success(Option.some(secondSession)));
    expect(registry.get(publishingAtom).has(id)).toBe(false);
    expect(targetIds(env("connected", false), registry.get(publishingAtom))).toEqual([]);

    // If the new connection's link read fails, keep falling back to the fresh snapshot instead of old true.
    registry.set(
      linkStateAtom,
      AsyncResult.fail(new Error("link failed"), { previousSuccess: Option.some(firstLink) }),
    );
    expect(registry.get(publishingAtom).has(id)).toBe(false);
    expect(targetIds(env("connected", false), registry.get(publishingAtom))).toEqual([]);

    // Once connection 2's fresh link read succeeds with false, it becomes the confirmed override.
    const secondLink = tracker.link(false, secondSession);
    registry.set(linkStateAtom, secondLink);
    expect(registry.get(publishingAtom).get(id)).toBe(false);
    expect(targetIds(env("connected", false), registry.get(publishingAtom))).toEqual([]);

    // Trigger B: publishing turned on at the host during disconnect; reconnect with fresh snapshot=true while link read is still waiting with old false.
    const thirdSession = { id: "s3" };
    registry.set(linkStateAtom, AsyncResult.waiting(secondLink));
    registry.set(presentationsAtom, new Map([[id, env("offline", false)]]));
    registry.set(transportSessionAtom, AsyncResult.success(Option.none()));
    registry.set(presentationsAtom, new Map([[id, env("connected", true)]]));
    registry.set(transportSessionAtom, AsyncResult.success(Option.some(thirdSession)));
    expect(registry.get(publishingAtom).has(id)).toBe(false);
    expect(targetIds(env("connected", true), registry.get(publishingAtom))).toEqual([id]);

    // When connection 3 confirms true, it stays visible.
    registry.set(linkStateAtom, tracker.link(true, thirdSession));
    expect(registry.get(publishingAtom).get(id)).toBe(true);
    expect(targetIds(env("connected", true), registry.get(publishingAtom))).toEqual([id]);
  });

  it("ignores a previous connection's non-waiting response during a seamless route takeover", () => {
    const tracker = makeLinkTracker();
    const firstSession = { id: "s1" };
    const secondSession = { id: "s2" };
    const thirdSession = { id: "s3" };
    const primary = presentation({
      id: "primary",
      agentActivityPublishing: true,
      holdPhoneAlertsAtComputer: true,
    });
    const makeSecondary = (publishing: boolean) =>
      presentation({
        id: "secondary",
        agentActivityPublishing: publishing,
        holdPhoneAlertsAtComputer: false,
      });

    const primaryLink = tracker.link(true, firstSession);
    const secondaryFirstLink = tracker.link(true, firstSession);
    const presentationsAtom = Atom.make(
      new Map([
        [primary.environmentId, primary],
        [makeSecondary(true).environmentId, makeSecondary(true)],
      ]),
    );
    const transportSessions = new Map<
      EnvironmentId,
      Atom.Writable<AsyncResult.AsyncResult<Option.Option<object>, unknown>>
    >([
      [
        primary.environmentId,
        Atom.make<AsyncResult.AsyncResult<Option.Option<object>, unknown>>(
          AsyncResult.success(Option.some(firstSession)),
        ),
      ],
      [
        makeSecondary(true).environmentId,
        Atom.make<AsyncResult.AsyncResult<Option.Option<object>, unknown>>(
          AsyncResult.success(Option.some(firstSession)),
        ),
      ],
    ]);
    const secondaryLinkAtom =
      Atom.make<AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult, unknown>>(
        secondaryFirstLink,
      );
    const linkAtoms = new Map<
      EnvironmentId,
      Atom.Atom<AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult, unknown>>
    >([
      [primary.environmentId, Atom.make(primaryLink)],
      [makeSecondary(true).environmentId, secondaryLinkAtom],
    ]);

    const publishingAtom = createPhoneAlertPublishingAtom({
      presentationsAtom,
      sessionStateAtom: () => Atom.make(session(PHONE)),
      linkStateAtom: (id) => linkAtoms.get(id)!,
      linkResponseSession: tracker.linkResponseSession,
      transportSessionAtom: (id) => transportSessions.get(id)!,
      cloudConfigured: () => true,
    });

    const registry = AtomRegistry.make();
    const stop = registry.subscribe(publishingAtom, () => {});
    const secondaryId = makeSecondary(true).environmentId;
    expect(registry.get(publishingAtom).get(secondaryId)).toBe(true);

    // Seamless takeover without going offline: transportSession changes to secondSession before
    // secondaryLinkAtom marks the old success as waiting.
    const secondaryDisabled = makeSecondary(false);
    registry.set(
      transportSessions.get(secondaryId)!,
      AsyncResult.success(Option.some(secondSession)),
    );
    registry.set(
      presentationsAtom,
      new Map([
        [primary.environmentId, primary],
        [secondaryId, secondaryDisabled],
      ]),
    );
    expect(registry.get(publishingAtom).has(secondaryId)).toBe(false);
    const targetsWhileNonWaiting = phoneAlertHoldTargets(
      [primary, secondaryDisabled],
      () => true,
      mSource,
      (id) => registry.get(publishingAtom).get(id),
    );
    expect(scopedSwitch(targetsWhileNonWaiting, mSource)).toMatchObject({
      value: true,
      mixed: false,
    });
    expect(
      scopedSwitch(targetsWhileNonWaiting, mSource)
        .writes(false)
        .map(({ environmentId }) => environmentId),
    ).toEqual([primary.environmentId]);

    // Once the link atom flips to waiting, the old true must still not be retained for secondSession.
    registry.set(secondaryLinkAtom, AsyncResult.waiting(secondaryFirstLink));
    expect(registry.get(publishingAtom).has(secondaryId)).toBe(false);

    // Confirm false for secondSession, then test the reverse transition (false -> true on thirdSession).
    const secondarySecondLink = tracker.link(false, secondSession);
    registry.set(secondaryLinkAtom, secondarySecondLink);
    expect(registry.get(publishingAtom).get(secondaryId)).toBe(false);

    const secondaryEnabled = makeSecondary(true);
    registry.set(
      transportSessions.get(secondaryId)!,
      AsyncResult.success(Option.some(thirdSession)),
    );
    registry.set(
      presentationsAtom,
      new Map([
        [primary.environmentId, primary],
        [secondaryId, secondaryEnabled],
      ]),
    );
    expect(registry.get(publishingAtom).has(secondaryId)).toBe(false);
    expect(
      phoneAlertHoldTargets(
        [primary, secondaryEnabled],
        () => true,
        mSource,
        (id) => registry.get(publishingAtom).get(id),
      ).map(({ environment: { environmentId } }) => environmentId),
    ).toEqual([primary.environmentId, secondaryId]);

    registry.set(secondaryLinkAtom, AsyncResult.waiting(secondarySecondLink));
    expect(registry.get(publishingAtom).has(secondaryId)).toBe(false);

    registry.set(secondaryLinkAtom, tracker.link(true, thirdSession));
    expect(registry.get(publishingAtom).get(secondaryId)).toBe(true);
    stop();
    registry.dispose();
  });

  it("ignores a stale cached link result when remounted after a reconnect", () => {
    const tracker = makeLinkTracker();
    const id = EnvironmentId.make("machine");
    const firstSession = { id: "s1" };
    const secondSession = { id: "s2" };
    const firstLink = tracker.link(true, firstSession);
    const makeEnv = (phase: EnvironmentPresentation["connection"]["phase"], publishing: boolean) =>
      presentation({ id: "machine", phase, agentActivityPublishing: publishing });
    const presentationsAtom = Atom.make(new Map([[id, makeEnv("connected", true)]]));
    const transportSessionAtom = Atom.make<AsyncResult.AsyncResult<Option.Option<object>, unknown>>(
      AsyncResult.success(Option.some(firstSession)),
    );
    const linkStateAtom =
      Atom.make<AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult, unknown>>(firstLink);

    const publishingAtom = createPhoneAlertPublishingAtom({
      presentationsAtom,
      sessionStateAtom: () => Atom.make(session(PHONE)),
      linkStateAtom: () => linkStateAtom,
      linkResponseSession: tracker.linkResponseSession,
      transportSessionAtom: () => transportSessionAtom,
      cloudConfigured: () => true,
    });

    const registry = AtomRegistry.make();
    const stopFirst = registry.subscribe(publishingAtom, () => {});
    expect(registry.get(publishingAtom).get(id)).toBe(true);
    stopFirst();

    // Reconnect happens while the screen is closed; link cache is still waiting on its re-read.
    registry.set(presentationsAtom, new Map([[id, makeEnv("offline", true)]]));
    registry.set(transportSessionAtom, AsyncResult.success(Option.none()));
    registry.set(linkStateAtom, AsyncResult.waiting(firstLink));
    registry.set(presentationsAtom, new Map([[id, makeEnv("connected", false)]]));
    registry.set(transportSessionAtom, AsyncResult.success(Option.some(secondSession)));

    const stopSecond = registry.subscribe(publishingAtom, () => {});
    expect(registry.get(publishingAtom).has(id)).toBe(false);
    expect(
      phoneAlertHoldTargets(
        [makeEnv("connected", false)],
        () => true,
        mSource,
        (envId) => registry.get(publishingAtom).get(envId),
      ),
    ).toEqual([]);
    stopSecond();
    registry.dispose();
  });
});
