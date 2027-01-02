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

const refreshedSnapshotByRegistry = new WeakMap<
  AtomRegistry.AtomRegistry,
  Map<EnvironmentId, string>
>();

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
 * Live publishing values by environment from loaded link-state results, requiring an active,
 * unrevoked relay link so saved preferences without a usable link do not read as publishing.
 * Pending, failed, or pre-reconnect results are omitted so callers fall back to the connection
 * snapshot.
 */
export function readPhoneAlertHoldPublishing(
  environmentIds: ReadonlyArray<EnvironmentId>,
  readLinkState: (
    environmentId: EnvironmentId,
  ) => AsyncResult.AsyncResult<PhoneAlertHoldLinkState, unknown>,
  snapshot?: {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly key: string;
  },
): ReadonlyMap<EnvironmentId, boolean> {
  const publishing = new Map<EnvironmentId, boolean>();
  const refreshed =
    snapshot === undefined ? undefined : refreshedSnapshotByRegistry.get(snapshot.registry);
  const expected = snapshot === undefined ? undefined : new Map(parseSnapshotEntries(snapshot.key));
  for (const environmentId of environmentIds) {
    // Always read so reactive callers stay subscribed to link-state updates.
    const result = readLinkState(environmentId);
    if (result._tag !== "Success" || result.waiting) continue;
    if (expected !== undefined) {
      const expectedSnapshot = expected.get(environmentId);
      if (expectedSnapshot === undefined || refreshed?.get(environmentId) !== expectedSnapshot) {
        continue;
      }
    }
    const link = result.value;
    publishing.set(
      environmentId,
      link.linked &&
        link.linkRevoked !== true &&
        link.relayUrl !== null &&
        link.relayUrl !== "" &&
        link.publishAgentActivity,
    );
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
    }),
  );
}

/**
 * Refreshes cached link-state atoms for `snapshotKey`. When an environment's snapshot publishing
 * flag or connection generation changes, even an in-flight read is interrupted and restarted so
 * a pre-reconnect response cannot win. On first sight of an unstarted `Initial` atom, skips
 * refresh so subscription does not double-fetch. Returns how many were refreshed.
 */
export function refreshPhoneAlertHoldPublishing(
  registry: AtomRegistry.AtomRegistry,
  linkStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<PhoneAlertHoldLinkState, unknown>>,
  snapshotKey: string,
): number {
  let refreshed = refreshedSnapshotByRegistry.get(registry);
  if (refreshed === undefined) {
    refreshed = new Map();
    refreshedSnapshotByRegistry.set(registry, refreshed);
  }
  let count = 0;
  for (const [environmentId, expected] of parseSnapshotEntries(snapshotKey)) {
    const atom = linkStateAtom(environmentId);
    const result = registry.get(atom);
    const previous = refreshed.get(environmentId);
    if (previous !== expected) {
      refreshed.set(environmentId, expected);
      // First sight of an Initial atom lets the read just started by `get` finish once.
      if (previous === undefined && result._tag === "Initial") continue;
      registry.refresh(atom);
      count += 1;
      continue;
    }
    if (result._tag !== "Initial" && !result.waiting) {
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
