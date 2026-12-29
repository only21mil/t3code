import type { PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import * as AsyncResult from "effect/reactivity/AsyncResult";

export interface PullRequestDiffPage {
  readonly cursor: string | null;
  readonly result: PullRequestDiffResult;
}

export interface PullRequestDiffPaginationState {
  readonly key: string;
  readonly cursor: string | null;
  readonly pages: ReadonlyArray<PullRequestDiffPage>;
  /** The first page as it stood when a reload was asked for; unset until that atom moves on. */
  readonly reloadedFrom: AsyncResult.AsyncResult<unknown, unknown> | undefined;
  /** Pages past the first may be cached from an older head and must be refreshed before reading. */
  readonly staleContinuations: boolean;
}

export const NO_PULL_REQUEST_DIFF_PAGES: ReadonlyArray<PullRequestDiffPage> = [];

export function initialPullRequestDiffPaginationState(key: string): PullRequestDiffPaginationState {
  return {
    key,
    cursor: null,
    pages: NO_PULL_REQUEST_DIFF_PAGES,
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

function settledDiffResult(
  result: AsyncResult.AsyncResult<PullRequestDiffResult, unknown>,
): PullRequestDiffResult | null {
  return result._tag === "Success" && !result.waiting ? result.value : null;
}

export interface ReconcilePullRequestDiffPaginationInput {
  readonly key: string;
  readonly firstPage: AsyncResult.AsyncResult<PullRequestDiffResult, unknown>;
  readonly currentPage: AsyncResult.AsyncResult<PullRequestDiffResult, unknown>;
}

export interface ReconciledPullRequestDiffPagination {
  readonly state: PullRequestDiffPaginationState;
  readonly changed: boolean;
  readonly nextCursor: string | null;
  readonly reloadStarting: boolean;
}

/**
 * Keeps loaded diff pages on one head revision: waiting continuations are ignored so a refetch
 * cannot splice an older head's cached page, and any settled change restarts from page one while
 * marking later cursors stale so `loadMore` refreshes them instead of reusing cached pages.
 */
export function reconcilePullRequestDiffPagination(
  state: PullRequestDiffPaginationState,
  input: ReconcilePullRequestDiffPaginationInput,
): ReconciledPullRequestDiffPagination {
  const sameKey = state.key === input.key;
  const stored = sameKey ? state.pages : NO_PULL_REQUEST_DIFF_PAGES;
  const cursor = sameKey ? state.cursor : null;
  const reloadedFrom = sameKey ? state.reloadedFrom : undefined;
  const firstPageValue = settledDiffResult(input.firstPage);
  // Past page one only a settled read counts; a refetch still holds the page an older head gave.
  const pageData =
    cursor === null
      ? AsyncResult.getOrElse(input.currentPage, () => null)
      : settledDiffResult(input.currentPage);

  // Pages read again (after a reconnect or refresh) may come from a newer head than the pages
  // beside them, so any changed page restarts from page one and invalidates cached continuations.
  const firstPageChanged =
    stored.length > 0 &&
    firstPageValue !== null &&
    retainPullRequestDiffPage(stored, null, firstPageValue) !== stored;
  const currentContinuationChanged =
    cursor !== null &&
    pageData !== null &&
    stored.some((page) => page.cursor === cursor) &&
    retainPullRequestDiffPage(stored, cursor, pageData) !== stored;
  const restarted = cursor !== null && (firstPageChanged || currentContinuationChanged);
  const staleContinuations = sameKey && (restarted || firstPageChanged || state.staleContinuations);

  const pages = restarted
    ? firstPageChanged && firstPageValue !== null
      ? retainPullRequestDiffPage(stored.slice(0, 1), null, firstPageValue)
      : stored.slice(0, 1)
    : pageData !== null
      ? retainPullRequestDiffPage(stored, cursor, pageData)
      : stored;
  const nextCursorValue = restarted ? null : cursor;
  const nextReloadedFrom =
    reloadedFrom !== undefined && input.firstPage !== reloadedFrom ? undefined : reloadedFrom;

  const changed =
    !sameKey ||
    state.cursor !== nextCursorValue ||
    state.pages !== pages ||
    state.reloadedFrom !== nextReloadedFrom ||
    state.staleContinuations !== staleContinuations;
  const nextState: PullRequestDiffPaginationState = changed
    ? {
        key: input.key,
        cursor: nextCursorValue,
        pages,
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
  firstPage: AsyncResult.AsyncResult<unknown, unknown>,
  keepPages: ReadonlyArray<PullRequestDiffPage> = NO_PULL_REQUEST_DIFF_PAGES,
  cursor: string | null = null,
): PullRequestDiffPaginationState {
  return {
    key,
    cursor,
    pages: keepPages,
    reloadedFrom: firstPage,
    staleContinuations: true,
  };
}
