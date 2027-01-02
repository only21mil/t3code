import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { expectsPrimaryEnvironment } from "~/state/shell";

import {
  hasAnyLegacyPullRequestReviewDraft,
  resolveSoleEnvironmentId,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";

const soleEnvironmentIdAtom = Atom.make((get): EnvironmentId | null =>
  resolveSoleEnvironmentId(get(environmentCatalog.catalogValueAtom), expectsPrimaryEnvironment()),
).pipe(Atom.withLabel("web-sole-environment-id"));

/**
 * Moves 4-part review drafts from before environment scoping into the sole server automatically.
 * Multi-server clients leave them unassigned so a user picks the right server explicitly.
 */
export function startLegacyPullRequestReviewDraftMigration(): () => void {
  const migrateIfSole = () => {
    const soleEnvironmentId = appAtomRegistry.get(soleEnvironmentIdAtom);
    if (soleEnvironmentId === null) return;
    if (!hasAnyLegacyPullRequestReviewDraft(usePullRequestReviewStore.getState())) return;
    usePullRequestReviewStore.getState().adoptLegacyDraftsForEnvironment(soleEnvironmentId);
  };
  const unsubscribes = [
    appAtomRegistry.subscribe(soleEnvironmentIdAtom, migrateIfSole),
    usePullRequestReviewStore.subscribe(migrateIfSole),
  ];
  migrateIfSole();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
