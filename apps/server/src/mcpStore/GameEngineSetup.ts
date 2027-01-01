// oxlint-disable effecttsgo/node-builtin-import -- edits local game projects outside Effect platform services.
// T5 Code: prepares a Unity or Unreal project for its MCP server, so nobody has to follow a guide.
// Unity gets "MCP for Unity" from OpenUPM plus a small package that starts its bridge; Unreal gets
// Epic's own MCP plugins switched on, with the server starting along with the editor.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  UNITY_MCP_VERSION,
  type McpEngine,
  type McpEngineProject,
  type McpEngineProjectsResult,
} from "@t3tools/contracts/mcpStore";

const UNITY_PACKAGE = "com.coplaydev.unity-mcp";
const OPENUPM_URL = "https://package.openupm.com";
const T5_UNITY_PACKAGE = "com.t5code.unity-bridge";
const UNREAL_PLUGINS = ["ModelContextProtocol", "AllToolsets"] as const;
const UNREAL_SECTION = "[/Script/ModelContextProtocolEngine.ModelContextProtocolSettings]";
const UNREAL_MIN_VERSION = "5.8";

export interface EngineHost {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const thisHost = (): EngineHost => ({
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain promise helper outside Effect.
  platform: NodeOS.platform(),
  home: NodeOS.homedir(),
  env: process.env,
});

type JsonObject = Record<string, unknown>;

const asObject = (value: unknown): JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
const asList = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
const strings = (value: unknown) =>
  asList(value).filter((item): item is string => typeof item === "string");

const exists = (path: string) =>
  NodeFSP.stat(path).then(
    () => true,
    () => false,
  );

/** Unreal saves a file as UTF-16 when it holds other than ASCII text; the encoding is kept. */
async function readText(path: string) {
  const bytes = await NodeFSP.readFile(path);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: bytes.subarray(2).toString("utf16le"), encoding: "utf16le" as const };
  }
  const text = bytes.toString("utf8");
  return { text: text.replace(/^\uFEFF/, ""), encoding: "utf8" as const };
}

async function writeText(path: string, text: string, encoding: "utf8" | "utf16le" = "utf8") {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const temporary = `${path}.t5-${process.pid}.tmp`;
  await NodeFSP.writeFile(temporary, encoding === "utf16le" ? `\uFEFF${text}` : text, encoding);
  await NodeFSP.rename(temporary, path);
}

async function readJsonObject(path: string) {
  const { text, encoding } = await readText(path);
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path} is not a JSON object.`);
  }
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? "  ";
  return { value: parsed as JsonObject, indent, encoding };
}

/** Whether version `left` is `right` or newer, comparing the numbers between the dots. */
function atLeast(left: string, right: string): boolean {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < b.length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

// ── Unity ─────────────────────────────────────────────────────────────────────────────────────

const unityManifestPath = (project: string) => NodePath.join(project, "Packages", "manifest.json");
const unityBridgePath = (project: string) => NodePath.join(project, "Packages", T5_UNITY_PACKAGE);

// The constraint keeps this out of the build when MCP for Unity is removed or too old, so it can
// never break the project's scripts.
const UNITY_BRIDGE_FILES: Readonly<Record<string, string>> = {
  "package.json": `${JSON.stringify(
    {
      name: T5_UNITY_PACKAGE,
      version: "1.0.0",
      displayName: "T5 Code Unity Bridge",
      description: "Starts MCP for Unity with the editor, so T5 Code's agents can reach it.",
      unity: "2021.3",
    },
    null,
    2,
  )}\n`,
  "Editor/T5Code.UnityBridge.Editor.asmdef": `${JSON.stringify(
    {
      name: "T5Code.UnityBridge.Editor",
      references: ["MCPForUnity.Editor"],
      includePlatforms: ["Editor"],
      autoReferenced: false,
      defineConstraints: ["T5_MCP_FOR_UNITY"],
      versionDefines: [
        { name: UNITY_PACKAGE, expression: UNITY_MCP_VERSION, define: "T5_MCP_FOR_UNITY" },
      ],
    },
    null,
    2,
  )}\n`,
  "Editor/T5UnityBridge.cs": `using System;
using MCPForUnity.Editor;
using UnityEditor;
using UnityEngine;

namespace T5Code.UnityBridge
{
    /// Starts the MCP for Unity bridge once per editor session. It restarts itself after a reload.
    [InitializeOnLoad]
    internal static class T5UnityBridge
    {
        private const string StartedKey = "T5Code.UnityBridge.Started";

