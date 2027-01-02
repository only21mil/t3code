export interface PullRequestFilesCount {
  readonly count: number;
  readonly hasMore: boolean;
}

/**
 * File count for a possibly paged, filtered, or stale pull request diff. Complete diffs always
 * report their loaded count; paged diffs use `total` only when it applies to the unfiltered list.
 */
export function pullRequestFilesCount(
  loaded: number,
  total = 0,
  more = false,
  hidden = false,
): PullRequestFilesCount {
  if (!more) return { count: loaded, hasMore: false };
  const scope = hidden ? 0 : total;
  const count = Math.max(scope, loaded);
  return { count, hasMore: scope === 0 || scope < count };
}
