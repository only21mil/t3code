import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsResult, VcsRef as ContractVcsRef } from "@t3tools/contracts/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";

export interface VcsRefTarget {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly query?: string | null;
}

export type VcsRef = ContractVcsRef;

export const INITIAL_BRANCH_REF_CURSORS: ReadonlyArray<number | undefined> = [undefined];

export function nextBranchRefCursors(
  current: { readonly key: string | null; readonly cursors: ReadonlyArray<number | undefined> },
  key: string | null,
  cursor: number | null,
) {
  const cursors = current.key === key ? current.cursors : INITIAL_BRANCH_REF_CURSORS;
  return key === null || cursor === null || cursors.includes(cursor)
    ? { key, cursors }
    : { key, cursors: [...cursors, cursor] };
}

export function mergeBranchRefPages(pages: ReadonlyArray<VcsListRefsResult>) {
  const refs = new Map<string, VcsRef>();
  for (const page of pages) {
    for (const ref of page.refs) {
      const previous = refs.get(ref.name);
      // Older servers can return both refs for a short name that checks out the local branch.
      if (!ref.isRemote || previous === undefined || previous.isRemote) {
        refs.set(ref.name, ref);
      }
    }
  }
  return [...refs.values()];
}

export function summarizeBranchRefPages<E>(
  results: ReadonlyArray<AsyncResult.AsyncResult<VcsListRefsResult, E>>,
  cursors?: ReadonlyArray<number | undefined>,
) {
  const pages = results.flatMap((result) => {
    const page = AsyncResult.getOrElse(result, () => null);
    return page === null ? [] : [page];
  });
  const pending = results.some(
    (result) => result._tag === "Initial" || (result._tag === "Failure" && result.waiting),
  );
  const failedIndex = results.findIndex((result) => result._tag === "Failure" && !result.waiting);
  const failed = failedIndex === -1 ? null : results[failedIndex];
  const next =
    !pending && failedIndex === -1 && pages.length === results.length
      ? (pages.at(-1)?.nextCursor ?? null)
      : null;
  return {
    branches: mergeBranchRefPages(pages),
    loaded: pages.length > 0,
    loading: results.length > 0 && pages.length === 0 && pending && failedIndex === -1,
    loadingMore: pages.length > 0 && pending,
    nextCursor: next !== null && cursors?.includes(next) ? null : next,
    failedCursorIndex: failedIndex === -1 ? null : failedIndex,
    errorCause: failed?._tag === "Failure" ? failed.cause : null,
  };
}

/**
 * The base a New worktree thread gets without the user picking one. Only a listed ref qualifies:
 * during a clone the status names an unborn HEAD that no ref backs.
 */
export function resolveDefaultWorktreeBaseBranch(
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault" | "current">>,
): string | null {
  return (refs.find((ref) => ref.isDefault) ?? refs.find((ref) => ref.current))?.name ?? null;
}
