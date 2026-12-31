import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AccountEnvironmentAvailability,
  type Discovery,
  presentAccountEnvironment,
  relayFailureReason,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { ServerIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import {
  deregisterManagedRelayEnvironmentCommand,
  useManagedRelayEnvironments,
  useManagedRelayHostRequests,
  useManagedTunnelUsage,
} from "../../cloud/managedRelayState";
import { useIsClientHostEnvironment } from "../../state/clientHostEnvironment";
import { useRelayEnvironmentDiscovery } from "../../state/environments";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { T3ConnectHostRequests } from "../cloud/HostRequests";
import { T3CHAT_SUBSCRIPTION_URL, TunnelUsageMeter, tunnelUpgradeCopy } from "../cloud/TunnelUsage";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";
import {
  ClerkUserProfilePage,
  ClerkUserProfileRefreshButton,
  ClerkUserProfileRow,
} from "./ClerkUserProfilePage";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useT3ChatLink } from "./useT3ChatLink";

function T3ConnectAvailabilityBadge(props: {
  readonly availability: AccountEnvironmentAvailability;
  readonly label: string;
}) {
  switch (props.availability) {
    case "online":
      return (
        <Badge variant="success" size="sm">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
          {props.label}
        </Badge>
      );
    case "checking":
      return (
        <Badge variant="warning" size="sm">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
          {props.label}
        </Badge>
      );
    case "offline":
      return (
        <Badge variant="outline" size="sm">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-muted-foreground/50" />
          {props.label}
        </Badge>
      );
    case "unavailable":
      return (
        <Badge variant="outline" size="sm">
          {props.label}
        </Badge>
      );
  }
}

function T3ConnectEnvironmentRow(props: {
  readonly environment: RelayClientEnvironmentRecord;
  readonly peerEnvironmentIds: ReadonlyArray<string>;
  readonly discovery: Discovery.RelayEnvironmentDiscoveryState;
  readonly confirmationOpen: boolean;
  readonly mutationPending: boolean;
  readonly onConfirmationChange: (open: boolean) => void;
  readonly onDeregister: (environment: RelayClientEnvironmentRecord) => void;
}) {
  const { environment } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const isCurrentDevice = useIsClientHostEnvironment(environment.environmentId);
  const presentation = presentAccountEnvironment(
    {
      environment,
      peerEnvironmentIds: props.peerEnvironmentIds,
      discovery: props.discovery,
      isCurrentDevice,
      locale,
    },
    m,
  );
  return (
    <ClerkUserProfileRow icon={<ServerIcon className="size-4" />}>
      <Collapsible open={props.confirmationOpen} onOpenChange={props.onConfirmationChange}>
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 dir="auto" className="truncate text-sm leading-4.5 font-medium text-foreground">
                {environment.label}
              </h3>
              <T3ConnectAvailabilityBadge
                availability={presentation.availability}
                label={presentation.availabilityLabel}
              />
              {presentation.currentDeviceLabel ? (
                <Badge variant="info" size="sm">
                  {presentation.currentDeviceLabel}
                </Badge>
              ) : null}
            </div>
            <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs leading-4.5 text-muted-foreground">
              <SharedTooltipTrigger
                render={<span className="font-mono text-2xs" />}
                label={environment.environmentId}
              >
                {presentation.idLabel}
              </SharedTooltipTrigger>
              <span aria-hidden="true">·</span>
              <span>{presentation.metadataLabel}</span>
            </p>
          </div>
          <CollapsibleTrigger
            render={
              <Button size="sm" variant="destructive-outline" disabled={props.mutationPending}>
                <T>Deregister</T>
              </Button>
            }
          />
        </div>

        <CollapsiblePanel>
          <div className="pt-3">
            <div
              className="rounded-lg border border-input bg-muted/32 px-5 py-4 shadow-xs/5"
              role="group"
              aria-label={gt`Confirm deregistration of ${{ environment: environment.label }}`}
            >
              <h4 className="text-sm leading-4.5 font-semibold text-foreground">
                <T>Deregister server</T>
              </h4>
              <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
                <T>
                  “<Var>{environment.label}</Var>” will be removed from this account.
                </T>
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs leading-4.5 text-muted-foreground">
                <T3ConnectAvailabilityBadge
                  availability={presentation.availability}
                  label={presentation.availabilityLabel}
                />
                {presentation.currentDeviceLabel ? (
                  <Badge variant="info" size="sm">
                    {presentation.currentDeviceLabel}
                  </Badge>
                ) : null}
                <SharedTooltipTrigger
                  render={<span className="font-mono text-2xs" />}
                  label={environment.environmentId}
                >
                  {presentation.idLabel}
                </SharedTooltipTrigger>
              </div>
              {presentation.isCurrentDevice ? (
                <p className="mt-2 text-xs leading-4.5 font-medium text-foreground">
                  <T>This is the server running on this device.</T>
                </p>
              ) : null}
              <p className="mt-4 max-w-xl text-xs leading-4.5 text-muted-foreground">
                <T>
                  T3 Connect access will be revoked, any managed tunnel will be removed, and a host
                  space will become available. Local connections on your devices are not changed.
                </T>
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={props.mutationPending}
                  onClick={() => props.onConfirmationChange(false)}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={props.mutationPending}
                  onClick={() => props.onDeregister(environment)}
                >
                  {props.mutationPending ? gt`Deregistering…` : gt`Deregister`}
                </Button>
              </div>
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </ClerkUserProfileRow>
  );
}

