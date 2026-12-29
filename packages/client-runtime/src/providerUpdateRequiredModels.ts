import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import { foldSearchText } from "@t3tools/shared/path";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { mSource, msg, select, part } from "gt-i18n";
import { formatConjunctionList } from "./listFormat.ts";
import type { M } from "gt-i18n";

const CLAUDE_CODE_NAME = "Claude Code";

function withV(version: string): string {
  return version.startsWith("v") ? version : `v${version}`;
}

// The stable cask lags npm; the conflicting claude-code@latest cask tracks it.
const HOMEBREW_STABLE_CASK_UPDATE_COMMAND = "brew upgrade --cask claude-code";
const HOMEBREW_LATEST_CASK_SWITCH_COMMAND =
  "brew uninstall --cask claude-code && brew install --cask claude-code@latest";

export type UpdateRequiredProvider = Pick<
  ServerProvider,
  "driver" | "updateRequiredModels" | "versionAdvisory"
>;

export type ModelPickerRailGroup = {
  readonly providerKey: string;
  readonly models: ReadonlyArray<{ readonly key: string }>;
  readonly updateRequired?: UpdateRequiredProvider;
};

export type ProviderUpdateNotice<TKey extends string = string> = {
  readonly instanceId: TKey;
  readonly text: string;
  readonly channelLags: boolean;
};

export function isModelPickerProviderUsable(
  config: Pick<ServerConfig, "managedPolicy" | "settings"> | null | undefined,
  provider: ServerProvider,
  projectId: ProjectId | null,
): boolean {
  const policy = config?.managedPolicy;
  return (
    (policy === undefined ||
      !isProviderDriverKind(provider.driver) ||
      isManagedDriverAllowed(policy, provider.driver)) &&
    (config?.settings
      ? resolveReportedProviderEnabled(config.settings, projectId, provider)
      : provider.enabled) &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    !(provider.driver === "antigravity" && provider.availability === "unavailable")
  );
}

export function mergeUpdateRequiredProviderGroups<
  TGroup extends {
    readonly providerKey: string;
    readonly updateRequired?: UpdateRequiredProvider;
  },
>(
  groups: ReadonlyArray<TGroup>,
  config: Pick<ServerConfig, "providers" | "settings" | "managedPolicy"> | null | undefined,
  projectId: ProjectId | null,
  createEmptyGroup: (provider: ServerProvider, updateRequired: UpdateRequiredProvider) => TGroup,
  includeProvider?: (provider: ServerProvider) => boolean,
): ReadonlyArray<TGroup> {
  if (!config) return groups;
  const remaining = new Map(groups.map((group) => [group.providerKey, group] as const));
  const merged: TGroup[] = [];
  for (const provider of config.providers) {
    const existing = remaining.get(provider.instanceId);
    if (existing) remaining.delete(provider.instanceId);
    const updateRequired: UpdateRequiredProvider | undefined =
      provider.updateRequiredModels?.length &&
      (includeProvider?.(provider) ?? true) &&
      isModelPickerProviderUsable(config, provider, projectId)
        ? {
            driver: provider.driver,
            updateRequiredModels: provider.updateRequiredModels,
            ...(provider.versionAdvisory ? { versionAdvisory: provider.versionAdvisory } : {}),
          }
        : undefined;
    if (existing) {
      merged.push(updateRequired ? { ...existing, updateRequired } : existing);
    } else if (updateRequired) {
      merged.push(createEmptyGroup(provider, updateRequired));
    }
  }
  for (const leftover of remaining.values()) {
    merged.push(leftover);
  }
  return merged;
}

export function gatedFavoriteUpdateRequiredModels(
  providerKey: string,
  updateRequired: UpdateRequiredProvider,
  favoriteKeys: ReadonlySet<string>,
) {
  if (favoriteKeys.size === 0) return [];
  return (updateRequired.updateRequiredModels ?? []).filter((model) =>
    favoriteKeys.has(`${providerKey}:${model.slug}`),
  );
}

export function defaultModelPickerRail<TGroup extends ModelPickerRailGroup>(
  groups: ReadonlyArray<TGroup>,
  favorites: ReadonlySet<string>,
  selectedProvider: string | null,
  hasSelectableFavorite?: (group: TGroup, favorites: ReadonlySet<string>) => boolean,
): string {
  const matchesSelectableFavorite =
    hasSelectableFavorite ??
    ((group: TGroup, favs: ReadonlySet<string>) =>
      group.models.some((model) => favs.has(model.key)));
  if (
    favorites.size > 0 &&
    groups.some(
      (group) =>
        matchesSelectableFavorite(group, favorites) ||
        (group.updateRequired !== undefined &&
          gatedFavoriteUpdateRequiredModels(group.providerKey, group.updateRequired, favorites)
            .length > 0),
    )
  ) {
    return "favorites";
  }
  return (
    groups.find((group) => group.providerKey === selectedProvider)?.providerKey ??
    groups.find((group) => group.models.length > 0)?.providerKey ??
    groups[0]?.providerKey ??
    "favorites"
  );
}

