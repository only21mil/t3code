import type { PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export interface PullRequestDiffPage {
  readonly cursor: string | null;
  readonly result: PullRequestDiffResult;
}

export interface PullRequestDiffContinuationPage {
  readonly cursor: string;
  readonly result: AsyncResult.AsyncResult<PullRequestDiffResult, unknown>;
}

export interface PullRequestDiffPaginationState {
  readonly key: string;
  readonly cursor: string | null;
  readonly pages: ReadonlyArray<PullRequestDiffPage>;
  /** The settled first-page result the retained pages were built against. */
  readonly firstPageResult: AsyncResult.Success<PullRequestDiffResult, unknown> | undefined;
  /** The first page as it stood when a reload was asked for; unset until that atom moves on. */
  readonly reloadedFrom: AsyncResult.AsyncResult<unknown, unknown> | undefined;
  /** Pages past the first may be cached from an older head and must be refreshed before reading. */
  readonly staleContinuations: boolean;
}

const NO_PULL_REQUEST_DIFF_PAGES: ReadonlyArray<PullRequestDiffPage> = [];

const NO_INTERMEDIATE_PAGES: ReadonlyArray<PullRequestDiffContinuationPage> = [];

/**
 * Pairs each settled continuation result with the settled first-page result it was loaded
 * alongside so remounts and cross-screen refreshes recognize stale cached continuations even when
 * page one refreshed with identical content or within the same millisecond.
 */
const continuationFirstPage = new WeakMap<
  AsyncResult.Success<PullRequestDiffResult, unknown>,
  AsyncResult.Success<PullRequestDiffResult, unknown>
>();

export function initialPullRequestDiffPaginationState(key: string): PullRequestDiffPaginationState {
  return {
    key,
    cursor: null,
    pages: NO_PULL_REQUEST_DIFF_PAGES,
    firstPageResult: undefined,
    reloadedFrom: undefined,
    staleContinuations: false,
  };
}

function sameOmittedFileStats(
  previous: PullRequestDiffResult["omittedFileStats"],
  next: PullRequestDiffResult["omittedFileStats"],
): boolean {
  const left = previous ?? [];
  const right = next ?? [];
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.path !== b.path || a.additions !== b.additions || a.deletions !== b.deletions) {
      return false;
    }
  }
  return true;
}

