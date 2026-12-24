import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import {
  normalizeSelectionOptions,
  visibleDefaultModelSelection,
  visibleModels,
} from "@t3tools/shared/model";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";

export type ScheduledTaskModelSource = {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
};

/** A saved selection can name a model by an alias, such as Antigravity's default. */
function findModel(provider: ServerProvider, model: string) {
  return (
    provider.models.find((candidate) => candidate.slug === model) ??
    provider.models.find((candidate) => candidate.aliases?.includes(model))
  );
}

/**
 * The model a new scheduled task starts on: the project's default, then the environment's, then
 * the first model the picker lists (its default first). Each must be one the task can run.
 */
export function scheduledTaskDefaultModel(
  source: ScheduledTaskModelSource | null,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
): ModelSelection | null {
  if (!source) return null;
  const { settings, providers, managedPolicy } = source;
  const projectId = project?.id ?? null;
  const runnable = (provider: ServerProvider) =>
    (!isProviderDriverKind(provider.driver) ||
      isManagedDriverAllowed(managedPolicy, provider.driver)) &&
    resolveReportedProviderEnabled(settings, projectId, provider) &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    provider.availability !== "unavailable";

  const configured = resolveProjectSettings(settings, projectId, project).settings
    .defaultModelSelection;
  for (const selection of [configured, settings.defaultModelSelection]) {
    if (!selection) continue;
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    if (!provider || !runnable(provider)) continue;
    const model = findModel(provider, selection.model);
    if (model?.isLegacy || (!model && provider.driver === "antigravity")) continue;
    const visible = visibleDefaultModelSelection(
      selection,
      provider,
      settings.providerModelPreferences?.[provider.instanceId],
    );
    if (!visible) continue;
    return normalizeSelectionOptions(
      visible,
      provider.driver,
      findModel(provider, visible.model)?.capabilities,
    );
  }

  const listed = providers.filter(runnable).flatMap((provider) =>
    visibleModels(provider, settings.providerModelPreferences?.[provider.instanceId])
      .filter((model) => !model.isLegacy)
      .map((model) => ({ instanceId: provider.instanceId, model })),
  );
  const fallback = listed.find(({ model }) => model.isDefault) ?? listed[0];
  return fallback ? { instanceId: fallback.instanceId, model: fallback.model.slug } : null;
}
