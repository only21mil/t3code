import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type EnvironmentId as EnvironmentIdType,
  type ProjectId as ProjectIdType,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";

export function scopeProjectRef(
  environmentId: EnvironmentIdType,
  projectId: ProjectIdType,
): ScopedProjectRef {
  return { environmentId, projectId };
}

export function scopeThreadRef(
  environmentId: EnvironmentIdType,
  threadId: ThreadId,
): ScopedThreadRef {
  return { environmentId, threadId };
}

function scopedRefKey(ref: ScopedProjectRef | ScopedThreadRef): string {
  const localId = "projectId" in ref ? ref.projectId : ref.threadId;
  return `${ref.environmentId}:${localId}`;
}

export function scopedProjectKey(ref: ScopedProjectRef): string {
  return scopedRefKey(ref);
}

export function scopedThreadKey(ref: ScopedThreadRef): string {
  return scopedRefKey(ref);
}

// Builds the key set on the first lookup so a thread list nobody queries costs nothing.
export function lazyScopedThreadKeySet(refs: ReadonlyArray<ScopedThreadRef>): {
  readonly has: (key: string) => boolean;
} {
  let keys: Set<string> | undefined;
  return { has: (key) => (keys ??= new Set(refs.map(scopedThreadKey))).has(key) };
}

function parseScopedKey(key: string): { environmentId: EnvironmentIdType; localId: string } | null {
  const separatorIndex = key.indexOf(":");
  if (separatorIndex <= 0 || separatorIndex >= key.length - 1) {
    return null;
  }
  return {
    environmentId: EnvironmentId.make(key.slice(0, separatorIndex)),
    localId: key.slice(separatorIndex + 1),
  };
}

export function parseScopedProjectKey(key: string): ScopedProjectRef | null {
  const parsed = parseScopedKey(key);
  if (!parsed) {
    return null;
  }
  return {
    environmentId: parsed.environmentId,
    projectId: ProjectId.make(parsed.localId),
  };
}

export function parseScopedThreadKey(key: string): ScopedThreadRef | null {
  const parsed = parseScopedKey(key);
  if (!parsed) {
    return null;
  }
  return {
    environmentId: parsed.environmentId,
    threadId: ThreadId.make(parsed.localId),
  };
}

/** Canonical environment ID order for query and subscription keys, independent of UI pin order. */
export function sortEnvironmentIds<Id extends string>(
  environmentIds: ReadonlyArray<Id>,
): Array<Id> {
  return [...environmentIds].sort((left, right) => left.localeCompare(right));
}

/** Canonical target order by `environmentId` for merged queries, independent of UI pin order. */
export function sortByEnvironmentId<Target extends { readonly environmentId: string }>(
  targets: ReadonlyArray<Target>,
): Array<Target> {
  return [...targets].sort((left, right) => left.environmentId.localeCompare(right.environmentId));
}

export function canonicalEnvironmentIdsKey(environmentIds: ReadonlyArray<string>): string {
  return JSON.stringify(sortEnvironmentIds(environmentIds));
}
