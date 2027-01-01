// oxlint-disable effecttsgo/node-builtin-import -- the `skills` CLI installs under the real home folder.
// T5 Code: installs agent skills from the Abilities catalog with the open `skills` CLI
// (vercel-labs/skills), globally, for every agent it knows. Installed skills are found by their
// folder in the agents' skills folders. Every failure comes back as text, never as a thrown error.
import * as NodeChildProcess from "node:child_process";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  SKILL_CATALOG,
  type SkillsChangeInput,
  type SkillsChangeResult,
  type SkillsListResult,
} from "@t3tools/contracts/skillCatalog";
import * as Effect from "effect/Effect";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Plain promise helper outside Effect.
const IS_WINDOWS = NodeOS.platform() === "win32";
const SAFE = /^[\w@./:=+,-]+$/;

function run(args: ReadonlyArray<string>) {
  return new Promise<{ ok: boolean; output: string }>((resolve) => {
    NodeChildProcess.execFile(
      "npx",
      ["-y", "skills", ...args],
      { timeout: 180_000, shell: IS_WINDOWS, windowsHide: true, encoding: "utf8" },
      (error, stdout, stderr) =>
        resolve({ ok: !error, output: `${stdout}\n${stderr}`.trim().slice(-600) }),
    );
  });
}

/** Folders where agents keep global skills, with the agent each belongs to. */
function skillFolders(): ReadonlyArray<readonly [string, string]> {
  const home = NodeOS.homedir();
  return [
    [NodePath.join(home, ".agents", "skills"), "agents"],
    [NodePath.join(home, ".claude", "skills"), "claude"],
    [NodePath.join(home, ".codex", "skills"), "codex"],
    [NodePath.join(home, ".config", "opencode", "skill"), "opencode"],
    [NodePath.join(home, ".config", "opencode", "skills"), "opencode"],
    [NodePath.join(home, ".gemini", "skills"), "gemini"],
  ];
}

/** Skills the Claude app syncs from claude.ai (`~/.claude/skills/synced/<bucket>/<skill>`). */
async function syncedSkillFolders(): Promise<Array<readonly [string, string]>> {
  const synced = NodePath.join(NodeOS.homedir(), ".claude", "skills", "synced");
  try {
    return (await NodeFSP.readdir(synced, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => [NodePath.join(synced, entry.name), "claude app"] as const);
  } catch {
    return [];
  }
}

/** Skills that installed Claude Code plugins bring (`~/.claude/plugins/cache/<market>/<plugin>/<version>/skills`). */
async function pluginSkillFolders(): Promise<Array<readonly [string, string]>> {
  const cache = NodePath.join(NodeOS.homedir(), ".claude", "plugins", "cache");
  const found: Array<readonly [string, string]> = [];
  const dirs = async (path: string) => {
    try {
      return (await NodeFSP.readdir(path, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  };
  for (const market of await dirs(cache)) {
    for (const plugin of await dirs(NodePath.join(cache, market))) {
      for (const version of await dirs(NodePath.join(cache, market, plugin))) {
        const skills = NodePath.join(cache, market, plugin, version, "skills");
        if ((await dirs(skills)).length > 0) found.push([skills, `claude plugin ${plugin}`]);
      }
    }
  }
  return found;
}

async function hasSkillFile(folder: string): Promise<boolean> {
  try {
    await NodeFSP.access(NodePath.join(folder, "SKILL.md"));
    return true;
  } catch {
    return false;
  }
}

/** The `description:` line of a SKILL.md front matter. */
async function skillDescription(folder: string): Promise<string | undefined> {
  try {
    const text = await NodeFSP.readFile(NodePath.join(folder, "SKILL.md"), "utf8");
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    const match = /^description:[ \t]*(.*)$/m.exec(front);
    if (!match) return undefined;
    let value = (match[1] ?? "").trim();
    // A folded or literal block (`>`, `|`): the indented lines below it.
    if (/^[>|][+-]?$/.test(value)) {
      const rest = front.slice((match.index ?? 0) + match[0].length).split(/\r?\n/);
      const lines: string[] = [];
      for (const line of rest.slice(1)) {
        if (line.trim() !== "" && !/^\s/.test(line)) break;
        lines.push(line.trim());
      }
      value = lines.join(" ").trim();
    }
    return value ? value.replace(/^["']|["']$/g, "").slice(0, 300) : undefined;
  } catch {
    return undefined;
  }
}

async function list(): Promise<SkillsListResult> {
  const skills = new Map<
    string,
    { description?: string | undefined; path: string; agents: Set<string> }
  >();
  const folders = [
    ...skillFolders(),
    ...(await syncedSkillFolders()),
    ...(await pluginSkillFolders()),
  ];
  for (const [folder, agent] of folders) {
    let entries: NodeFS.Dirent[] = [];
    try {
      entries = await NodeFSP.readdir(folder, { withFileTypes: true });
    } catch {
      // No such folder: that agent has no global skills.
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      // Hidden folders (.system, .trash) and folders without a SKILL.md are not skills.
      if (entry.name.startsWith(".")) continue;
      if (!(await hasSkillFile(NodePath.join(folder, entry.name)))) continue;
      const skill = skills.get(entry.name) ?? {
        path: NodePath.join(folder, entry.name),
        agents: new Set<string>(),
      };
      skill.agents.add(agent);
      skill.description ??= await skillDescription(NodePath.join(folder, entry.name));
      skills.set(entry.name, skill);
    }
  }
  const names = [...skills.keys()].toSorted();
  return {
    installed: names,
    skills: names.map((name) => {
      const skill = skills.get(name)!;
      return {
        name,
        ...(skill.description ? { description: skill.description } : {}),
        path: skill.path,
        agents: [...skill.agents].toSorted(),
      };
    }),
  };
}

async function change(input: SkillsChangeInput, add: boolean): Promise<SkillsChangeResult> {
  const entry = SKILL_CATALOG.find((candidate) => candidate.id === input.id);
  // Any installed skill can be removed; only catalog skills can be added.
  if (!entry && add) return { ok: false, message: "Unknown skill." };
  const id = entry?.id ?? input.id;
  const args =
    add && entry
      ? ["add", entry.source, "--skill", entry.id, "--global", "--yes"]
      : ["remove", id, "--global", "--yes"];
  if (!args.every((arg) => SAFE.test(arg))) {
    return { ok: false, message: "The skill name has characters T5 cannot pass." };
  }
  const result = await run(args);
  return {
    ok: result.ok,
    message: result.ok
      ? add
        ? `${id} is installed for your agents.`
        : `${id} is removed.`
      : result.output || "The skills CLI failed.",
  };
}

export const SkillStore = {
  list: Effect.promise(list),
  install: (input: SkillsChangeInput) => Effect.promise(() => change(input, true)),
  uninstall: (input: SkillsChangeInput) => Effect.promise(() => change(input, false)),
};