function T3ConnectTunnelUsage() {
  const usage = useManagedTunnelUsage();
  const t3Chat = useT3ChatLink();
  const gt = useGT();
  const m = useMessages();
  if (usage.used === null || usage.limit === null) return null;
  return (
    <div className="border-t py-4">
      <TunnelUsageMeter used={usage.used} limit={usage.limit} />
      {usage.upgrade ? (
        <p className="mt-2 text-xs leading-4.5 text-muted-foreground">
          {usage.upgrade === "link" && t3Chat.linkUrl ? (
            <T>
              Confirm on{" "}
              <a
                className="underline"
                href={t3Chat.linkUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                t3.chat
              </a>
              , then select Refresh.
            </T>
          ) : (
            <>
              {tunnelUpgradeCopy(usage.upgrade, m)}{" "}
              {usage.upgrade === "link" ? (
                <InlineButton disabled={t3Chat.pending !== null} onClick={() => void t3Chat.link()}>
                  {t3Chat.pending === "link" ? gt`Opening…` : gt`Link T3 Chat`}
                </InlineButton>
              ) : (
                <a
                  className="underline"
                  href={T3CHAT_SUBSCRIPTION_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <T>Upgrade on T3 Chat</T>
                </a>
              )}
            </>
          )}
        </p>
      ) : null}
    </div>
  );
}

export function T3ConnectUserProfilePage() {
  const m = useMessages();
  const environmentsState = useManagedRelayEnvironments();
  const discovery = useRelayEnvironmentDiscovery();
  const gt = useGT();
  const deregisterEnvironment = useAtomCommand(deregisterManagedRelayEnvironmentCommand, {
    reportFailure: false,
  });
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const [deregisteringEnvironmentId, setDeregisteringEnvironmentId] =
    useState<EnvironmentId | null>(null);
  // The link the user saw. A machine linked again meanwhile closes its confirmation.
  const [confirming, setConfirming] = useState<RelayClientEnvironmentRecord | null>(null);
  const mutationPendingRef = useRef(false);
  const [removedEnvironments, setRemovedEnvironments] = useState<{
    readonly accountId: string | null;
    readonly linkedAtById: ReadonlyMap<EnvironmentId, string>;
  }>({ accountId: null, linkedAtById: new Map() });

  const refreshDiscoveryOnOpen = useEffectEvent(() => {
    void refreshDiscovery();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes relay availability when the T3 Connect account page opens for a signed-in account
  useEffect(() => {
    if (!environmentsState.accountId) return;
    refreshDiscoveryOnOpen();
  }, [environmentsState.accountId]);

  const handleDeregister = async (environment: RelayClientEnvironmentRecord) => {
    const accountId = environmentsState.accountId;
    if (!accountId || mutationPendingRef.current) return;

    mutationPendingRef.current = true;
    setDeregisteringEnvironmentId(environment.environmentId);
    const result = await deregisterEnvironment({
      accountId,
      environmentId: environment.environmentId,
      linkedAt: environment.linkedAt,
    });
    mutationPendingRef.current = false;
    setDeregisteringEnvironmentId(null);
    setConfirming(null);
    // Also after a failure: the relay may have removed it first, or another device did.
    environmentsState.refresh();
    void refreshRelayEnvironments();

    if (result._tag === "Success") {
      setRemovedEnvironments((current) => {
        const linkedAtById = new Map(current.accountId === accountId ? current.linkedAtById : []);
        linkedAtById.set(environment.environmentId, environment.linkedAt);
        return { accountId, linkedAtById };
      });
      toastManager.add({
        type: "success",
        title: gt`Server deregistered`,
        description: gt`T3 Connect access was revoked and a host space is now available.`,
      });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;

    const cause = squashAtomCommandFailure(result);
    const message = thrownErrorMessage(cause, m) ?? gt`Could not deregister the server.`;
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not deregister environment", {
      environmentId: environment.environmentId,
      message,
      traceId,
      cause,
    });
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not deregister server`,
        description: relayFailureReason(cause, m) ?? message,
        ...(traceId
          ? {
              actionProps: {
                children: gt`Copy trace ID`,
                onClick: () => void navigator.clipboard?.writeText(traceId),
              },
              actionVariant: "outline",
            }
          : {}),
        data: { hideCopyButton: true },
      }),
    );
  };

  const removedEnvironmentLinkedAt =
    removedEnvironments.accountId === environmentsState.accountId
      ? removedEnvironments.linkedAtById
      : new Map<EnvironmentId, string>();
  const environments = (environmentsState.data ?? []).filter(
    (environment) =>
      removedEnvironmentLinkedAt.get(environment.environmentId) !== environment.linkedAt,
  );
  const peerEnvironmentIds = environments.map((environment) => environment.environmentId);
  const usage = useManagedTunnelUsage();
  const hostRequests = useManagedRelayHostRequests();
  const refreshAll = () => {
    usage.refresh();
    hostRequests.refresh();
    void refreshDiscovery();
  };
  const isInitialLoad =
    !environmentsState.accountId || (environmentsState.data === null && !environmentsState.error);

  return (
    <ClerkUserProfilePage
      title="T3 Connect"
      description={gt`Environments registered to your account. Connections on this device are managed in Settings.`}
      action={
        <ClerkUserProfileRefreshButton
          disabled={deregisteringEnvironmentId !== null}
          isPending={environmentsState.isPending || discovery.refreshing}
          onClick={refreshAll}
        />
      }
    >
      <div>
        <T3ConnectHostRequests />
        <T3ConnectTunnelUsage />
        {environmentsState.error ? (
          <div className="mb-4 border-t border-destructive/35 py-3 text-xs" role="alert">
            <p className="font-medium text-destructive-foreground">
              <T>Could not load T3 Connect environments</T>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">{environmentsState.error}</p>
          </div>
        ) : null}

        {isInitialLoad ? (
          <p className="border-t py-4 text-xs text-muted-foreground" role="status">
            <T>Loading environments…</T>
          </p>
        ) : environments.length > 0 ? (
          <ul className="border-t">
            {environments.map((environment) => (
              <T3ConnectEnvironmentRow
                key={environment.environmentId}
                environment={environment}
                peerEnvironmentIds={peerEnvironmentIds}
                discovery={discovery}
                confirmationOpen={
                  confirming?.environmentId === environment.environmentId &&
                  confirming.linkedAt === environment.linkedAt
                }
                mutationPending={deregisteringEnvironmentId !== null}
                onConfirmationChange={(open) => setConfirming(open ? environment : null)}
                onDeregister={(selected) => void handleDeregister(selected)}
              />
            ))}
          </ul>
        ) : environmentsState.error ? null : (
          <div className="border-t">
            <Empty size="compact">
              <EmptyMedia variant="icon">
                <ServerIcon />
              </EmptyMedia>
              <EmptyHeader>
                <EmptyTitle>
                  <T>No T3 Connect environments</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>
                    Link an environment from its local Settings to make it available through T3
                    Connect.
                  </T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        )}
      </div>
    </ClerkUserProfilePage>
  );
}
