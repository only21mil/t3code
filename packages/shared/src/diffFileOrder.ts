import { classifyChangedFile } from "./changedFileKind.ts";

/** Source files, then tests, then generated files. */
function reviewTier(path: string): number {
  // Build output and snapshots go last even when the breakdown counts them as code or test fixtures.
  if (/(?:^|\/)(?:__snapshots__|dist|build|vendor)\/|\.snap$/u.test(path)) return 2;
  const kind = classifyChangedFile(path);
  if (kind === "generated") return 2;
  return kind === "tests" || kind === "mocks" ? 1 : 0;
}

/** Keeps each directory's files together, in the order each entry first appears. */
function groupByDirectory<F>(files: ReadonlyArray<F>, pathOf: (file: F) => string, depth = 0): F[] {
  const groups = new Map<string, F[]>();
  for (const file of files) {
    const segments = pathOf(file).split("/");
    const key = `${segments[depth]}${segments.length > depth + 1 ? "/" : ""}`;
    const group = groups.get(key);
    if (group) group.push(file);
    else groups.set(key, [file]);
  }
  return [...groups].flatMap(([key, group]) =>
    key.endsWith("/") ? groupByDirectory(group, pathOf, depth + 1) : group,
  );
}

const DIFF_FILE_COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/**
 * Review order shared by every client and server pagination: source, then tests, then generated
 * files, each by path, with every directory kept together so the list matches a file tree. It
 * reads paths only, never imports.
 */
export function orderDiffFilesForReview<F>(
  files: ReadonlyArray<F>,
  pathOf: (file: F) => string,
): ReadonlyArray<F> {
  const ranked = files.map((file) => {
    const path = pathOf(file);
    return { file, path, tier: reviewTier(path) };
  });
  ranked.sort(
    (left, right) =>
      left.tier - right.tier ||
      DIFF_FILE_COLLATOR.compare(left.path, right.path) ||
      (left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
  );
  return groupByDirectory(
    ranked.map(({ file }) => file),
    pathOf,
  );
}
