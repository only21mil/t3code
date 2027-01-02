export type PullRequestChangedFilesCount =
  | { readonly kind: "at-least"; readonly loaded: number }
  | { readonly kind: "total"; readonly loaded: number; readonly total: number };

/** Distinguishes loaded files from the reported total while paging diffs. */
export function pullRequestChangedFilesCount(
  loaded: number,
  reported: number | undefined,
  hasMore: boolean,
): PullRequestChangedFilesCount {
  if (hasMore && (reported === undefined || reported < loaded)) {
    return { kind: "at-least", loaded };
  }
  return { kind: "total", loaded, total: Math.max(reported ?? 0, loaded) };
}
