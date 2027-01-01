// T5 Code: every skill on this computer works with every provider. T5 finds skills in all agents'
// folders (Claude Code, the Claude app's synced skills, Claude plugins, Codex, OpenCode, Gemini,
// ~/.agents). A provider that does not know a skill still lists it in the composer, and when a
// message mentions it, T5 tells the agent where its SKILL.md is so it can read and follow it.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import type { InstalledSkill } from "@t3tools/contracts/skillCatalog";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { useMessages } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/** Agent-facing, not UI copy: the line in front of the skill files a message names. */
const SKILLS_HEADER = "[skills] Use these skills (read the file before you start):";

const NO_SKILLS: ReadonlyArray<InstalledSkill> = [];

/** Every skill T5 found on this computer. */
export function useT5Skills(environmentId: EnvironmentId | null): ReadonlyArray<InstalledSkill> {
  const resolve = useMessages();
  const query = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.skillsList({ environmentId, input: {} }),
    resolve,
  );
  return query.data?.skills ?? NO_SKILLS;
}

function skillFile(folder: string): string {
  const separator = folder.includes("\\") && !folder.includes("/") ? "\\" : "/";
  return `${folder.replace(/[\\/]+$/, "")}${separator}SKILL.md`;
}

/** The provider's own skills, plus every T5-found skill it does not list itself. */
export function skillsForEveryProvider(
  native: ReadonlyArray<ServerProviderSkill>,
  t5Skills: ReadonlyArray<InstalledSkill>,
): ReadonlyArray<ServerProviderSkill> {
  if (t5Skills.length === 0) return native;
  const known = new Set(native.map((skill) => skill.name.trim().toLowerCase()));
  const added: ServerProviderSkill[] = [];
  for (const skill of t5Skills) {
    if (!skill.path || known.has(skill.name.toLowerCase())) continue;
    const description = skill.description?.trim();
    added.push({
      name: skill.name,
      path: skillFile(skill.path),
      scope: "user",
      enabled: true,
      ...(description ? { description } : {}),
    });
  }
  return added.length === 0 ? native : [...native, ...added];
}

/**
 * Adds a line per mentioned skill the provider does not know itself, naming its SKILL.md, so any
 * agent can use it. Skills the provider knows are left to the provider.
 */
export function withSkillFiles(
  text: string,
  t5Skills: ReadonlyArray<InstalledSkill>,
  nativeSkillNames: ReadonlySet<string>,
): string {
  if (t5Skills.length === 0 || !text.includes("$")) return text;
  const byName = new Map(t5Skills.map((skill) => [skill.name.toLowerCase(), skill]));
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(SKILL_MENTION_PATTERN)) {
    const name = (match[2] ?? "").toLowerCase();
    if (!name || seen.has(name) || nativeSkillNames.has(name)) continue;
    seen.add(name);
    const skill = byName.get(name);
    if (skill?.path) lines.push(`- $${skill.name}: read and follow ${skillFile(skill.path)}.`);
  }
  if (lines.length === 0) return text;
  return `${text}\n\n${SKILLS_HEADER}\n${lines.join("\n")}`;
}
