import type { PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

type DiffAsyncResult = AsyncResult.AsyncResult<PullRequestDiffResult, unknown>;
type DiffSuccess = AsyncResult.Success<PullRequestDiffResult, unknown>;

export interface PullRequestDiffPage {
  readonly cursor: string | null;
  readonly result: PullRequestDiffResult;
}

export interface PullRequestDiffContinuationPage {
  readonly cursor: string;
  readonly result: DiffAsyncResult;
}

export interface PullRequestDiffPaginationState {
  readonly key: string;
  readonly cursor: string | null;
  readonly pages: ReadonlyArray<PullRequestDiffPage>;
  readonly firstPageResult: DiffSuccess | undefined;
  readonly reloadedFrom: AsyncResult.AsyncResult<unknown, unknown> | undefined;
  readonly staleContinuations: boolean;
}

const NO_PAGES: ReadonlyArray<PullRequestDiffPage> = [];

/** Pairs each settled continuation with the settled page one it was loaded alongside. */
const continuationFirstPage = new WeakMap<DiffSuccess, DiffSuccess>();

export function initialPullRequestDiffPaginationState(key: string): PullRequestDiffPaginationState {
  return {
    key,
    cursor: null,
    pages: NO_PAGES,
    firstPageResult: undefined,
    reloadedFrom: undefined,
    staleContinuations: false,
  };
}

function samePullRequestDiffResult(
  previous: PullRequestDiffResult | undefined,
  next: PullRequestDiffResult,
): boolean {
  if (previous === next) return true;
  if (
    previous === undefined ||
    previous.patch !== next.patch ||
    previous.truncated !== next.truncated ||
    previous.nextCursor !== next.nextCursor ||
    previous.withheldFilesReadable !== next.withheldFilesReadable
  ) {
    return false;
  }
  const left = previous.omittedFileStats ?? [];
  const right = next.omittedFileStats ?? [];
  return (
    left.length === right.length &&
    left.every((a, i) => {
      const b = right[i]!;
      return a.path === b.path && a.additions === b.additions && a.deletions === b.deletions;
    })
  );
}

/** A changed page invalidates later cursors, which belong to the previous patch. */
export function retainPullRequestDiffPage(
  pages: ReadonlyArray<PullRequestDiffPage>,
  cursor: string | null,
  result: PullRequestDiffResult,
): ReadonlyArray<PullRequestDiffPage> {
  const index = pages.findIndex((page) => page.cursor === cursor);
  if (index === -1) return [...pages, { cursor, result }];
  if (samePullRequestDiffResult(pages[index]?.result, result)) return pages;
  return [...pages.slice(0, index), { cursor, result }];
}

function settledSuccess(result: DiffAsyncResult): DiffSuccess | null {
  return result._tag === "Success" && !result.waiting ? result : null;
}

export function isPullRequestDiffContinuationStale(
  firstPage: DiffAsyncResult,
  cachedContinuation: DiffAsyncResult | null,
  staleContinuations: boolean,
): boolean {
  if (cachedContinuation === null) return false;
  // An idle TTL keeps an old-head continuation fiber running after reload or unmount.
  if (cachedContinuation.waiting) return true;
  if (cachedContinuation._tag === "Initial") return false;
  if (cachedContinuation._tag === "Failure" || staleContinuations) return true;
  const settledFirst = settledSuccess(firstPage);
  return settledFirst === null || continuationFirstPage.get(cachedContinuation) !== settledFirst;
}

function peekValidCachedAtom<A>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<A>): A | null {
  let target: Atom.Atom<unknown> = atom;
  while (target.initialValueTarget !== undefined) target = target.initialValueTarget;
  const node = registry.getNodes().get(target);
  if (node !== undefined) {
    // Stale nodes already dropped their lifetime and will rebuild on the next read.
    return node.currentState() === "valid"
      ? (Option.getOrNull(node.valueOption()) as A | null)
      : null;
  }
  return registry.has(atom) ? registry.get(atom) : null;
}

export function refreshStalePullRequestDiffContinuation(
  registry: AtomRegistry.AtomRegistry,
  firstPage: DiffAsyncResult,
  nextPageAtom: Atom.Atom<DiffAsyncResult>,
  staleContinuations: boolean,
): boolean {
  const cached = peekValidCachedAtom(registry, nextPageAtom);
  if (!isPullRequestDiffContinuationStale(firstPage, cached, staleContinuations)) return false;
  registry.refresh(nextPageAtom);
  return true;
}

export interface ReconcilePullRequestDiffPaginationInput {
  readonly key: string;
  readonly firstPage: DiffAsyncResult;
  readonly currentPage: DiffAsyncResult;
  readonly intermediatePages?: ReadonlyArray<PullRequestDiffContinuationPage>;
}

export interface ReconciledPullRequestDiffPagination {
  readonly state: PullRequestDiffPaginationState;
  readonly changed: boolean;
  readonly nextCursor: string | null;
  readonly reloadStarting: boolean;
}

/**
 * Keeps loaded diff pages on one head revision: waiting continuations are ignored and any settled
 * change or stale continuation restarts from page one while marking later cursors stale.
 */
