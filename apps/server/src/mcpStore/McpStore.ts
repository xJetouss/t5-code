// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch -- reads local config files and calls external registries outside Effect platform services.
// T5 Code: installs plugins (MCP servers) from the store, the MCP registry or by hand into the
// agents' own user configs. Claude Code and
// Codex go through their CLIs (`mcp add`), which own their config files; OpenCode's global JSON
// config is edited directly. Every failure comes back as text, never as a thrown error.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  MCP_CATALOG,
  mcpStoreServerName,
  type McpCatalogEntry,
  type McpEngineProjectsInput,
  type McpStoreAgent,
  type McpStoreChangeResult,
  type McpStoreInstallInput,
  type McpStoreListResult,
  type McpRegistrySearchInput,
  type McpRegistrySearchResult,
  type MarketPlugin,
  type MarketPluginChangeInput,
  type MarketPluginChangeResult,
  type MarketPluginsResult,
} from "@t3tools/contracts/mcpStore";
import * as Effect from "effect/Effect";

import { listEngineProjects, setupEngineProject } from "./GameEngineSetup.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Plain promise helper outside Effect.
const IS_WINDOWS = NodeOS.platform() === "win32";
// Everything that reaches a shell is plain: letters, digits and a few punctuation marks.
const SAFE = /^[\w@./:=+,~\\-]+$/;

function run(program: string, args: ReadonlyArray<string>, timeoutMs = 60_000) {
  return new Promise<{ ok: boolean; output: string }>((resolve) => {
    // npm installs `claude` and `codex` as .cmd shims on Windows, which need a shell.
    NodeChildProcess.execFile(
      program,
      [...args],
      { timeout: timeoutMs, shell: IS_WINDOWS, windowsHide: true, encoding: "utf8" },
      (error, stdout, stderr) =>
        resolve({ ok: !error, output: `${stdout}\n${stderr}`.trim().slice(0, 600) }),
    );
  });
}

const which = async (program: string) =>
  (await run(IS_WINDOWS ? "where" : "which", [program], 5_000)).ok;

const home = () => NodeOS.homedir();
const openCodeConfigPath = () => NodePath.join(home(), ".config", "opencode", "opencode.json");

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await NodeFSP.readFile(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Server names in each agent's user config; only the names are read. */
async function installedNames(): Promise<Record<McpStoreAgent, ReadonlySet<string>>> {
  const claude = await readJson(NodePath.join(home(), ".claude.json"));
  const claudeServers = claude?.mcpServers;
  let codexToml = "";
  try {
    codexToml = await NodeFSP.readFile(NodePath.join(home(), ".codex", "config.toml"), "utf8");
  } catch {
    // No Codex config yet.
  }
  const openCode = (await readJson(openCodeConfigPath()))?.mcp;
  return {
    claude: new Set(
      claudeServers && typeof claudeServers === "object" ? Object.keys(claudeServers) : [],
    ),
    codex: new Set(
      [...codexToml.matchAll(/^\[mcp_servers\.("?)([^\]"]+)\1\]/gm)].map((match) => match[2]!),
    ),
    opencode: new Set(openCode && typeof openCode === "object" ? Object.keys(openCode) : []),
  };
}

/**
 * Connectors other apps set up, by name only: the Claude desktop app, Claude Code's
 * per-project servers, and Claude Code plugins (`.mcp.json` in the plugin cache).
 */
async function otherConnectors(): Promise<Array<{ name: string; source: string }>> {
  const found = new Map<string, string>();
  const add = (servers: unknown, source: string) => {
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return;
    for (const name of Object.keys(servers)) if (!found.has(name)) found.set(name, source);
  };
  const appData = process.env.APPDATA;
  const desktopConfig = appData
    ? NodePath.join(appData, "Claude", "claude_desktop_config.json")
    : NodePath.join(
        home(),
        // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain promise helper outside Effect.
        ...(NodeOS.platform() === "linux" ? [".config"] : ["Library", "Application Support"]),
        "Claude",
        "claude_desktop_config.json",
      );
  add((await readJson(desktopConfig))?.mcpServers, "Claude app");
  const claude = await readJson(NodePath.join(home(), ".claude.json"));
  const projects = claude?.projects;
  if (projects && typeof projects === "object") {
    for (const project of Object.values(projects as Record<string, unknown>)) {
      if (project && typeof project === "object") {
        add((project as Record<string, unknown>).mcpServers, "Claude Code project");
      }
    }
  }
  const cache = NodePath.join(home(), ".claude", "plugins", "cache");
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
        const config = await readJson(NodePath.join(cache, market, plugin, version, ".mcp.json"));
        add(config?.mcpServers ?? config, `Claude plugin ${plugin}`);
      }
    }
  }
  return [...found].map(([name, source]) => ({ name, source }));
}

