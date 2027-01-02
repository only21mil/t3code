import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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

/**
 * Live `publishAgentActivity` values by environment from loaded link-state results.
 * Pending or failed reads are omitted so callers fall back to the connection snapshot.
 */
export function readPhoneAlertHoldPublishing(
  environmentIds: ReadonlyArray<EnvironmentId>,
  readLinkState: (
    environmentId: EnvironmentId,
  ) => AsyncResult.AsyncResult<
    Pick<EnvironmentCloudLinkStateResult, "publishAgentActivity">,
    unknown
  >,
): ReadonlyMap<EnvironmentId, boolean> {
  const publishing = new Map<EnvironmentId, boolean>();
  for (const environmentId of environmentIds) {
    const result = readLinkState(environmentId);
    if (result._tag === "Failure") continue;
    const link = AsyncResult.getOrElse(result, () => null);
    if (link !== null) publishing.set(environmentId, link.publishAgentActivity);
  }
  return publishing;
}

/**
 * The environments the switch covers, all at once: those that publish activity and can hold alerts.
 * The server names `agentActivityPublishing` once per connection, so a client that knows better says
 * so with `publishing` (one id to force on, or a map of live per-environment values).
 */
export function phoneAlertHoldTargets<Environment extends PhoneAlertEnvironment>(
  environments: ReadonlyArray<Environment>,
  canWrite: (environmentId: EnvironmentId) => boolean,
  resolve: M,
  publishing: EnvironmentId | ReadonlyMap<EnvironmentId, boolean> | null = null,
): ReadonlyArray<SwitchTarget<Environment>> {
  return environments.flatMap((environment) => {
    const { connection, environmentId, label, serverConfig } = environment;
    if (connection.phase !== "connected" || serverConfig === null) return [];
    const { agentActivityPublishing, phoneAlertHold } = serverConfig.environment.capabilities;
    if (phoneAlertHold !== true) return [];
    const livePublishing =
      typeof publishing === "string" || publishing === null
        ? undefined
        : publishing.get(environmentId);
    const isPublishing =
      livePublishing ??
      (agentActivityPublishing === true ||
        (typeof publishing === "string" && environmentId === publishing));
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
