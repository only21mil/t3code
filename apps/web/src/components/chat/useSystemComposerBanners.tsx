import { useOwnerWindow } from "../../lib/ownerWindow";
import { T, msg, useGT, useMessages } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useStableCallback } from "../../hooks/useStableCallback";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { connectionIsDown } from "@t3tools/client-runtime/state/presentation";
import { useAtomValue } from "@effect/atom-react";
import { type ReactNode, useState } from "react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { WifiOffIcon } from "lucide-react";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { environmentCatalog } from "../../connection/catalog";
import { retryClerkLoad } from "../clerk/clerkLoadFailure";
import { ConnectionDiagnosisHeadline } from "../settings/ConnectionDiagnosisDetails";
import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import {
  useEnvironmentDisconnectDelay,
  useEnvironmentStateHeldFor,
} from "../../hooks/useEnvironmentDisconnectDelay";
import { serverEnvironment } from "../../state/server";
import { type EnvironmentPresentation, useEnvironment } from "../../state/environments";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { ENVIRONMENT_RECONNECT_WARNING_GRACE_MS } from "../ChatView.logic";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ServerUpdateAction, serverUpdateStageLabel } from "../ServerUpdateAction";
import { useAutoBalanceUpdateBanner } from "./useAutoBalanceUpdateBanner";
import { ComposerServerUpdateIcon } from "./ComposerServerUpdateStatus";
import {
  dismissServerUpdateFailure,
  isServerUpdateFailureDismissed,
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  supportsDesktopAppUpdate,
} from "../../versionSkew";

export type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
};

interface SystemComposerBannersInput {
  readonly activeEnvironment: EnvironmentPresentation | null;
  readonly activeEnvironmentUnavailable: boolean;
  readonly activeEnvironmentUnavailableState: EnvironmentUnavailableState | null;
  readonly activeThreadEnvironmentId: EnvironmentId | null;
  readonly serverConfig: EnvironmentPresentation["serverConfig"] | null;
  readonly hasMultipleRegisteredEnvironments: boolean;
  readonly automaticEnvironment: boolean;
  readonly autoUpdateEnvironments: ReadonlyArray<EnvironmentPresentation>;
}

/**
 * The composer banners about the machine itself: offline or reconnecting,
 * a server update, and auto-balanced machines that need one.
 */