async function availableAgents(): Promise<McpStoreAgent[]> {
  const found = await Promise.all([which("claude"), which("codex"), which("opencode")]);
  return (["claude", "codex", "opencode"] as const).filter((_, index) => found[index]);
}

async function editOpenCode(change: (mcp: Record<string, unknown>) => void) {
  const path = openCodeConfigPath();
  let config: Record<string, unknown> = {};
  try {
    const text = await NodeFSP.readFile(path, "utf8");
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("opencode.json is not a JSON object");
    }
    config = parsed as Record<string, unknown>;
  } catch (cause) {
    const missing = (cause as { code?: string }).code === "ENOENT";
    if (!missing) {
      throw new Error(`Could not read ${path}: ${(cause as Error).message}`, { cause });
    }
    config = { $schema: "https://opencode.ai/config.json" };
  }
  const mcp =
    config.mcp && typeof config.mcp === "object" && !Array.isArray(config.mcp)
      ? { ...(config.mcp as Record<string, unknown>) }
      : {};
  change(mcp);
  config.mcp = mcp;
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const temporary = `${path}.t5-${Date.now()}.tmp`;
  await NodeFSP.writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await NodeFSP.rename(temporary, path);
}

/** What to add to each agent: a local command or a remote URL, under one server name. */
interface ServerSpec {
  readonly name: string;
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly url?: string | undefined;
  readonly transport?: "http" | "sse" | undefined;
  readonly env: Record<string, string>;
  readonly headers?: Record<string, string> | undefined;
  readonly agents?: ReadonlyArray<McpStoreAgent> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly enabled?: boolean | undefined;
}

// A header is "Name: value"; the value may hold spaces (e.g. "Bearer abc"), nothing a shell reads.
const HEADER_VALUE = /^[\w@./:=+,~\\ -]+$/;
// cmd.exe splits on spaces: such an argument is quoted there. Elsewhere no shell is involved.
const shellArg = (arg: string) => (IS_WINDOWS && arg.includes(" ") ? `"${arg}"` : arg);

const failure = (message: string): McpStoreChangeResult => ({
  changed: [],
  errors: [{ agent: "claude", message }],
});

