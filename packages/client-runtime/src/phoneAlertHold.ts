import {
  AuthRelayReadScope,
  type AuthSessionState,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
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

export function createPhoneAlertPublishingAtom(input: {
  readonly presentationsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<PhoneAlertEnvironment, "connection" | "serverConfig">>
  >;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly linkStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentCloudLinkStateResult, unknown>>;
  readonly cloudConfigured: () => boolean;
}): Atom.Atom<ReadonlyMap<EnvironmentId, boolean>> {
  return Atom.make((get) => {
    const publishing = new Map<EnvironmentId, boolean>();
    if (input.cloudConfigured()) {
      for (const [environmentId, presentation] of get(input.presentationsAtom)) {
        if (
          presentation.connection.phase !== "connected" ||
          presentation.serverConfig?.environment.capabilities.phoneAlertHold !== true
        ) {
          continue;
        }
        const sessionResult = get(input.sessionStateAtom(environmentId));
        const session =
          sessionResult._tag === "Failure"
            ? null
            : AsyncResult.getOrElse(sessionResult, () => null);
        if (session === null || !sessionGrantsScope(session, AuthRelayReadScope)) continue;
        const linkResult = get(input.linkStateAtom(environmentId));
        const link =
          linkResult._tag === "Failure" ? null : AsyncResult.getOrElse(linkResult, () => null);
        if (link !== null) publishing.set(environmentId, link.linked && link.publishAgentActivity);
      }
    }
    const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, boolean>>());
    if (
      previous !== null &&
      previous.size === publishing.size &&
      [...publishing].every(([id, value]) => previous.get(id) === value)
    ) {
      return previous;
    }
    return publishing;
  }).pipe(Atom.withLabel("phone-alert-hold:publishing"));
}
