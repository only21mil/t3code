import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { normalizeSearchText } from "@t3tools/shared/searchRanking";
import { normalizeThreadSearchQuery } from "@t3tools/shared/String";

import { threadTitleMatchesQuery } from "./state/threadSearch.ts";

/**
 * Matches a thread link picker's query word by word like the server search, or as a whole phrase in
 * the reader's locale or with accents folded away.
 */
export function threadLinkMatcher(query: string, locale?: string) {
  const localQuery = query.trim().toLocaleLowerCase(locale);
  if (localQuery === "") return () => true;
  const foldedQuery = normalizeSearchText(query);
  // Cut like the server's query: the word match folds a longer one again for every title.
  const wordQuery = normalizeThreadSearchQuery(query);
  // Only a query without words, such as a lone quotation mark, matches an empty title, and then all.
  const hasWords = !threadTitleMatchesQuery("", wordQuery);
  return (text: string) =>
    (hasWords && threadTitleMatchesQuery(text, wordQuery)) ||
    text.toLocaleLowerCase(locale).includes(localQuery) ||
    normalizeSearchText(text).includes(foldedQuery);
}

/** The link is stored on `environmentId`, so a thread on another environment is never a candidate. */
export function threadLinkCandidates<
  Thread extends {
    readonly environmentId: EnvironmentId;
    readonly archivedAt?: string | null | undefined;
    readonly updatedAt: string;
  },
>(threads: readonly Thread[], environmentId: EnvironmentId, matches: (thread: Thread) => boolean) {
  const isActiveMatch = (thread: Thread) => (thread.archivedAt ?? null) === null && matches(thread);
  const candidates = threads
    .filter((thread) => thread.environmentId === environmentId && isActiveMatch(thread))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {
    candidates,
    matchesElsewhere:
      candidates.length === 0 &&
      threads.some((thread) => thread.environmentId !== environmentId && isActiveMatch(thread)),
  };
}

/** What a thread link picker with no candidates says instead of rows. */
export type ThreadLinkPickerNotice = "searching" | "failed" | "elsewhere" | "none";

/**
 * Searching or failing here comes first. An older match on another environment only reaches the
 * candidates once that environment's search answers, so the picker keeps searching until then.
 */
export function threadLinkPickerNotice(input: {
  readonly localPending: boolean;
  readonly localFailed: boolean;
  readonly otherPending: boolean;
  readonly matchesElsewhere: boolean;
}): ThreadLinkPickerNotice {
  if (input.localPending) return "searching";
  if (input.localFailed) return "failed";
  if (input.matchesElsewhere) return "elsewhere";
  return input.otherPending ? "searching" : "none";
}