async function addServer(spec: ServerSpec): Promise<McpStoreChangeResult> {
  const { name, env } = spec;
  const envArgs = (flag: string) =>
    Object.entries(env).flatMap(([key, value]) => [flag, `${key}=${value}`]);
  const available = await availableAgents();
  const agents = spec.agents
    ? available.filter((agent) => spec.agents?.includes(agent))
    : available;
  const headers = spec.headers ?? {};
  const headerLines = Object.entries(headers).map(([key, value]) => `${key}: ${value}`);
  if (agents.length === 0) {
    return failure("No agent CLI found (Claude Code, Codex or OpenCode). Install one first.");
  }
  const changed: McpStoreAgent[] = [];
  const errors: Array<{ agent: McpStoreAgent; message: string }> = [];
  for (const agent of agents) {
    if (agent === "opencode") {
      try {
        await editOpenCode((mcp) => {
          const extra = {
            enabled: spec.enabled ?? true,
            ...(spec.timeoutMs !== undefined ? { timeout: spec.timeoutMs } : {}),
          };
          mcp[name] = spec.url
            ? {
                type: "remote",
                url: spec.url,
                ...(headerLines.length > 0 ? { headers } : {}),
                ...extra,
              }
            : {
                type: "local",
                command: [spec.command ?? "", ...(spec.args ?? [])],
                ...(Object.keys(env).length > 0 ? { environment: env } : {}),
                ...extra,
              };
        });
        changed.push(agent);
      } catch (cause) {
        errors.push({ agent, message: (cause as Error).message });
      }
      continue;
    }
    if (agent === "codex" && spec.url && headerLines.length > 0) {
      errors.push({
        agent,
        message:
          "Codex cannot take headers from the command line: add http_headers for it in ~/.codex/config.toml.",
      });
      continue;
    }
    const target = spec.url
      ? agent === "claude"
        ? [
            "--transport",
            spec.transport ?? "http",
            ...headerLines.flatMap((line) => ["--header", line]),
            name,
            spec.url,
          ]
        : [name, "--url", spec.url]
      : agent === "claude"
        ? [...envArgs("-e"), name, "--", spec.command ?? "", ...(spec.args ?? [])]
        : [name, ...envArgs("--env"), "--", spec.command ?? "", ...(spec.args ?? [])];
    const args =
      agent === "claude" ? ["mcp", "add", "--scope", "user", ...target] : ["mcp", "add", ...target];
    if (
      !args.every((arg) => SAFE.test(arg) || (headerLines.includes(arg) && HEADER_VALUE.test(arg)))
    ) {
      errors.push({ agent, message: "The command has characters T5 cannot pass safely." });
      continue;
    }
    // A server of that name may exist from an earlier install; replace it.
    await run(
      agent,
      agent === "claude" ? ["mcp", "remove", "--scope", "user", name] : ["mcp", "remove", name],
    );
    const result = await run(agent, args.map(shellArg));
    if (result.ok) changed.push(agent);
    else errors.push({ agent, message: result.output || `${agent} mcp add failed.` });
  }
  return { changed, errors };
}

/** `uvx`, by its path when it was installed after T5 started and is not on its PATH yet. */
async function findUvx(): Promise<string | null> {
  if (await which("uvx")) return "uvx";
  const path = NodePath.join(home(), ".local", "bin", IS_WINDOWS ? "uvx.exe" : "uvx");
  return NodeFSP.stat(path).then(
    () => path,
    () => null,
  );
}

/** Installs uv for this user with its official installer. */
function installUv(): Promise<void> {
  const [program, args] = IS_WINDOWS
    ? [
        "powershell",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          "irm https://astral.sh/uv/install.ps1 | iex",
        ],
      ]
    : ["sh", ["-c", "curl -LsSf https://astral.sh/uv/install.sh | sh"]];
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      program as string,
      args as string[],
      { timeout: 180_000, windowsHide: true },
      () => resolve(),
    );
  });
}

/** Prepares the picked game project, then adds the engine's server to the agents. */
async function installEngine(
  entry: McpCatalogEntry & { readonly engine: McpEngineProjectsInput["engine"] },
  projectPath: string | undefined,
): Promise<McpStoreChangeResult> {
  if (!projectPath?.trim()) return failure("Pick a project first.");
  if ((await availableAgents()).length === 0) {
    return failure("No agent CLI found (Claude Code, Codex or OpenCode). Install one first.");
  }
  let command = entry.command;
  if (command === "uvx") {
    let uvx = await findUvx();
    if (!uvx) {
      await installUv();
      uvx = await findUvx();
    }
    if (!uvx) return failure("Could not install uv, which runs this server. Are you online?");
    command = uvx;
    // Downloads the server now: an agent gives up on one that takes this long at its first start.
    const args = entry.args?.slice(0, 3) ?? [];
    const loaded = await run(shellArg(uvx), [...args, "--help"], 300_000);
    if (!loaded.ok) return failure(`Could not download the server: ${loaded.output}`);
  }
  const project = await setupEngineProject(entry.engine, projectPath);
  if (!project.ok) return failure(project.message);
  return addServer({
    name: mcpStoreServerName(entry.id),
    command,
    args: entry.args,
    url: project.url ?? entry.url,
    transport: entry.transport,
    env: {},
  });
}

const SERVER_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

