import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { mSource, msg, type M } from "gt-i18n";

import type { RelayEnvironmentDiscoveryState } from "./discovery.ts";

const DEFAULT_SHORT_ID_LENGTH = 8;

export type AccountEnvironmentAvailability = "online" | "offline" | "checking" | "unavailable";

export interface AccountEnvironmentPresentation {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly shortId: string;
  readonly availability: AccountEnvironmentAvailability;
  readonly availabilityLabel: string;
  readonly isCurrentDevice: boolean;
  readonly currentDeviceLabel: string | null;
  readonly idLabel: string;
  readonly linkedAtLabel: string;
  readonly endpointLabel: string;
  /** Short disambiguation line, e.g. `Online · This device · ID 4f2b8a1c`. */
  readonly summaryLabel: string;
  /** Secondary registration details, e.g. `Linked Dec 30, 2026 · Managed tunnel`. */
  readonly metadataLabel: string;
}

/**
 * Resolves a registered account environment's availability from discovery state.
 * Never reports a server as offline when the client itself is offline or status lookup failed.
 */
export function resolveAccountEnvironmentAvailability(
  discovery: RelayEnvironmentDiscoveryState,
  environmentId: EnvironmentId,
): AccountEnvironmentAvailability {
  const entry = discovery.environments.get(environmentId);
  if (entry !== undefined) {
    switch (entry.availability) {
      case "online":
        return "online";
      case "offline":
        return "offline";
      case "checking":
        return "checking";
      case "error":
        return "unavailable";
    }
  }
  if (discovery.offline || Option.isSome(discovery.error)) {
    return "unavailable";
  }
  if (discovery.refreshing || !discovery.listed) {
    return "checking";
  }
  return "unavailable";
}

/**
 * Formats a short, collision-free prefix of `environmentId` against sibling registrations.
 * Keeps IDs <= 8 chars intact, uses 8 chars for distinct UUIDs, and extends past collisions.
 */
export function shortEnvironmentId(
  environmentId: string,
  peerEnvironmentIds: ReadonlyArray<string> = [],
): string {
  const id = environmentId.trim();
  if (id.length <= DEFAULT_SHORT_ID_LENGTH) {
    return id;
  }
  const peers: string[] = [];
  for (const peer of peerEnvironmentIds) {
    const trimmed = peer.trim();
    if (trimmed.length > 0 && trimmed !== id) {
      peers.push(trimmed);
    }
  }
  let length = DEFAULT_SHORT_ID_LENGTH;
  while (length < id.length) {
    const candidate = id.slice(0, length);
    const collides = peers.some((peer) => peer.startsWith(candidate));
    if (!collides && !candidate.endsWith("-")) {
      return candidate;
    }
    length += 1;
  }
  return id;
}

function accountEnvironmentAvailabilityLabel(
  availability: AccountEnvironmentAvailability,
  resolve: M = mSource,
): string {
  switch (availability) {
    case "online":
      return resolve(msg({ context: "connection status" })`Online`);
    case "offline":
      return resolve(msg({ context: "connection status" })`Offline`);
    case "checking":
      return resolve(msg("Checking…"));
    case "unavailable":
      return resolve(msg("Status unknown"));
  }
}

function accountEnvironmentLinkedAtLabel(
  value: string,
  locale: string | undefined,
  resolve: M = mSource,
): string {
  const linkedAt = DateTime.make(value);
  return Option.isNone(linkedAt)
    ? resolve(msg("Link date unavailable"))
    : resolve(
        msg`Linked ${{ date: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(DateTime.toEpochMillis(linkedAt.value)) }}`,
      );
}

function accountEnvironmentEndpointLabel(
  environment: RelayClientEnvironmentRecord,
  resolve: M = mSource,
): string {
  return environment.endpoint.providerKind === "cloudflare_tunnel"
    ? resolve(msg("Managed tunnel"))
    : resolve(msg("Activity publishing only"));
}

export function presentAccountEnvironment(
  input: {
    readonly environment: RelayClientEnvironmentRecord;
    readonly peerEnvironmentIds?: ReadonlyArray<string>;
    readonly discovery: RelayEnvironmentDiscoveryState;
    readonly isCurrentDevice?: boolean;
    readonly locale?: string | undefined;
  },
  resolve: M = mSource,
): AccountEnvironmentPresentation {
  const { environment, discovery } = input;
  const isCurrentDevice = input.isCurrentDevice === true;
  const shortId = shortEnvironmentId(environment.environmentId, input.peerEnvironmentIds);
  const availability = resolveAccountEnvironmentAvailability(discovery, environment.environmentId);
  const availabilityLabel = accountEnvironmentAvailabilityLabel(availability, resolve);
  const currentDeviceLabel = isCurrentDevice ? resolve(msg("This device")) : null;
  const idLabel = resolve(msg`ID ${{ id: shortId }}`);
  const linkedAtLabel = accountEnvironmentLinkedAtLabel(
    environment.linkedAt,
    input.locale,
    resolve,
  );
  const endpointLabel = accountEnvironmentEndpointLabel(environment, resolve);
  const summaryParts = [
    availabilityLabel,
    ...(currentDeviceLabel === null ? [] : [currentDeviceLabel]),
    idLabel,
  ];
  return {
    environmentId: environment.environmentId,
    label: environment.label,
    shortId,
    availability,
    availabilityLabel,
    isCurrentDevice,
    currentDeviceLabel,
    idLabel,
    linkedAtLabel,
    endpointLabel,
    summaryLabel: summaryParts.join(" · "),
    metadataLabel: `${linkedAtLabel} · ${endpointLabel}`,
  };
}

/** Disambiguated title for native action sheets before confirming deregistration. */
export function accountEnvironmentActionTitle(
  presentation: Pick<AccountEnvironmentPresentation, "label" | "summaryLabel">,
): string {
  return `${presentation.label} (${presentation.summaryLabel})`;
}

/** Confirmation message naming status, device role, and short ID before revoking a host. */
export function accountEnvironmentDeregisterMessage(
  presentation: Pick<AccountEnvironmentPresentation, "label" | "summaryLabel" | "isCurrentDevice">,
  resolve: M = mSource,
): string {
  if (presentation.isCurrentDevice) {
    return resolve(
      msg`“${{ environment: presentation.label }}” (${{ details: presentation.summaryLabel }}) is running on this device and will be removed from this account. ${{ product: "T3 Connect" }} access will be revoked, any managed tunnel will be removed, and a host space will become available. Local connections on your devices are not changed.`,
    );
  }
  return resolve(
    msg`“${{ environment: presentation.label }}” (${{ details: presentation.summaryLabel }}) will be removed from this account. ${{ product: "T3 Connect" }} access will be revoked, any managed tunnel will be removed, and a host space will become available. Local connections on your devices are not changed.`,
  );
}
