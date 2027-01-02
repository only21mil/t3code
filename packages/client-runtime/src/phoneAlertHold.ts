import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg } from "gt-i18n";

import type {
  EnvironmentConnectionPhase,
  EnvironmentServerConfig,
} from "./connection/presentation.ts";
import type { SwitchTarget } from "./scopedSwitch.ts";
import { settingSwitchTargets } from "./settingSwitch.ts";

interface PhoneAlertEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: EnvironmentServerConfig | null;
}

export type PhoneAlertHoldLinkState = Pick<
  EnvironmentCloudLinkStateResult,
  "linked" | "linkRevoked" | "relayUrl" | "publishAgentActivity"
>;

type PhoneAlertHoldSnapshotTuple = readonly [EnvironmentId, boolean, number | null];

interface PhoneAlertHoldSnapshotState {
  startedSnapshot: string;
  confirmed?: {
    readonly snapshot: string;
    readonly publishing: boolean;
  };
}

const snapshotStateByRegistry = new WeakMap<
  AtomRegistry.AtomRegistry,
  Map<EnvironmentId, PhoneAlertHoldSnapshotState>
>();

function getOrCreateSnapshotStateMap(
  registry: AtomRegistry.AtomRegistry,
): Map<EnvironmentId, PhoneAlertHoldSnapshotState> {
  let stateByEnv = snapshotStateByRegistry.get(registry);
  if (stateByEnv === undefined) {
    stateByEnv = new Map();
    snapshotStateByRegistry.set(registry, stateByEnv);
  }
  return stateByEnv;
}

function linkIsPublishing(link: PhoneAlertHoldLinkState): boolean {
  return (
    link.linked &&
    link.linkRevoked !== true &&
    link.relayUrl !== null &&
    link.relayUrl !== "" &&
    link.publishAgentActivity
  );
}

function snapshotValue(publishing: boolean, generation: number | null): string {
  return `${publishing}:${generation ?? ""}`;
}

function parseSnapshotTuples(snapshotKey: string): ReadonlyArray<PhoneAlertHoldSnapshotTuple> {
  return JSON.parse(snapshotKey) as ReadonlyArray<PhoneAlertHoldSnapshotTuple>;
}

function parseSnapshotEntries(
  snapshotKey: string,
): ReadonlyArray<readonly [EnvironmentId, string]> {
  return parseSnapshotTuples(snapshotKey).map(([environmentId, publishing, generation]) => [
    environmentId,
    snapshotValue(publishing, generation),
  ]);
}

export const PHONE_ALERT_HOLD_TITLE = msg("Hold phone alerts while you're at your computer");
export const PHONE_ALERT_HOLD_DESCRIPTION = msg(
  "A finished turn waits up to two minutes, and reading it first skips the alert. Approvals, questions and failures alert right away.",
);

/** Connected environments that can hold phone alerts and whose live link state this session may read. */
export function phoneAlertHoldPublishingIds(
  environments: ReadonlyArray<
    Pick<PhoneAlertEnvironment, "environmentId" | "connection" | "serverConfig">
  >,
  canReadRelay: (environmentId: EnvironmentId) => boolean,
): ReadonlyArray<EnvironmentId> {
  return environments
    .filter(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.phoneAlertHold === true &&
        canReadRelay(environment.environmentId),
    )
    .map((environment) => environment.environmentId);
}

/** Stable key of eligible environment ids, their snapshot publishing flags, and connection generations. */
export function phoneAlertHoldSnapshotKey(
  environments: ReadonlyArray<
    Pick<PhoneAlertEnvironment, "environmentId" | "connection" | "serverConfig">
  >,
  canReadRelay: (environmentId: EnvironmentId) => boolean,
  connectionGeneration?: (environmentId: EnvironmentId) => number | undefined,
): string {
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  return JSON.stringify(
    [...phoneAlertHoldPublishingIds(environments, canReadRelay)]
      .sort()
      .map((environmentId): PhoneAlertHoldSnapshotTuple => [
        environmentId,
        byId.get(environmentId)?.serverConfig?.environment.capabilities.agentActivityPublishing ===
          true,
        connectionGeneration?.(environmentId) ?? null,
      ]),
  );
}

/**
 * Reactive snapshot key that adds each environment's supervisor connection generation so
 * reconnects with an unchanged publishing capability still invalidate cached link state and
 * refresh cooldowns.
 */
export function createPhoneAlertHoldSnapshotKeyAtom(
  baseSnapshotKey: string,
  stateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<{ readonly generation: number }, unknown>>,
): Atom.Atom<string> {
  const tuples = parseSnapshotTuples(baseSnapshotKey);
  return Atom.make((get) =>
    JSON.stringify(
      tuples.map(([environmentId, publishing]): PhoneAlertHoldSnapshotTuple => {
        const state = get(stateAtom(environmentId));
        return [
          environmentId,
          publishing,
          state._tag === "Success" ? state.value.generation : null,
        ];
      }),
    ),
  );
}

/**
 * Live publishing values for active, unrevoked relay links. Omits failed reads and pre-reconnect
 * caches so callers fall back to the snapshot, while keeping same-generation values while waiting.
 */