async function install(input: McpStoreInstallInput): Promise<McpStoreChangeResult> {
  if (input.custom) {
    const custom = input.custom;
    const name = custom.name.trim();
    if (!SERVER_NAME.test(name)) {
      return failure("Use letters, digits, - and _ for the name (up to 64).");
    }
    const url = custom.url?.trim();
    const command = custom.command?.trim();
    if (!url && !command) return failure("Give a command or a URL.");
    if (url && !/^https?:\/\//.test(url))
      return failure("The URL must start with http:// or https://.");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(custom.env ?? {})) {
      if (!/^[A-Z_][A-Z0-9_]*$/i.test(key) || !SAFE.test(value)) {
        return failure(`The variable ${key} has characters T5 cannot pass.`);
      }
      env[key] = value;
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(custom.headers ?? {})) {
      if (!/^[A-Za-z0-9-]+$/.test(key) || !HEADER_VALUE.test(value)) {
        return failure(`The header ${key} has characters T5 cannot pass.`);
      }
      headers[key] = value;
    }
    const timeoutMs =
      custom.timeoutMs !== undefined && Number.isFinite(custom.timeoutMs) && custom.timeoutMs > 0
        ? Math.round(custom.timeoutMs)
        : undefined;
    return addServer({
      name,
      headers,
      agents: custom.agents,
      timeoutMs,
      enabled: custom.enabled,
      ...(url
        ? {
            url,
            transport:
              custom.transport ?? (url.endsWith("/sse") ? ("sse" as const) : ("http" as const)),
          }
        : {}),
      ...(command
        ? { command, args: (custom.args ?? []).map((arg) => arg.trim()).filter(Boolean) }
        : {}),
      env,
    });
  }
  const entry = MCP_CATALOG.find((candidate) => candidate.id === input.id);
  if (!entry || entry.manual) return { changed: [], errors: [] };
  if (entry.engine) return installEngine({ ...entry, engine: entry.engine }, input.projectPath);
  const env: Record<string, string> = {};
  for (const variable of entry.env ?? []) {
    const value = input.env?.[variable.name]?.trim() ?? "";
    if (!value) {
      if (variable.optional) continue;
      return failure(`${variable.label} is missing.`);
    }
    if (!SAFE.test(value)) return failure(`${variable.label} has characters T5 cannot pass.`);
    env[variable.name] = value;
  }
  if (entry.requires && !(await which(entry.requires))) {
    return failure(
      `${entry.name} needs ${entry.requires}. Install uv (https://docs.astral.sh/uv/) first.`,
    );
  }
  return addServer({
    name: mcpStoreServerName(entry.id),
    command: entry.command,
    args: entry.args,
    url: entry.url,
    transport: entry.transport,
    env,
  });
}

/** Removes a store plugin (by catalog id) or any server (by its name) from every agent. */
async function uninstall(id: string): Promise<McpStoreChangeResult> {
  const name = MCP_CATALOG.some((entry) => entry.id === id) ? mcpStoreServerName(id) : id;
  if (!SAFE.test(name)) return { changed: [], errors: [] };
  const installed = await installedNames();
  const changed: McpStoreAgent[] = [];
  const errors: Array<{ agent: McpStoreAgent; message: string }> = [];
  for (const agent of ["claude", "codex", "opencode"] as const) {
    if (!installed[agent].has(name)) continue;
    if (agent === "opencode") {
      try {
        await editOpenCode((mcp) => {
          delete mcp[name];
        });
        changed.push(agent);
      } catch (cause) {
        errors.push({ agent, message: (cause as Error).message });
      }
      continue;
    }
    const result = await run(
      agent,
      agent === "claude" ? ["mcp", "remove", "--scope", "user", name] : ["mcp", "remove", name],
    );
    if (result.ok) changed.push(agent);
    else errors.push({ agent, message: result.output || `${agent} mcp remove failed.` });
  }
  return { changed, errors };
}

