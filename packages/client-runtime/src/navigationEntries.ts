import { msg } from "gt-i18n";

export const OPTIONAL_NAVIGATION_ENTRIES = ["pullRequests", "issues", "usage"] as const;

export type NavigationEntry = "threads" | (typeof OPTIONAL_NAVIGATION_ENTRIES)[number] | "settings";

export const NAVIGATION_ENTRY_LABELS = {
  pullRequests: msg("Pull requests"),
  issues: msg({ context: "sidebar link to the list of issues" })`Issues`,
  usage: msg("Usage"),
};

/** Whether a navigation entry's stack mounts shared detail screens. */
export function supportsDetailScreens(entry: NavigationEntry | undefined): boolean {
  return entry !== undefined && entry !== "usage";
}
