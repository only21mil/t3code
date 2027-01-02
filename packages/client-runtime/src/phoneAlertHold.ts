import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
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

/** Stable key of eligible environment ids and their connection-snapshot publishing flags. */
export function phoneAlertHoldSnapshotKey(
  environments: ReadonlyArray<
    Pick<PhoneAlertEnvironment, "environmentId" | "connection" | "serverConfig">
  >,
  canReadRelay: (environmentId: EnvironmentId) => boolean,
): string {
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  return JSON.stringify(
    [...phoneAlertHoldPublishingIds(environments, canReadRelay)]
      .sort()
      .map((environmentId): readonly [EnvironmentId, boolean] => [
        environmentId,
        byId.get(environmentId)?.serverConfig?.environment.capabilities.agentActivityPublishing ===
          true,
      ]),
  );
}

/** Eligible environment ids parsed from a `phoneAlertHoldSnapshotKey`. */
export function phoneAlertHoldSnapshotIds(snapshotKey: string): ReadonlyArray<EnvironmentId> {
  return (JSON.parse(snapshotKey) as ReadonlyArray<readonly [EnvironmentId, boolean]>).map(
    ([environmentId]) => environmentId,
  );
}

/**
 * Live publishing values by environment from loaded link-state results, requiring an active,
 * unrevoked relay link so saved preferences without a usable link do not read as publishing.
 * Pending or failed reads are omitted so callers fall back to the connection snapshot.
 */
export function readPhoneAlertHoldPublishing(
  environmentIds: ReadonlyArray<EnvironmentId>,
  readLinkState: (
    environmentId: EnvironmentId,
  ) => AsyncResult.AsyncResult<PhoneAlertHoldLinkState, unknown>,
): ReadonlyMap<EnvironmentId, boolean> {
  const publishing = new Map<EnvironmentId, boolean>();
  for (const environmentId of environmentIds) {
    const result = readLinkState(environmentId);
    if (result._tag === "Failure") continue;
    const link = AsyncResult.getOrElse(result, () => null);
    if (link === null) continue;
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

/**
 * Refreshes cached link-state atoms unless a read is already in flight or has not started yet
 * (an `Initial` atom fetches fresh on its own when subscribed). Returns how many were refreshed.
 */
export function refreshPhoneAlertHoldPublishing(
  registry: AtomRegistry.AtomRegistry,
  linkStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<PhoneAlertHoldLinkState, unknown>>,
  environmentIds: ReadonlyArray<EnvironmentId>,
): number {
  let refreshed = 0;
  for (const environmentId of environmentIds) {
    const atom = linkStateAtom(environmentId);
    const result = registry.get(atom);
    if (result._tag !== "Initial" && !result.waiting) {
      registry.refresh(atom);
      refreshed += 1;
    }
  }
  return refreshed;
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
