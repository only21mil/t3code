import type { FileDiffMetadata } from "@pierre/diffs/types";

/** What tells one version of a reviewed file from the next. A file still loading has only counts. */
export interface ReviewFileVersion {
  readonly fingerprint?: string | undefined;
  readonly contentHash?: string | undefined;
  readonly additions: number;
  readonly deletions: number;
}

export type ReviewViewedFiles = ReadonlyMap<string, ReviewFileVersion>;

/**
 * Keys that survive a refresh, unlike file ids, which are scoped to one diff text. The index keeps
 * apart entries that share a path, such as the deletion and addition when a file becomes a symlink.
 */
export function reviewFileKeys(files: ReadonlyArray<{ readonly path: string }>): string[] {
  const seen = new Map<string, number>();
  return files.map(({ path }) => {
    const occurrence = seen.get(path) ?? 0;
    seen.set(path, occurrence + 1);
    return `${occurrence}:${path}`;
  });
}

export function reviewFileContentHash(file: FileDiffMetadata): string {
  const lines = [file.deletionLines, file.additionLines];
  // Only a file without lines needs its object ids: Git shortens them in some patches.
  const ids = lines.flat().length > 0 ? [] : [file.prevObjectId, file.newObjectId];
  const content = JSON.stringify([
    file.type,
    file.prevName,
    lines,
    ids.map((id) => id?.slice(0, 7)),
  ]);
  let primary = 0x811c9dc5;
  let secondary = 0x9e3779b9;
  for (let index = 0; index < content.length; index += 1) {
    primary = Math.imul(primary ^ content.charCodeAt(index), 0x01000193);
    secondary = Math.imul(secondary ^ content.charCodeAt(index), 0x85ebca6b);
  }
  return `${primary >>> 0}:${secondary >>> 0}`;
}

/** Changes past the cut do not show in a cut patch, so the host's own fields join its hash. */
export const cutFileContentHash = (file: ReviewFileVersion): string =>
  ["cut", file.contentHash, file.fingerprint, file.additions, file.deletions].join(":");

/** Only the last file of a review cut at the size limit can be incomplete. */
export const markCutFile = <File extends ReviewFileVersion>(files: ReadonlyArray<File>) =>
  files.map((file, index) =>
    index < files.length - 1 ? file : { ...file, contentHash: cutFileContentHash(file) },
  );

/**
 * A mark holds until the file is known to differ from the version it was put on. Either match is
 * enough, as each covers the whole change; staging alters only the fingerprint.
 */
export function isReviewFileViewed(
  marked: ReviewFileVersion | undefined,
  file: ReviewFileVersion,
): boolean {
  if (!marked) return false;
  const known = (["fingerprint", "contentHash"] as const).filter((id) => marked[id] && file[id]);
  return known.length > 0
    ? known.some((id) => marked[id] === file[id])
    : marked.additions === file.additions && marked.deletions === file.deletions;
}

export function toggleReviewFileViewed(
  viewed: ReviewViewedFiles | undefined,
  key: string,
  file: ReviewFileVersion,
): ReviewViewedFiles {
  const next = new Map(viewed);
  if (isReviewFileViewed(next.get(key), file)) return (next.delete(key), next);
  const { fingerprint, contentHash, additions, deletions } = file;
  return next.set(key, { fingerprint, contentHash, additions, deletions });
}