export function useSystemComposerBanners(input: SystemComposerBannersInput) {
  const {
    activeEnvironment,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableState,
    activeThreadEnvironmentId,
    serverConfig,
    hasMultipleRegisteredEnvironments,
    automaticEnvironment,
    autoUpdateEnvironments,
  } = input;
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const onRoute = useOwnerWindow() === window;
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled, {
    reportFailure: false,
  });
  const activeEnvironmentConnectionPhase = activeEnvironment?.connection.phase ?? "available";
  const activeReconnectingEnvironmentId =
    activeEnvironmentConnectionPhase === "connecting" ||
    activeEnvironmentConnectionPhase === "reconnecting"
      ? (activeEnvironment?.environmentId ?? null)
      : null;
  // Each reconnect attempt gets its own grace period, including a later one to
  // the same environment.
  const reconnectWarningGraceElapsed = useEnvironmentStateHeldFor(
    activeReconnectingEnvironmentId,
    ENVIRONMENT_RECONNECT_WARNING_GRACE_MS,
  );
  const unavailableNotice = useEnvironmentUnavailableNotice(
    activeEnvironmentUnavailableState === null ? null : activeEnvironment,
  );
  const disconnectDelayElapsed = useEnvironmentDisconnectDelay(
    activeEnvironmentUnavailable && activeEnvironment ? activeEnvironment.environmentId : null,
  );
  const canDisconnectActiveEnvironment =
    disconnectDelayElapsed &&
    activeEnvironment !== null &&
    activeEnvironment.entry.target._tag !== "PrimaryConnectionTarget" &&
    !isDesktopLocalConnectionTarget(activeEnvironment.entry.target);
  const [disconnectingEnvironment, setDisconnectingEnvironment] = useState(false);
  const handleDisconnectActiveEnvironment = async (environmentId: EnvironmentId) => {
    setDisconnectingEnvironment(true);
    const pathname = router.latestLocation.pathname;
    const result = await setEnvironmentEnabled({ environmentId, enabled: false });
    setDisconnectingEnvironment(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: messages(msg("Could not disconnect server")),
            description:
              thrownErrorMessage(error, messages) ?? messages(msg("Failed to disconnect.")),
          }),
        );
      }
      return;
    }
    // The disconnect can outlast the user's stay on this thread; leave wherever they went since.
    // A thread pop-out is off the route, which shows another thread in the main window.
    if (!onRoute || router.latestLocation.pathname !== pathname) return;
    void navigate({ to: "/", replace: true });
  };
  const handleDisconnectActiveEnvironmentStable = useStableCallback(
    handleDisconnectActiveEnvironment,
  );
  const autoBalanceUpdateBanner = useAutoBalanceUpdateBanner(autoUpdateEnvironments);
  const versionMismatch = resolveServerConfigVersionMismatch(serverConfig, messages);
  const versionMismatchServerName =
    hasMultipleRegisteredEnvironments && activeThreadEnvironmentId !== null
      ? (activeEnvironment?.label ?? serverConfig?.environment.label ?? activeThreadEnvironmentId)
      : null;
  const versionMismatchServerLabel =
    versionMismatchServerName !== null
      ? gt`${{ environment: versionMismatchServerName }} server`
      : gt({ context: "noun, the T3 Code server" })`server`;
  const serverUpdateEnvironmentId = activeThreadEnvironmentId;
  const versionMismatchSelfUpdate = resolveServerSelfUpdateCapability(serverConfig);
  const versionMismatchInstallation = serverConfig?.environment.capabilities.serverInstallation;
  const versionMismatchDesktopAppUpdate = supportsDesktopAppUpdate(serverConfig);
  const serverUpdateState = useAtomValue(
    serverEnvironment.updateStateAtom(serverUpdateEnvironmentId),
  );
  const [dismissedServerUpdateState, setDismissedServerUpdateState] = useState<
    typeof serverUpdateState | null
  >(null);
  const serverUpdateFailureDismissed =
    serverUpdateState === dismissedServerUpdateState ||
    isServerUpdateFailureDismissed(serverUpdateState);
  return (() => {
    const items: ComposerBannerStackItem[] = [];
    const updateRunning = serverUpdateState.status === "running";
    const unavailableConnection = activeEnvironmentUnavailableState?.connection ?? null;
    const disconnectAction =
      canDisconnectActiveEnvironment && activeEnvironmentUnavailableState ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={disconnectingEnvironment}
          title={gt`Hide this server's threads. Switch it on again in Environments.`}
          onClick={() =>
            void handleDisconnectActiveEnvironmentStable(
              activeEnvironmentUnavailableState.environmentId,
            )
          }
        >
          <T>Disconnect server</T>
        </Button>
      ) : undefined;
    const environmentReconnecting =
      unavailableConnection !== null &&
      (unavailableConnection.phase === "connecting" ||
        unavailableConnection.phase === "reconnecting");
    const suppressUnavailableBanner =
      environmentReconnecting &&
      unavailableConnection.awaitingApproval !== true &&
      (updateRunning || !reconnectWarningGraceElapsed);
    const showUnavailableBanner =
      activeEnvironmentUnavailableState !== null &&
      unavailableNotice !== null &&
      !suppressUnavailableBanner;
    if (showUnavailableBanner) {
      items.push({
        id: `environment-unavailable:${activeEnvironmentUnavailableState.environmentId}`,
        variant:
          activeEnvironmentUnavailableState.connection.phase === "error" ? "error" : "warning",
        group: "environment",
        icon: <WifiOffIcon />,
        title: unavailableNotice.title,
        description: unavailableNotice.description ?? undefined,
        // Actions are right-aligned, so the retry button stays last and stays mounted: Disconnect
        // appearing later or an attempt starting must never slide Disconnect under the cursor.
        actions: (
          <>
            {disconnectAction}
            <Button
              size="xs"
              variant="ghost"
              disabled={unavailableNotice.action.disabled}
              onClick={unavailableNotice.action.run}
            >
              {unavailableNotice.action.label}
            </Button>
          </>
        ),
      });
    }
    // An available update is offered by the sidebar's update pill; the composer only shows one
    // that is running or failed, since either explains what this thread's server is doing.
    if (
      !automaticEnvironment &&
      serverUpdateEnvironmentId &&
      serverUpdateState.status !== "idle" &&
      !serverUpdateFailureDismissed
    ) {
      const updateFailed = serverUpdateState.status === "failed";
      items.push({
        id: `server-version:${serverUpdateEnvironmentId}`,
        variant: updateFailed ? "error" : "default",
        group: "environment",
        icon: <ComposerServerUpdateIcon status={serverUpdateState.status} />,
        title:
          versionMismatchServerName !== null
            ? updateFailed
              ? gt`Could not update ${{ environment: versionMismatchServerName }} server`
              : gt`Updating ${{ environment: versionMismatchServerName }} server`
            : updateFailed
              ? gt`Could not update server`
              : gt`Updating server`,
        description:
          serverUpdateState.status === "failed"
            ? serverUpdateState.message
            : serverUpdateStageLabel(serverUpdateState.stage, messages),
        actions: !updateFailed ? (
          disconnectAction
        ) : !versionMismatch ||
          (versionMismatchSelfUpdate === "desktop-managed" &&
            !versionMismatchDesktopAppUpdate) ? undefined : (
          <ServerUpdateAction
            environmentId={serverUpdateEnvironmentId}
            serverLabel={versionMismatchServerLabel}
            selfUpdate={versionMismatchSelfUpdate}
            installation={versionMismatchInstallation}
            desktopAppUpdate={versionMismatchDesktopAppUpdate}
            targetVersion={versionMismatch.clientVersion}
            label={gt({ context: "verb, retries the server update" })`Retry`}
            variant="ghost"
          />
        ),
        ...(updateFailed
          ? {
              dismissLabel: gt`Dismiss update notice`,
              onDismiss: () => {
                dismissServerUpdateFailure(serverUpdateState);
                setDismissedServerUpdateState(serverUpdateState);
              },
            }
          : {}),
      });
    }
    if (autoBalanceUpdateBanner) items.push(autoBalanceUpdateBanner);
    return items;
  })() as ComposerBannerStackItem[];
}

