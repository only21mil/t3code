import { foldSearchText } from "@t3tools/shared/path";

export const USAGE_LIMITS_COMMAND_ALIASES = ["usage", "usage-limits", "limits"] as const;

export function matchesSlashCommandQuery(
  command: string,
  query: string,
  aliases: readonly string[] = [],
): boolean {
  const foldedQuery = foldSearchText(query);
  return [command, ...aliases].some((candidate) => foldSearchText(candidate).includes(foldedQuery));
}