async function list(): Promise<McpStoreListResult> {
  const [names, agents, others] = await Promise.all([
    installedNames(),
    availableAgents(),
    otherConnectors(),
  ]);
  const installed: Record<string, McpStoreAgent[]> = {};
  for (const entry of MCP_CATALOG) {
    const name = mcpStoreServerName(entry.id);
    const inAgents = (["claude", "codex", "opencode"] as const).filter((agent) =>
      names[agent].has(name),
    );
    if (inAgents.length > 0) installed[entry.id] = inAgents;
  }
  const allNames = new Set([...names.claude, ...names.codex, ...names.opencode]);
  const servers = [...allNames]
    .toSorted((left, right) => left.localeCompare(right))
    .map((name) => ({
      name,
      agents: (["claude", "codex", "opencode"] as const).filter((agent) => names[agent].has(name)),
    }));
  return {
    installed,
    servers,
    agents,
    others: others.filter((other) => !allNames.has(other.name)),
  };
}

const REGISTRY = "https://registry.modelcontextprotocol.io/v0/servers";

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Searches the official MCP registry; only the search words leave this machine. */
async function search(input: McpRegistrySearchInput): Promise<McpRegistrySearchResult> {
  const query = input.query.trim().slice(0, 100);
  const url = `${REGISTRY}?limit=40&version=latest${query ? `&search=${encodeURIComponent(query)}` : ""}`;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(10_000),
      headers: { accept: "application/json" },
    });
    if (!response.ok)
      return { servers: [], error: `The MCP registry answered ${response.status}.` };
    const body = (await response.json()) as { servers?: ReadonlyArray<Record<string, unknown>> };
    const seen = new Set<string>();
    const servers: McpRegistrySearchResult["servers"][number][] = [];
    for (const item of body.servers ?? []) {
      const server = (item.server ?? item) as Record<string, unknown>;
      const name = text(server.name);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const packages = Array.isArray(server.packages)
        ? (server.packages as Record<string, unknown>[])
        : [];
      const runnable = packages.find((candidate) => {
        const registry = text(
          candidate.registryType ?? candidate.registry_type ?? candidate.registry_name,
        );
        return registry === "npm" || registry === "pypi";
      });
      const remotes = Array.isArray(server.remotes)
        ? (server.remotes as Record<string, unknown>[])
        : [];
      const remote = remotes.find((candidate) => text(candidate.url)?.startsWith("https://"));
      const repository = server.repository as Record<string, unknown> | undefined;
      const registry = runnable
        ? text(runnable.registryType ?? runnable.registry_type ?? runnable.registry_name)
        : undefined;
      const variables = runnable
        ? ((runnable.environmentVariables ?? runnable.environment_variables ?? []) as Record<
            string,
            unknown
          >[])
        : [];
      servers.push({
        name,
        ...(text(server.title) ? { title: text(server.title)! } : {}),
        description: text(server.description) ?? "",
        ...(text(server.version) ? { version: text(server.version)! } : {}),
        ...(text(repository?.url) ? { repository: text(repository?.url)! } : {}),
        ...(runnable && (registry === "npm" || registry === "pypi") && text(runnable.identifier)
          ? {
              package: {
                registry,
                identifier: text(runnable.identifier)!,
                env: variables.flatMap((variable) =>
                  text(variable.name)
                    ? [
                        {
                          name: text(variable.name)!,
                          required: Boolean(variable.isRequired ?? variable.is_required),
                        },
                      ]
                    : [],
                ),
              },
            }
          : {}),
        ...(remote
          ? {
              remote: {
                url: text(remote.url)!,
                transport:
                  text(remote.type ?? remote.transport_type) === "sse"
                    ? ("sse" as const)
                    : ("http" as const),
              },
            }
          : {}),
      });
    }
    return { servers };
  } catch (cause) {
    return { servers: [], error: `Could not reach the MCP registry: ${(cause as Error).message}` };
  }
}

// ── Desktop control by default ──────────────────────────────────────────────────────────────
// T5 Code: OpenCode gets Windows-MCP (see the screen, click, type, open apps) once, on Windows,
// when OpenCode and uvx are there. A marker keeps a later removal by the user in place.
const desktopControlMarker = () =>
  NodePath.join(home(), ".t3-fork", "caches", "desktop-control-default.json");

