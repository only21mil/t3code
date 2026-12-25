import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { skillMentionPattern } from "./composerInlineTokens.ts";

export type InlineSkill = Pick<ServerProviderSkill, "name" | "displayName">;

export function formatProviderSkillDisplayName(
  skill: Pick<ServerProviderSkill, "name"> & { readonly displayName?: string | null | undefined },
): string {
  return skill.displayName?.trim() || skill.name;
}

// Every text node of a thread is matched against the same list.
const patterns = new WeakMap<readonly InlineSkill[], RegExp>();

export function* matchInlineSkills<Skill extends InlineSkill>(
  text: string,
  skills: readonly Skill[],
) {
  if (!/\p{Sc}/u.test(text)) return;
  const pattern = patterns.get(skills) ?? skillMentionPattern(skills.map((skill) => skill.name));
  patterns.set(skills, pattern);
  const byName = new Map<string, Skill | undefined>();
  for (const match of text.matchAll(pattern)) {
    const name = match[2] ?? "";
    if (!byName.has(name)) {
      byName.set(
        name,
        skills.find((candidate) => candidate.name === name),
      );
    }
    const skill = byName.get(name);
    if (!skill) continue;
    const start = match.index + (match[1]?.length ?? 0);
    yield { start, end: match.index + match[0].length, skill, rawText: `$${name}` };
  }
}