export function buildProviderUpdateNotices<TKey extends string>(
  groups: ReadonlyArray<{
    readonly providerKey: TKey;
    readonly updateRequired?: UpdateRequiredProvider;
  }>,
  rail: string,
  query: string,
  favorites: ReadonlySet<string>,
  resolve?: M,
  locale?: string,
): ReadonlyArray<ProviderUpdateNotice<TKey>> {
  const searching = query.trim().length > 0;
  return groups.flatMap(({ providerKey, updateRequired }) => {
    if (!updateRequired || (!searching && rail !== "favorites" && providerKey !== rail)) {
      return [];
    }
    const target =
      !searching && rail === "favorites"
        ? {
            ...updateRequired,
            updateRequiredModels: gatedFavoriteUpdateRequiredModels(
              providerKey,
              updateRequired,
              favorites,
            ),
          }
        : updateRequired;
    const text = formatProviderUpdateRequiredNotice(target, query, resolve, locale);
    return text
      ? [{ instanceId: providerKey, text, channelLags: providerUpdateChannelLags(target, query) }]
      : [];
  });
}

function matchingUpdateRequiredModels(provider: UpdateRequiredProvider, searchQuery: string) {
  const query = foldSearchText(searchQuery.trim());
  return (provider.updateRequiredModels ?? []).filter(
    (model) =>
      query.length === 0 ||
      foldSearchText(model.name).includes(query) ||
      foldSearchText(model.slug).includes(query),
  );
}

function highestMinVersion(models: ReadonlyArray<{ readonly minVersion: string }>): string {
  return models
    .map((model) => model.minVersion)
    .reduce((highest, version) =>
      compareSemverVersions(version, highest) > 0 ? version : highest,
    );
}

function channelLatestVersionBelow(
  provider: UpdateRequiredProvider,
  minVersion: string,
): string | null {
  const latestVersion = provider.versionAdvisory?.latestVersion;
  return latestVersion &&
    parseSemver(latestVersion) &&
    parseSemver(minVersion) &&
    compareSemverVersions(latestVersion, minVersion) < 0
    ? latestVersion
    : null;
}

/** True when the provider's own update cannot reach the version its update-required models need. */
function providerUpdateChannelLags(provider: UpdateRequiredProvider, searchQuery = ""): boolean {
  const models = matchingUpdateRequiredModels(provider, searchQuery);
  return (
    models.length > 0 && channelLatestVersionBelow(provider, highestMinVersion(models)) !== null
  );
}

function formatProviderUpdateRequiredNotice(
  provider: UpdateRequiredProvider,
  searchQuery = "",
  resolve: M = mSource,
  locale = "en",
): string | null {
  const models = matchingUpdateRequiredModels(provider, searchQuery);
  if (models.length === 0) return null;
  const minVersion = highestMinVersion(models);
  const providerName =
    provider.driver === "claudeAgent"
      ? CLAUDE_CODE_NAME
      : (PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver);
  const version = withV(minVersion);
  const names = formatConjunctionList(
    models.map((model) => model.name),
    locale,
    resolve,
  );
  const runtime = provider.driver === "codex" ? "codex" : "other";
  const latestVersion = channelLatestVersionBelow(provider, minVersion);
  if (
    latestVersion &&
    provider.driver === "claudeAgent" &&
    provider.versionAdvisory?.updateCommand === HOMEBREW_STABLE_CASK_UPDATE_COMMAND
  ) {
    return resolve(
      msg`Using ${{ names }} requires ${{ providerName }} ${{ version }} or newer, but the claude-code Homebrew cask only has ${{ latestVersion: withV(latestVersion) }}. Switch to the claude-code@latest cask: ${{ command: HOMEBREW_LATEST_CASK_SWITCH_COMMAND }}`,
    );
  }
  if (latestVersion) {
    return resolve(
      msg`${select(
        { runtime },
        {
          codex: part`Using ${{ names }} requires the Codex CLI ${{ version }} or newer, but the newest this install can update to is ${{ latestVersion: withV(latestVersion) }}. Install the Codex CLI another way or wait for a newer release.`,
          other: part`Using ${{ names }} requires ${{ providerName }} ${{ version }} or newer, but the newest this install can update to is ${{ latestVersion: withV(latestVersion) }}. Install ${{ providerName }} another way or wait for a newer release.`,
        },
      )}`,
    );
  }
  return resolve(
    msg`${select(
      { runtime },
      {
        codex: part`Update the Codex CLI to ${{ version }} or newer to use ${{ names }}.`,
        other: part`Update ${{ providerName }} to ${{ version }} or newer to use ${{ names }}.`,
      },
    )}`,
  );
}
