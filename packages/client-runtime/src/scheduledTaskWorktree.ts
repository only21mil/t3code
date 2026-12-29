import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import type { VcsRef } from "@t3tools/contracts/git";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { refSearchMatcher, sanitizeNewRefName } from "@t3tools/shared/git";

/** An empty base is automatic: the project's default branch, else `main` or `master`. */
export function scheduledTaskWorktreeBaseRef(
  baseRef: string,
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault">>,
): string {
  const picked = trimAsciiWhitespace(baseRef);
  if (picked) return picked;
  const defaultRef = refs.find((ref) => ref.isDefault);
  if (defaultRef) return defaultRef.name;
  for (const name of ["main", "master"]) {
    const match = refs.find((ref) => ref.name === name || ref.name === `origin/${name}`);
    if (match) return match.name;
  }
  return "main";
}

// Trim stray edge whitespace typed or pasted into the checkout box while preserving an untouched saved path.
export function scheduledTaskExistingWorktree(
  draftPath: string,
  saved?: Pick<ScheduledTask, "workspaceStrategy"> | null,
) {
  const strategy = saved?.workspaceStrategy;
  const worktreePath =
    strategy?.type === "existing_worktree" && draftPath === strategy.worktreePath
      ? draftPath
      : draftPath.trim();
  return { type: "existing_worktree" as const, worktreePath };
}

// Git refs cannot hold ASCII whitespace, so `feature login` searches as `feature-login`.
export function scheduledTaskBaseBranches<T extends Pick<VcsRef, "name" | "isRemote">>(
  refs: ReadonlyArray<T>,
  query: string,
): T[] {
  const matches = refSearchMatcher(sanitizeNewRefName(query));
  return refs.filter((ref) => !ref.isRemote && matches(ref.name));
}