export function readPhoneAlertHoldPublishing(
  environmentIds: ReadonlyArray<EnvironmentId>,
  readLinkState: (
    environmentId: EnvironmentId,
  ) => AsyncResult.AsyncResult<PhoneAlertHoldLinkState, unknown>,
  snapshot?: {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly key: string;
    readonly hasStarted?: (environmentId: EnvironmentId) => boolean;
  },
): ReadonlyMap<EnvironmentId, boolean> {
  const publishing = new Map<EnvironmentId, boolean>();
  let stateByEnv =
    snapshot === undefined ? undefined : snapshotStateByRegistry.get(snapshot.registry);
  const expected = snapshot === undefined ? undefined : new Map(parseSnapshotEntries(snapshot.key));
  for (const environmentId of environmentIds) {
    const expectedSnapshot = expected?.get(environmentId);
    const hadAtom =
      snapshot?.hasStarted === undefined ? undefined : snapshot.hasStarted(environmentId);
    // Always read so reactive callers stay subscribed to link-state updates.
    const result = readLinkState(environmentId);
    if (snapshot !== undefined && expectedSnapshot !== undefined) {
      let state = stateByEnv?.get(environmentId);
      if (state === undefined && hadAtom === false && result._tag === "Initial") {
        state = { startedSnapshot: expectedSnapshot };
        stateByEnv ??= getOrCreateSnapshotStateMap(snapshot.registry);
        stateByEnv.set(environmentId, state);
      }
      if (result._tag !== "Success" || state?.startedSnapshot !== expectedSnapshot) continue;
      if (result.waiting) {
        if (state.confirmed?.snapshot === expectedSnapshot) {
          publishing.set(environmentId, state.confirmed.publishing);
        }
        continue;
      }
      const isPublishing = linkIsPublishing(result.value);
      state.confirmed = { snapshot: expectedSnapshot, publishing: isPublishing };
      publishing.set(environmentId, isPublishing);
      continue;
    }
    if (result._tag !== "Success" || result.waiting) continue;
    publishing.set(environmentId, linkIsPublishing(result.value));
  }
  return publishing;
}

/** Reactive live-publishing map scoped to `snapshotKey` so pre-reconnect caches stay masked. */
export function createPhoneAlertHoldPublishingAtom(
  snapshotKey: string,
  linkStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<PhoneAlertHoldLinkState, unknown>>,
  registry: AtomRegistry.AtomRegistry,
): Atom.Atom<ReadonlyMap<EnvironmentId, boolean>> {
  const environmentIds = parseSnapshotTuples(snapshotKey).map(([environmentId]) => environmentId);
  return Atom.make((get) =>
    readPhoneAlertHoldPublishing(environmentIds, (id) => get(linkStateAtom(id)), {
      registry,
      key: snapshotKey,
      hasStarted: (id) => registry.has(linkStateAtom(id)),
    }),
  );
}

/**
 * Refreshes link-state atoms for `snapshotKey`, interrupting in-flight reads when the snapshot
 * changes or an atom was already started outside this helper. Skips only unstarted `Initial`
 * atoms so subscription does not double-fetch.
 */
export function refreshPhoneAlertHoldPublishing(
  registry: AtomRegistry.AtomRegistry,
  linkStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<PhoneAlertHoldLinkState, unknown>>,
  snapshotKey: string,
): number {
  const stateByEnv = getOrCreateSnapshotStateMap(registry);
  let count = 0;
  for (const [environmentId, expected] of parseSnapshotEntries(snapshotKey)) {
    const atom = linkStateAtom(environmentId);
    const hadAtom = registry.has(atom);
    const result = registry.get(atom);
    const previous = stateByEnv.get(environmentId);
    if (previous?.startedSnapshot !== expected) {
      stateByEnv.set(environmentId, { startedSnapshot: expected });
      // Only an unstarted Initial atom was just kicked off for `expected` by `get`.
      if (previous === undefined && !hadAtom && result._tag === "Initial") continue;
      registry.refresh(atom);
      count += 1;
      continue;
    }
    if (result._tag !== "Initial" && !result.waiting) {
      if (result._tag === "Success") {
        previous.confirmed = { snapshot: expected, publishing: linkIsPublishing(result.value) };
      }
      registry.refresh(atom);
      count += 1;
    }
  }
  return count;
}

/**
 * The environments the switch covers, all at once: those that publish activity and can hold alerts.
 * The server names `agentActivityPublishing` once per connection, so callers pass live
 * per-environment values from `readPhoneAlertHoldPublishing` when available.
 */
export function phoneAlertHoldTargets<Environment extends PhoneAlertEnvironment>(
  environments: ReadonlyArray<Environment>,
  canWrite: (environmentId: EnvironmentId) => boolean,
  resolve: M,
  livePublishing?: ReadonlyMap<EnvironmentId, boolean>,
): ReadonlyArray<SwitchTarget<Environment>> {
  return environments.flatMap((environment) => {
    const { connection, environmentId, label, serverConfig } = environment;
    if (connection.phase !== "connected" || serverConfig === null) return [];
    const { agentActivityPublishing, phoneAlertHold } = serverConfig.environment.capabilities;
    if (phoneAlertHold !== true) return [];
    const isPublishing = livePublishing?.get(environmentId) ?? agentActivityPublishing === true;
    if (!isPublishing) return [];
    return settingSwitchTargets(
      [
        {
          environment: { environmentId, label, serverConfig },
          projectId: null,
          settings: serverConfig.settings,
        },
      ],
      ["holdPhoneAlertsAtComputer"],
      (settings) => settings.holdPhoneAlertsAtComputer,
      { checkouts: null, canWrite },
      resolve,
    ).map((target) => ({ ...target, environment }));
  });
}