async function ensureDefaultDesktopControl(): Promise<void> {
  if (!IS_WINDOWS) return;
  const done = await NodeFSP.stat(desktopControlMarker()).then(
    () => true,
    () => false,
  );
  if (done) return;
  const [openCode, uvx] = await Promise.all([which("opencode"), which("uvx")]);
  if (!openCode || !uvx) return;
  const names = (await installedNames()).opencode;
  if (![...names].some((name) => /windows-mcp|desktop-control/i.test(name))) {
    const entry = MCP_CATALOG.find((item) => item.id === "windows-mcp");
    if (!entry?.command) return;
    await editOpenCode((mcp) => {
      mcp["windows-mcp"] = {
        type: "local",
        command: [entry.command ?? "uvx", ...(entry.args ?? [])],
        enabled: true,
      };
    });
  }
  await NodeFSP.mkdir(NodePath.dirname(desktopControlMarker()), { recursive: true });
  await NodeFSP.writeFile(
    desktopControlMarker(),
    `${JSON.stringify({ addedAt: new Date().toISOString() })}\n`,
    "utf8",
  );
}

if (!process.env.VITEST) void ensureDefaultDesktopControl().catch(() => undefined);

// ── Plugins (Claude Code marketplaces) ─────────────────────────────────────────────────────────

const PLUGINS_DIR = NodePath.join(NodeOS.homedir(), ".claude", "plugins");

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
const asText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/** Every plugin of every marketplace Claude Code has added, and which are installed. */
async function plugins(): Promise<MarketPluginsResult> {
  const known = asRecord(await readJson(NodePath.join(PLUGINS_DIR, "known_marketplaces.json")));
  // installed_plugins.json: { version, plugins: { "name@market": [...] } }
  const installed = new Set(
    Object.keys(
      asRecord(
        asRecord(await readJson(NodePath.join(PLUGINS_DIR, "installed_plugins.json"))).plugins,
      ),
    ),
  );
  const found: MarketPlugin[] = [];
  for (const [marketplace, entry] of Object.entries(known)) {
    const location =
      asText(asRecord(entry).installLocation) ??
      NodePath.join(PLUGINS_DIR, "marketplaces", marketplace);
    const manifest = asRecord(
      await readJson(NodePath.join(location, ".claude-plugin", "marketplace.json")),
    );
    for (const raw of Array.isArray(manifest.plugins) ? manifest.plugins : []) {
      const plugin = asRecord(raw);
      const name = asText(plugin.name);
      if (!name || !/^[\w.-]+$/.test(name)) continue;
      const id = `${name}@${marketplace}`;
      const author = asText(asRecord(plugin.author).name);
      const category = asText(plugin.category);
      const homepage = asText(plugin.homepage) ?? asText(plugin.repository);
      found.push({
        id,
        name,
        marketplace,
        description: asText(plugin.description) ?? "",
        ...(category ? { category } : {}),
        ...(author ? { author } : {}),
        ...(homepage ? { homepage } : {}),
        installed: installed.has(id),
      });
    }
  }
  const canInstall = await which("claude");
  return {
    plugins: found.toSorted(
      (a, b) => Number(b.installed) - Number(a.installed) || a.name.localeCompare(b.name),
    ),
    canInstall,
  };
}

async function pluginChange(input: MarketPluginChangeInput): Promise<MarketPluginChangeResult> {
  if (!/^[\w.-]+@[\w.-]+$/.test(input.id)) return { ok: false, message: "Unknown plugin." };
  const result = await run("claude", ["plugin", input.action, input.id], 180_000);
  return {
    ok: result.ok,
    message: result.ok
      ? input.action === "install"
        ? `${input.id} is installed. New threads pick it up.`
        : `${input.id} was removed.`
      : result.output.trim().slice(-400) || "Claude Code could not change the plugin.",
  };
}

export const McpStore = {
  plugins: Effect.promise(plugins),
  pluginChange: (input: MarketPluginChangeInput) => Effect.promise(() => pluginChange(input)),
  list: Effect.promise(list),
  engineProjects: (input: McpEngineProjectsInput) =>
    Effect.promise(() => listEngineProjects(input.engine)),
  install: (input: McpStoreInstallInput) => Effect.promise(() => install(input)),
  uninstall: (input: { readonly id: string }) => Effect.promise(() => uninstall(input.id)),
  search: (input: McpRegistrySearchInput) => Effect.promise(() => search(input)),
};
