/** Canonical order for environment ids at query and subscription boundaries. */
export function sortEnvironmentIds<Id extends string>(
  environmentIds: ReadonlyArray<Id>,
): Array<Id> {
  return [...environmentIds].sort((left, right) => left.localeCompare(right));
}

/** Canonical order for environment-scoped targets so UI presentation order never churns query keys. */
export function sortByEnvironmentId<Target extends { readonly environmentId: string }>(
  targets: ReadonlyArray<Target>,
): Array<Target> {
  return [...targets].sort((left, right) => left.environmentId.localeCompare(right.environmentId));
}

/** Canonical JSON key for a set of environment ids, independent of presentation order. */
export function canonicalEnvironmentIdsKey(environmentIds: Iterable<string>): string {
  return JSON.stringify(sortEnvironmentIds(Array.from(new Set(environmentIds))));
}