export function reconcilePullRequestDiffPagination(
  state: PullRequestDiffPaginationState,
  input: ReconcilePullRequestDiffPaginationInput,
): ReconciledPullRequestDiffPagination {
  const base = state.key === input.key ? state : initialPullRequestDiffPaginationState(input.key);
  const { pages: stored, cursor, firstPageResult: previousFirstPage, reloadedFrom } = base;
  const settledFirst = settledSuccess(input.firstPage);
  const firstPageValue = settledFirst?.value ?? null;
  const settledCurrent = cursor === null ? settledFirst : settledSuccess(input.currentPage);
  // Past page one only a settled read counts; a refetch still holds the page an older head gave.
  const pageData =
    cursor === null
      ? AsyncResult.getOrElse(input.currentPage, () => null)
      : (settledCurrent?.value ?? null);

  const storedAt = (c: string | null) => stored.find((p) => p.cursor === c)?.result;
  const firstPageRefreshed =
    previousFirstPage !== undefined && settledFirst !== null && settledFirst !== previousFirstPage;
  const firstPageChanged =
    stored.length > 0 &&
    firstPageValue !== null &&
    !samePullRequestDiffResult(storedAt(null), firstPageValue);
  const isKnownStale = (settled: DiffSuccess) => {
    const paired = settledFirst === null ? undefined : continuationFirstPage.get(settled);
    return paired !== undefined && paired !== settledFirst;
  };
  const existingCurrent = cursor === null ? undefined : storedAt(cursor);
  const currentInvalidated =
    cursor !== null &&
    settledCurrent !== null &&
    (isKnownStale(settledCurrent) ||
      (existingCurrent !== undefined &&
        !samePullRequestDiffResult(existingCurrent, settledCurrent.value)));

  const intermediate = input.intermediatePages;
  const intermediateInvalidated =
    intermediate?.some(({ cursor: c, result }) => {
      const existing = storedAt(c);
      if (existing === undefined) return false;
      if (!result.waiting && result._tag === "Failure") return true;
      const settled = settledSuccess(result);
      return (
        settled !== null &&
        (!samePullRequestDiffResult(existing, settled.value) || isKnownStale(settled))
      );
    }) ?? false;
  const hasUnobservedContinuationOnRefresh =
    firstPageRefreshed &&
    stored.some(
      (p) =>
        p.cursor !== null &&
        p.cursor !== cursor &&
        !intermediate?.some((entry) => entry.cursor === p.cursor),
    );

  const restarted =
    cursor !== null &&
    (firstPageChanged ||
      currentInvalidated ||
      intermediateInvalidated ||
      hasUnobservedContinuationOnRefresh);
  const staleContinuations =
    restarted || firstPageChanged || firstPageRefreshed || base.staleContinuations;
  const pages = restarted
    ? firstPageChanged && firstPageValue !== null
      ? retainPullRequestDiffPage(stored.slice(0, 1), null, firstPageValue)
      : stored.slice(0, 1)
    : pageData !== null
      ? retainPullRequestDiffPage(stored, cursor, pageData)
      : stored;
  const nextCursorValue = restarted ? null : cursor;
  const nextFirstPageResult = settledFirst ?? previousFirstPage;
  const nextReloadedFrom =
    reloadedFrom !== undefined && input.firstPage !== reloadedFrom ? undefined : reloadedFrom;

  if (!restarted && settledFirst !== null) {
    const pair = (settled: DiffSuccess | null) => {
      if (settled !== null && !continuationFirstPage.has(settled)) {
        continuationFirstPage.set(settled, settledFirst);
      }
    };
    if (cursor !== null) pair(settledCurrent);
    if (intermediate !== undefined) {
      for (const entry of intermediate) pair(settledSuccess(entry.result));
    }
  }

  const changed =
    state.key !== input.key ||
    state.cursor !== nextCursorValue ||
    state.pages !== pages ||
    state.firstPageResult !== nextFirstPageResult ||
    state.reloadedFrom !== nextReloadedFrom ||
    state.staleContinuations !== staleContinuations;
  return {
    state: changed
      ? {
          key: input.key,
          cursor: nextCursorValue,
          pages,
          firstPageResult: nextFirstPageResult,
          reloadedFrom: nextReloadedFrom,
          staleContinuations,
        }
      : state,
    changed,
    nextCursor: pages.at(-1)?.result.nextCursor ?? null,
    reloadStarting: nextReloadedFrom !== undefined && input.firstPage === nextReloadedFrom,
  };
}

export const advancePullRequestDiffPagination = (
  state: PullRequestDiffPaginationState,
  cursor: string,
): PullRequestDiffPaginationState => ({ ...state, cursor });

export function reloadPullRequestDiffPagination(
  key: string,
  firstPage: DiffAsyncResult,
  keepPages: ReadonlyArray<PullRequestDiffPage> = NO_PAGES,
  cursor: string | null = null,
): PullRequestDiffPaginationState {
  return {
    key,
    cursor,
    pages: keepPages,
    firstPageResult: keepPages.length > 0 ? (settledSuccess(firstPage) ?? undefined) : undefined,
    reloadedFrom: firstPage,
    staleContinuations: true,
  };
}
