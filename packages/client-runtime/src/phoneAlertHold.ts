import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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

/**
 * The environments the switch covers, all at once: those that publish activity and can hold alerts.
 * The server names `agentActivityPublishing` once per connection, so a client that knows better says
 * so with `publishing` (`true` or `false` overrides it; `undefined` keeps the snapshot value).
 */
export function phoneAlertHoldTargets<Environment extends PhoneAlertEnvironment>(
  environments: ReadonlyArray<Environment>,
  canWrite: (environmentId: EnvironmentId) => boolean,
  resolve: M,
  publishing: (environmentId: EnvironmentId) => boolean | undefined = () => undefined,
): ReadonlyArray<SwitchTarget<Environment>> {
  return environments.flatMap((environment) => {
    const { connection, environmentId, label, serverConfig } = environment;
    if (connection.phase !== "connected" || serverConfig === null) return [];
    const { agentActivityPublishing, phoneAlertHold } = serverConfig.environment.capabilities;
    if (phoneAlertHold !== true) return [];
    if ((publishing(environmentId) ?? agentActivityPublishing) !== true) return [];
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
