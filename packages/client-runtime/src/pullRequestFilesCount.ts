export interface PullRequestFilesCount {
  readonly count: number;
  readonly hasMore: boolean;
}

/**
 * File count for a possibly paged, truncated, filtered, or stale pull request diff.
 * Only a loaded, non-truncated final page uses `loaded` directly; loading, paged, or
 * truncated states keep `total` when it applies to the unfiltered scope.
 */
export function pullRequestFilesCount(
  loaded: number,
  total = 0,
  more = false,
  hidden = false,
  hasLoaded = true,
): PullRequestFilesCount {
  if (hasLoaded && !more) return { count: loaded, hasMore: false };
  const scope = hidden ? 0 : total;
  const count = Math.max(scope, loaded);
  return { count, hasMore: more && (scope === 0 || scope < count) };
}

export interface PullRequestDiffHeadState {
  readonly scopeKey: string;
  readonly result: object | null;
  readonly sha: string | null;
}

/**
 * Tracks which detail `headSha` owns the current first diff page. A replacement page waits for a
 * settled detail before recording a head SHA so a concurrent refresh cannot bind the old head to
 * the new page; a retained page keeps its recorded head so newer detail marks it stale.
 */
export function nextPullRequestDiffHead(
  state: PullRequestDiffHeadState,
  scopeKey: string,
  result: object | null,
  headSha: string | undefined,
  detailSettled: boolean,
): PullRequestDiffHeadState {
  const settledSha = detailSettled ? (headSha ?? null) : null;
  if (state.scopeKey !== scopeKey || state.result !== result) {
    return { scopeKey, result, sha: settledSha };
  }
  if (state.sha === null && settledSha !== null) {
    return { scopeKey, result, sha: settledSha };
  }
  return state;
}
