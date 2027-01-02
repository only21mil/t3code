import type {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { makeThreadPullRequests } from "@t3tools/source-control-core/shared/threadPullRequests";

import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

export { visibleThreadPullRequests };

export const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  resolveThreadPullRequestChains,
  threadPullRequestsOf,
  applyThreadPullRequestLinkUpdate,
} = makeThreadPullRequests(sourceControlDefinitions);

/**
 * True when any visible pull request link is open, watched, or unsynced, or when a discovered
 * or legacy pull request reference has no matching link entry to report a terminal state.
 */
export function hasOpenOrWatchedPullRequest(thread: {
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null | undefined;
}): boolean {
  const links = thread.pullRequests ?? [];
  if (
    visibleThreadPullRequests(links).some(
      (link) =>
        link.watch !== undefined || link.snapshot === null || link.snapshot.state === "open",
    )
  ) {
    return true;
  }
  for (const ref of [thread.linkedPullRequest, thread.branchPullRequest]) {
    if (ref == null) continue;
    const key = legacyThreadPullRequestKey(ref);
    if (!links.some((link) => threadPullRequestKeysEqual(link, key))) {
      return true;
    }
  }
  return false;
}