        static T5UnityBridge()
        {
            if (Application.isBatchMode
                && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("UNITY_MCP_ALLOW_BATCH")))
                return;
            // T5 Code has done the setup, so the package's own setup window stays closed.
            SessionState.SetBool("MCPForUnity.SetupWindowCheckedThisEditorSession", true);
            if (SessionState.GetBool(StartedKey, false)) return;
            EditorApplication.delayCall += Start;
        }

        private static void Start()
        {
            SessionState.SetBool(StartedKey, true);
            McpCiBoot.StartStdioForCi();
        }
    }
}
`,
};

/** A version T5's bridge works with, or a local copy the user develops. */
const keepsUnityPackage = (version: unknown) =>
  typeof version === "string" &&
  (version.startsWith("file:") ||
    (/^\d+\.\d+\.\d+$/.test(version) && atLeast(version, UNITY_MCP_VERSION)));

async function describeUnity(project: string): Promise<McpEngineProject | null> {
  try {
    const { value } = await readJsonObject(unityManifestPath(project));
    const version = await readText(NodePath.join(project, "ProjectSettings", "ProjectVersion.txt"))
      .then(({ text }) => /m_EditorVersion:\s*(\S+)/.exec(text)?.[1])
      .catch(() => undefined);
    return {
      path: project,
      name: NodePath.basename(project),
      ...(version ? { version } : {}),
      ready:
        keepsUnityPackage(asObject(value.dependencies)[UNITY_PACKAGE]) &&
        (await exists(NodePath.join(unityBridgePath(project), "package.json"))),
    };
  } catch {
    return null;
  }
}

async function unityProjectPaths(host: EngineHost): Promise<string[]> {
  const hubs =
    host.platform === "win32"
      ? [NodePath.join(host.env.APPDATA ?? "", "UnityHub")]
      : host.platform === "darwin"
        ? [NodePath.join(host.home, "Library", "Application Support", "UnityHub")]
        : ["unityhub", "UnityHub"].map((name) => NodePath.join(host.home, ".config", name));
  const found: Array<{ path: string; opened: number }> = [];
  for (const hub of hubs) {
    const file = await readJsonObject(NodePath.join(hub, "projects-v1.json")).catch(() => null);
    for (const [path, entry] of Object.entries(asObject(file?.value.data))) {
      const opened = asObject(entry).lastModified;
      found.push({ path, opened: typeof opened === "number" ? opened : 0 });
    }
  }
  return found.toSorted((a, b) => b.opened - a.opened).map((entry) => entry.path);
}

async function setupUnity(project: string): Promise<void> {
  const path = unityManifestPath(project);
  const { value: manifest, indent, encoding } = await readJsonObject(path);
  for (const [file, content] of Object.entries(UNITY_BRIDGE_FILES)) {
    await writeText(NodePath.join(unityBridgePath(project), ...file.split("/")), content);
  }
  const dependencies = asObject(manifest.dependencies);
  if (keepsUnityPackage(dependencies[UNITY_PACKAGE])) return;
  const registries = asList(manifest.scopedRegistries).map(asObject);
  const openUpm = registries.find(
    (registry) => String(registry.url).replace(/\/+$/, "") === OPENUPM_URL,
  );
  const scopes = strings(openUpm?.scopes);
  const withScope = {
    name: "OpenUPM",
    url: OPENUPM_URL,
    ...openUpm,
    scopes: scopes.includes(UNITY_PACKAGE) ? scopes : [...scopes, UNITY_PACKAGE],
  };
  const next = {
    ...manifest,
    dependencies: { ...dependencies, [UNITY_PACKAGE]: UNITY_MCP_VERSION },
    scopedRegistries: openUpm
      ? registries.map((registry) => (registry === openUpm ? withScope : registry))
      : [...registries, withScope],
  };
  await writeText(path, `${JSON.stringify(next, null, indent)}\n`, encoding);
}

// ── Unreal ────────────────────────────────────────────────────────────────────────────────────

const editorPlatform = (host: EngineHost) =>
  host.platform === "win32"
    ? "WindowsEditor"
    : host.platform === "darwin"
      ? "MacEditor"
      : "LinuxEditor";

const unrealSettingsPath = (projectFile: string, host: EngineHost) =>
  NodePath.join(
    NodePath.dirname(projectFile),
    "Saved",
    "Config",
    editorPlatform(host),
    "EditorPerProjectUserSettings.ini",
  );

async function findUnrealProjectFile(path: string): Promise<string | null> {
  if (path.toLowerCase().endsWith(".uproject")) return (await exists(path)) ? path : null;
  const files = await NodeFSP.readdir(path).catch(() => []);
  const file = files.find((name) => name.toLowerCase().endsWith(".uproject"));
  return file ? NodePath.join(path, file) : null;
}

/** The value of `key` in the plugin's section of an editor settings file. */
function unrealSetting(text: string, key: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === UNREAL_SECTION);
  if (start < 0) return undefined;
  for (const line of lines.slice(start + 1)) {
    if (line.trim().startsWith("[")) return undefined;
    const at = line.indexOf("=");
    if (at > 0 && line.slice(0, at).trim() === key) return line.slice(at + 1).trim();
  }
  return undefined;
}

/** The settings text with the MCP server starting along with the editor. */
function withAutoStart(text: string): string {
  if (unrealSetting(text, "bAutoStartServer")?.toLowerCase() === "true") return text;
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === UNREAL_SECTION);
  if (start < 0) {
    const before = text.trimEnd();
    return [...(before ? [before, ""] : []), UNREAL_SECTION, "bAutoStartServer=True", ""].join(
      newline,
    );
  }
  const following = lines.findIndex((line, index) => index > start && line.trim().startsWith("["));
  const end = following < 0 ? lines.length : following;
  const section = lines
    .slice(start + 1, end)
    .filter((line) => !/^\s*bAutoStartServer\s*=/.test(line));
  return [
    ...lines.slice(0, start + 1),
    "bAutoStartServer=True",
    ...section,
    ...lines.slice(end),
  ].join(newline);
}

const readSettings = (projectFile: string, host: EngineHost) =>
  readText(unrealSettingsPath(projectFile, host)).catch((cause: { code?: string }) => {
    if (cause.code === "ENOENT") return { text: "", encoding: "utf8" as const };
    throw cause;
  });

const unrealTooOld = (association: unknown): association is string =>
  // A source build has an id here in place of a version; its age is not known.
  typeof association === "string" &&
  /^\d+\.\d+/.test(association) &&
  !atLeast(association, UNREAL_MIN_VERSION);

async function describeUnreal(path: string, host: EngineHost): Promise<McpEngineProject | null> {
  const file = await findUnrealProjectFile(path);
  if (!file) return null;
  try {
    const { value } = await readJsonObject(file);
    const association = value.EngineAssociation;
    const plugins = asList(value.Plugins).map(asObject);
    const settings = await readSettings(file, host);
    return {
      path: file,
      name: NodePath.basename(file, NodePath.extname(file)),
      ...(typeof association === "string" && /^\d+\.\d+/.test(association)
        ? { version: association }
        : {}),
      ready:
        UNREAL_PLUGINS.every((name) =>
          plugins.some((plugin) => plugin.Name === name && plugin.Enabled === true),
        ) && unrealSetting(settings.text, "bAutoStartServer")?.toLowerCase() === "true",
      ...(unrealTooOld(association) ? { problem: "engineTooOld" as const } : {}),
    };
  } catch {
    return null;
  }
}

async function unrealProjectPaths(host: EngineHost): Promise<string[]> {
  const root =
    host.platform === "win32"
      ? NodePath.join(host.env.LOCALAPPDATA ?? "", "UnrealEngine")
      : host.platform === "darwin"
        ? NodePath.join(host.home, "Library", "Application Support", "Epic", "UnrealEngine")
        : NodePath.join(host.home, ".config", "Epic", "UnrealEngine");
  const recent = new Map<string, string>();
  const folders = new Set([NodePath.join(host.home, "Documents", "Unreal Projects")]);
  for (const version of await NodeFSP.readdir(root).catch(() => [])) {
    const { text } = await readText(
      NodePath.join(root, version, "Saved", "Config", editorPlatform(host), "EditorSettings.ini"),
    ).catch(() => ({ text: "" }));
    for (const match of text.matchAll(
      /^RecentlyOpenedProjectFiles=\(ProjectName="([^"]+)"(?:,LastOpenTime=([\d.-]+))?/gm,
    )) {
      const path = NodePath.normalize(match[1]!);
      const opened = match[2] ?? "";
      if (opened >= (recent.get(path) ?? "")) recent.set(path, opened);
    }
    for (const match of text.matchAll(/^CreatedProjectPaths=(.+)$/gm)) {
      folders.add(NodePath.normalize(match[1]!.trim()));
    }
  }
  const paths = [...recent].toSorted((a, b) => b[1].localeCompare(a[1])).map(([path]) => path);
  for (const folder of folders) {
    const entries = await NodeFSP.readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) paths.push(NodePath.join(folder, entry.name));
    }
  }
  return paths;
}

/** The editor writes its settings when it closes, which would undo ours. */
function unrealEditorRuns(host: EngineHost): Promise<boolean> {
  const [program, args] =
    host.platform === "win32"
      ? ["tasklist", ["/FI", "IMAGENAME eq UnrealEditor.exe", "/FO", "CSV", "/NH"]]
      : ["pgrep", ["-x", "UnrealEditor"]];
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      program as string,
      args as string[],
      { timeout: 10_000, windowsHide: true, encoding: "utf8" },
      (error, stdout) =>
        resolve(!error && (host.platform !== "win32" || stdout.includes("UnrealEditor.exe"))),
    );
  });
}

async function setupUnreal(file: string, host: EngineHost): Promise<string> {
  const { value: project, indent, encoding } = await readJsonObject(file);
  const settings = await readSettings(file, host);
  const plugins = asList(project.Plugins).map(asObject);
  for (const name of UNREAL_PLUGINS) {
    const at = plugins.findIndex((plugin) => plugin.Name === name);
    if (at < 0) plugins.push({ Name: name, Enabled: true });
    else plugins[at] = { ...plugins[at], Enabled: true };
  }
  await writeText(unrealSettingsPath(file, host), withAutoStart(settings.text), settings.encoding);
  await writeText(
    file,
    `${JSON.stringify({ ...project, Plugins: plugins }, null, indent)}\n`,
    encoding,
  );
  const port = Number(unrealSetting(settings.text, "ServerPortNumber")) || 8000;
  const urlPath = unrealSetting(settings.text, "ServerUrlPath") || "/mcp";
  return `http://127.0.0.1:${port}/${urlPath.replace(/^\/+/, "")}`;
}