export interface EnvironmentUnavailableNotice {
  readonly title: string;
  readonly description: ReactNode;
  readonly action: {
    readonly label: string;
    readonly disabled: boolean;
    readonly run: () => void;
  };
}

/** What a thread says about its environment while it is not connected, and the way to reconnect. */
export function useEnvironmentUnavailableNotice(
  environment: EnvironmentPresentation | null,
): EnvironmentUnavailableNotice | null {
  const gt = useGT();
  const messages = useMessages();
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled, {
    reportFailure: false,
  });
  if (environment === null) return null;
  const { connection, environmentId, label } = environment;
  const reconnect = async () => {
    // A retry does nothing while the environment is switched off.
    const result =
      environment.entry.enabled === false
        ? await setEnvironmentEnabled({ environmentId, enabled: true })
        : await retryEnvironment(environmentId);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: messages(msg("Could not reconnect environment")),
          description: thrownErrorMessage(error, messages) ?? messages(msg("Failed to reconnect.")),
        }),
      );
    }
  };
  const reconnecting = connection.phase === "connecting" || connection.phase === "reconnecting";
  const signInMissing = connection.signInMissing === true;
  return {
    title: connection.awaitingApproval
      ? gt`${{ environment: label }} is waiting to approve this device`
      : signInMissing
        ? gt`T3 Connect sign-in did not load`
        : reconnecting
          ? gt`${{ environment: label }} is reconnecting`
          : gt`${{ environment: label }} is offline`,
    description: connection.awaitingApproval ? (
      connection.error
    ) : signInMissing ? (
      gt`Reload to reconnect ${{ environment: label }}.`
    ) : (
      <ConnectionDiagnosisHeadline environment={environment} />
    ),
    action: {
      label: signInMissing ? gt`Reload` : reconnecting ? gt`Retry now` : gt`Reconnect`,
      disabled: !signInMissing && connection.phase === "connecting",
      run: () => (signInMissing ? retryClerkLoad() : void reconnect()),
    },
  };
}

/**
 * The environment once its connection has been down for a moment, until it connects again. A slow
 * first connection and a short loss stay null.
 */
export function useDownEnvironment(environmentId: EnvironmentId | null) {
  const environment = useEnvironment(environmentId);
  const [downId, setDownId] = useState<EnvironmentId | null>(null);
  const nextDownId =
    environment !== null &&
    connectionIsDown(environment.connection.phase, downId === environment.environmentId)
      ? environment.environmentId
      : null;
  if (nextDownId !== downId) setDownId(nextDownId);
  const held = useEnvironmentStateHeldFor(nextDownId, ENVIRONMENT_RECONNECT_WARNING_GRACE_MS);
  return held ? environment : null;
}
