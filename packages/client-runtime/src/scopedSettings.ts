import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isNullableProjectSettingsOverride,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { resolvePastedPath } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Equal from "effect/Equal";

import { projectWorktreeCleanupOverride } from "./worktreeCleanupSettings.ts";

/** Decodes a pasted path using a POSIX OS only when every target environment is Linux or macOS. */
export function resolveScopedPastedPath(
  previous: string,
  next: string,
  environments: readonly {
    readonly serverConfig: {
      readonly environment: { readonly platform: { readonly os: string } };
    } | null;
  }[],
): string {
  const allPosix =
    environments.length > 0 &&
    environments.every(({ serverConfig }) => {
      const os = serverConfig?.environment.platform.os;
      return os === "linux" || os === "darwin";
    });
  const os = allPosix ? environments[0]?.serverConfig?.environment.platform.os : "unknown";
  return resolvePastedPath(previous, next, os);
}

const MODEL_SELECTION_KEYS: ReadonlySet<string> = new Set<ProjectScopedServerSettingKey>([
  "defaultModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "textGenerationModelSelection",
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A project's overrides with `patch` applied. Overrides store whole objects, so a patch of some
 * fields is completed from what the project uses now.
 */
export function patchProjectOverrides(
  settings: ServerSettings,
  projectId: ProjectId,
  patch: ServerSettingsPatch,
): ProjectSettingsOverrides {
  const effective = resolveProjectSettings(settings, projectId).settings;
  const next: Record<string, unknown> = { ...settings.projectSettingsOverrides[projectId] };
  for (const [key, value] of Object.entries<unknown>(patch)) {
    if (key === "worktreeCleanup" && patch.worktreeCleanup != null) {
      next[key] = projectWorktreeCleanupOverride(settings, projectId, patch.worktreeCleanup);
      continue;
    }
    // Inherit sends null; remove overrides whose keys cannot store null.
    if (
      value === null &&
      !isNullableProjectSettingsOverride(key as ProjectScopedServerSettingKey)
    ) {
      delete next[key];
      continue;
    }
    const base: unknown = effective[key as keyof ServerSettings];
    if (!isPlainObject(value) || !isPlainObject(base)) {
      next[key] = value;
      continue;
    }
    // A new model must not inherit the previous model's options.
    next[key] =
      MODEL_SELECTION_KEYS.has(key) && (value.instanceId !== undefined || value.model !== undefined)
        ? { instanceId: base.instanceId, model: base.model, ...value }
        : { ...base, ...value };
  }
  return next as ProjectSettingsOverrides;
}

export function scopedSettingsAreMixed(
  targets: readonly { readonly settings: ServerSettings }[],
  keys: readonly (keyof ServerSettings)[],
): boolean {
  const first = targets[0];
  return (
    first !== undefined &&
    targets.some((candidate) =>
      keys.some((key) => !Equal.equals(first.settings[key], candidate.settings[key])),
    )
  );
}