function samePullRequestDiffResult(
  previous: PullRequestDiffResult | undefined,
  next: PullRequestDiffResult,
): boolean {
  return (
    previous === next ||
    (previous !== undefined &&
      previous.patch === next.patch &&
      previous.truncated === next.truncated &&
      previous.nextCursor === next.nextCursor &&
      previous.withheldFilesReadable === next.withheldFilesReadable &&
      sameOmittedFileStats(previous.omittedFileStats, next.omittedFileStats))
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

function settledSuccess(
  result: AsyncResult.AsyncResult<PullRequestDiffResult, unknown>,
): AsyncResult.Success<PullRequestDiffResult, unknown> | null {
  return result._tag === "Success" && !result.waiting ? result : null;
}

function isKnownStaleContinuation(
  settledFirst: AsyncResult.Success<PullRequestDiffResult, unknown>,
  continuation: AsyncResult.Success<PullRequestDiffResult, unknown>,
): boolean {
  const pairedFirst = continuationFirstPage.get(continuation);
  return pairedFirst !== undefined && pairedFirst !== settledFirst;
}

/**
 * Whether a cached continuation result in the atom registry may belong to an older head than
 * `firstPage` and must be refreshed before advancing to it.
 */
export function isPullRequestDiffContinuationStale(
  firstPage: AsyncResult.AsyncResult<PullRequestDiffResult, unknown>,
  cachedContinuation: AsyncResult.AsyncResult<PullRequestDiffResult, unknown> | null,
  staleContinuations: boolean,
): boolean {
  if (cachedContinuation === null) return false;
  // An idle TTL keeps an old-head continuation fiber running after reload or unmount, so an
  // in-flight continuation cannot be assumed to belong to the current `firstPage`.
  if (cachedContinuation.waiting) return true;
  if (cachedContinuation._tag === "Initial") return false;
  if (cachedContinuation._tag === "Failure") return true;
  if (staleContinuations) return true;
  const settledFirst = settledSuccess(firstPage);
  if (settledFirst === null) return true;
  return continuationFirstPage.get(cachedContinuation) !== settledFirst;
}

function peekValidCachedAtom<A>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<A>): A | null {
  let target: Atom.Atom<unknown> = atom;
  while (target.initialValueTarget !== undefined) {
    target = target.initialValueTarget;
  }
  const node = registry.getNodes().get(target);
  if (node !== undefined) {
    // Stale nodes have already dropped their previous lifetime and will rebuild on the next read.
    if (node.currentState() !== "valid") return null;
    return Option.getOrNull(node.valueOption()) as A | null;
  }
  return registry.has(atom) ? registry.get(atom) : null;
}

/** Refreshes `nextPageAtom` when the registry holds a cached continuation that may predate `firstPage`. */
export function refreshStalePullRequestDiffContinuation(
  registry: AtomRegistry.AtomRegistry,
  firstPage: AsyncResult.AsyncResult<PullRequestDiffResult, unknown>,
  nextPageAtom: Atom.Atom<AsyncResult.AsyncResult<PullRequestDiffResult, unknown>>,
  staleContinuations: boolean,
): boolean {
  const cached = peekValidCachedAtom(registry, nextPageAtom);
  if (cached === null) return false;
  if (!isPullRequestDiffContinuationStale(firstPage, cached, staleContinuations)) return false;
  registry.refresh(nextPageAtom);
  return true;
}

export interface ReconcilePullRequestDiffPaginationInput {
  readonly key: string;
  readonly firstPage: AsyncResult.AsyncResult<PullRequestDiffResult, unknown>;
  readonly currentPage: AsyncResult.AsyncResult<PullRequestDiffResult, unknown>;
  /** Additional loaded continuation pages (e.g. pages 2..N-1) kept mounted during background refreshes. */
  readonly intermediatePages?: ReadonlyArray<PullRequestDiffContinuationPage>;
}

export interface ReconciledPullRequestDiffPagination {
  readonly state: PullRequestDiffPaginationState;
  readonly changed: boolean;
  readonly nextCursor: string | null;
  readonly reloadStarting: boolean;
}

/**
 * Keeps loaded diff pages on one head revision: waiting continuations are ignored so a refetch
 * cannot splice an older head's cached page, and any settled change or stale continuation restarts
 * from page one while marking later cursors stale so `loadMore` refreshes them instead of reusing
 * cached pages.
 */
export function reconcilePullRequestDiffPagination(
  state: PullRequestDiffPaginationState,
  input: ReconcilePullRequestDiffPaginationInput,
): ReconciledPullRequestDiffPagination {
  const sameKey = state.key === input.key;
  const stored = sameKey ? state.pages : NO_PULL_REQUEST_DIFF_PAGES;
  const cursor = sameKey ? state.cursor : null;
  const previousFirstPage = sameKey ? state.firstPageResult : undefined;
  const reloadedFrom = sameKey ? state.reloadedFrom : undefined;
  const settledFirst = settledSuccess(input.firstPage);
  const firstPageValue = settledFirst?.value ?? null;
  const settledCurrent = cursor === null ? settledFirst : settledSuccess(input.currentPage);
  // Past page one only a settled read counts; a refetch still holds the page an older head gave.
  const pageData =
    cursor === null
      ? AsyncResult.getOrElse(input.currentPage, () => null)
      : (settledCurrent?.value ?? null);

  // Pages read again (after a reconnect or refresh) may come from a newer head than the pages
  // beside them, so any changed or stale page restarts from page one and invalidates continuations.
  const firstPageRefreshed =
    previousFirstPage !== undefined && settledFirst !== null && settledFirst !== previousFirstPage;
  const firstPageChanged =
    stored.length > 0 &&
    firstPageValue !== null &&
    retainPullRequestDiffPage(stored, null, firstPageValue) !== stored;
  const currentContinuationChanged =
    cursor !== null &&
    pageData !== null &&
    stored.some((page) => page.cursor === cursor) &&
    retainPullRequestDiffPage(stored, cursor, pageData) !== stored;
  const currentContinuationStale =
    cursor !== null &&
    settledFirst !== null &&
    settledCurrent !== null &&
    isKnownStaleContinuation(settledFirst, settledCurrent);

  const intermediatePages = input.intermediatePages ?? NO_INTERMEDIATE_PAGES;
  const observedIntermediateCursors =
    intermediatePages.length === 0 ? null : new Set(intermediatePages.map((entry) => entry.cursor));
  let intermediateContinuationInvalidated = false;
  for (const entry of intermediatePages) {
    if (!stored.some((page) => page.cursor === entry.cursor)) continue;
    if (!entry.result.waiting && entry.result._tag === "Failure") {
      intermediateContinuationInvalidated = true;
      break;
    }
    const settled = settledSuccess(entry.result);
    if (settled === null) continue;
    if (
      retainPullRequestDiffPage(stored, entry.cursor, settled.value) !== stored ||
      (settledFirst !== null && isKnownStaleContinuation(settledFirst, settled))
    ) {
      intermediateContinuationInvalidated = true;
      break;
    }
  }
  const hasUnobservedContinuationOnRefresh =
    firstPageRefreshed &&
    stored.some(
      (page) =>
        page.cursor !== null &&
        page.cursor !== cursor &&
        observedIntermediateCursors?.has(page.cursor) !== true,
    );

  const restarted =
    cursor !== null &&
    (firstPageChanged ||
      currentContinuationChanged ||
      currentContinuationStale ||
      intermediateContinuationInvalidated ||
      hasUnobservedContinuationOnRefresh);
  const staleContinuations =
    sameKey && (restarted || firstPageChanged || firstPageRefreshed || state.staleContinuations);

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
    if (cursor !== null && settledCurrent !== null && !continuationFirstPage.has(settledCurrent)) {
      continuationFirstPage.set(settledCurrent, settledFirst);
    }
    for (const entry of intermediatePages) {
      const settled = settledSuccess(entry.result);
      if (settled !== null && !continuationFirstPage.has(settled)) {
        continuationFirstPage.set(settled, settledFirst);
      }
    }
  }

  const changed =
    !sameKey ||
    state.cursor !== nextCursorValue ||
    state.pages !== pages ||
    state.firstPageResult !== nextFirstPageResult ||
    state.reloadedFrom !== nextReloadedFrom ||
    state.staleContinuations !== staleContinuations;
  const nextState: PullRequestDiffPaginationState = changed
    ? {
        key: input.key,
        cursor: nextCursorValue,
        pages,
        firstPageResult: nextFirstPageResult,
        reloadedFrom: nextReloadedFrom,
        staleContinuations,
      }
    : state;

  return {
    state: nextState,
    changed,
    nextCursor: pages.at(-1)?.result.nextCursor ?? null,
    reloadStarting: nextReloadedFrom !== undefined && input.firstPage === nextReloadedFrom,
  };
}

export function advancePullRequestDiffPagination(
  state: PullRequestDiffPaginationState,
  nextCursor: string,
): PullRequestDiffPaginationState {
  return { ...state, cursor: nextCursor };
}

export function reloadPullRequestDiffPagination(
  key: string,
  firstPage: AsyncResult.AsyncResult<PullRequestDiffResult, unknown>,
  keepPages: ReadonlyArray<PullRequestDiffPage> = NO_PULL_REQUEST_DIFF_PAGES,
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