// ── Both ──────────────────────────────────────────────────────────────────────────────────────

const describe = (engine: McpEngine, path: string, host: EngineHost) =>
  engine === "unity" ? describeUnity(path) : describeUnreal(path, host);

/** The projects Unity Hub or the Unreal editor knows on this machine, the latest first. */
export async function listEngineProjects(
  engine: McpEngine,
  host: EngineHost = thisHost(),
): Promise<McpEngineProjectsResult> {
  const paths = await (engine === "unity" ? unityProjectPaths(host) : unrealProjectPaths(host));
  const described = await Promise.all(
    [...new Set(paths)].slice(0, 100).map((path) => describe(engine, path, host)),
  );
  const projects = new Map<string, McpEngineProject>();
  for (const project of described) {
    if (project && !projects.has(project.path)) projects.set(project.path, project);
  }
  return { projects: [...projects.values()] };
}

export type EngineSetupResult =
  /** `url` is where the project's own MCP server listens; Unity's is started by the agent. */
  { readonly ok: true; readonly url?: string } | { readonly ok: false; readonly message: string };

export async function setupEngineProject(
  engine: McpEngine,
  projectPath: string,
  host: EngineHost = thisHost(),
  editorRuns: (host: EngineHost) => Promise<boolean> = unrealEditorRuns,
): Promise<EngineSetupResult> {
  const path = projectPath.trim().replace(/^"(.*)"$/, "$1");
  const project = NodePath.isAbsolute(path) ? await describe(engine, path, host) : null;
  if (!project) {
    return {
      ok: false,
      message:
        engine === "unity"
          ? "No Unity project there. Pick the folder that holds Assets and Packages."
          : "No Unreal project there. Pick the folder that holds the .uproject file.",
    };
  }
  if (project.problem === "engineTooOld") {
    return {
      ok: false,
      message: `${project.name} uses Unreal Engine ${project.version}. Its MCP server needs ${UNREAL_MIN_VERSION} or newer.`,
    };
  }
  try {
    if (engine === "unity") {
      await setupUnity(project.path);
      return { ok: true };
    }
    if (!project.ready && (await editorRuns(host))) {
      return { ok: false, message: "Save your work and close the Unreal editor, then try again." };
    }
    return { ok: true, url: await setupUnreal(project.path, host) };
  } catch (cause) {
    return { ok: false, message: `Could not change the project: ${(cause as Error).message}` };
  }
}
