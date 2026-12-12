// T5 Code: Connectors (MCP servers) and Skills. A store of MCP servers for apps, chat channels, media, data and dev tools; a
// live search of the official MCP registry (thousands more); and a manager for every server the
// agents have, including ones added by hand. Installing adds the server to Claude Code, Codex and
// OpenCode at once, so every agent and workflow can use it.
import {
  MCP_CATALOG,
  SKILL_CATALOG,
  type McpCatalogCategory,
  type McpCatalogEntry,
  type McpRegistryServer,
  type McpStoreAgent,
  type McpStoreInstallInput,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import {
  AppWindowIcon,
  BlocksIcon,
  BrainIcon,
  BriefcaseIcon,
  CheckIcon,
  Code2Icon,
  DatabaseIcon,
  ExternalLinkIcon,
  FolderIcon,
  GlobeIcon,
  ImageIcon,
  MessageCircleIcon,
  MonitorIcon,
  PaletteIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  WalletIcon,
} from "lucide-react";
import { useState, type ComponentType } from "react";

import { ensureLocalApi } from "../../localApi";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { AbilitiesView, InstalledSkillsSection } from "./AbilitiesStore";
import { githubRepoOf, StoreLogoTile, StorePreview } from "./StorePreview";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

type IconComponent = ComponentType<{ className?: string }>;

const CATEGORY: Record<
  McpCatalogCategory,
  { readonly label: string; readonly icon: IconComponent }
> = {
  chat: { label: msg("Chat") as string, icon: MessageCircleIcon },
  productivity: { label: msg("Productivity") as string, icon: BriefcaseIcon },
  web: { label: msg("Web & search") as string, icon: SearchIcon },
  media: { label: msg("Images & voice") as string, icon: ImageIcon },
  design: { label: msg("Design") as string, icon: PaletteIcon },
  dev: { label: msg("Developer") as string, icon: Code2Icon },
  data: { label: msg("Data") as string, icon: DatabaseIcon },
  finance: { label: msg("Payments") as string, icon: WalletIcon },
  browser: { label: msg("Browser") as string, icon: GlobeIcon },
  desktop: { label: msg("Desktop") as string, icon: MonitorIcon },
  files: { label: msg("Files") as string, icon: FolderIcon },
  thinking: { label: msg("Thinking") as string, icon: BrainIcon },
};

const AGENT_LABEL: Record<McpStoreAgent, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
};

type CustomServer = NonNullable<McpStoreInstallInput["custom"]>;

// Packages the connectors above already offer, so the registry does not list them twice.
const CONNECTOR_PACKAGES = new Set(
  MCP_CATALOG.flatMap((entry) => [
    ...(entry.args ?? []).map((arg) => arg.replace(/@latest$/, "")),
    ...(entry.url ? [entry.url] : []),
  ]),
);

/**
 * Registry results without the duplicates of a connector and without the old reference servers
 * (modelcontextprotocol/servers): those share one repository picture and the useful ones are
 * connectors already.
 */
function registryResults(
  servers: ReadonlyArray<McpRegistryServer>,
): ReadonlyArray<McpRegistryServer> {
  return servers.filter((server) => {
    if (/modelcontextprotocol\/servers/i.test(server.repository ?? "")) return false;
    if (server.package && CONNECTOR_PACKAGES.has(server.package.identifier)) return false;
    if (server.remote && CONNECTOR_PACKAGES.has(server.remote.url)) return false;
    return Boolean(server.package ?? server.remote);
  });
}

function logoUrl(logo: string): string {
  return logo.startsWith("https://") ? logo : `https://cdn.simpleicons.org/${logo}`;
}

/** The app's logo (Simple Icons) on a white tile, or the category icon. */
function PluginLogo(props: {
  readonly logo?: string | undefined;
  readonly fallback: IconComponent;
}) {
  const [failed, setFailed] = useState(false);
  const Fallback = props.fallback;
  if (props.logo && !failed) {
    return (
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-white p-1.5">
        <img
          src={logoUrl(props.logo)}
          alt=""
          className="size-full"
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </span>
    );
  }
  return (
    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted">
      <Fallback className="size-4" />
    </span>
  );
}

function openLink(url: string) {
  void ensureLocalApi().shell.openExternal(url);
}

function EnvFields(props: {
  readonly fields: ReadonlyArray<{ readonly name: string; readonly label: string }>;
  readonly values: Record<string, string>;
  readonly onChange: (values: Record<string, string>) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-1.5">
      {props.fields.map((field) => (
        <Input
          key={field.name}
          type="password"
          autoComplete="off"
          placeholder={field.label}
          value={props.values[field.name] ?? ""}
          onChange={(event) =>
            props.onChange({ ...props.values, [field.name]: event.target.value })
          }
        />
      ))}
      <span className="text-xs text-muted-foreground">
        {gt`Stored in each agent's own MCP config on this computer.`}
      </span>
    </div>
  );
}

function StoreCard(props: {
  readonly entry: McpCatalogEntry;
  readonly installed: boolean;
  readonly busy: boolean;
  readonly onInstall: (env: Record<string, string>) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { entry } = props;
  const [env, setEnv] = useState<Record<string, string>>({});
  const [asking, setAsking] = useState(false);
  const needsEnv = (entry.env?.length ?? 0) > 0;
  return (
    <div className="group flex flex-col overflow-hidden rounded-xl bg-muted/40 transition-colors hover:bg-muted/70">
      <StorePreview
        toneKey={entry.category}
        repo={entry.homepage.includes("/tree/") ? null : githubRepoOf(entry.homepage)}
        fallback={CATEGORY[entry.category].icon}
      />
      <div className="flex flex-1 flex-col gap-2 px-3 pb-3">
        <div className="flex items-end justify-between gap-2">
          <StoreLogoTile
            src={entry.logo ? logoUrl(entry.logo) : null}
            fallback={CATEGORY[entry.category].icon}
          />
          <span className="flex items-center gap-1 pt-2">
            {props.installed ? (
              <Badge variant="success">
                <CheckIcon aria-hidden />
                {gt`Installed`}
              </Badge>
            ) : null}
            {entry.url ? <Badge variant="outline">{gt`Hosted`}</Badge> : null}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Website`}
              onClick={() => openLink(entry.homepage)}
            >
              <ExternalLinkIcon className="size-3.5" aria-hidden />
            </Button>
          </span>
        </div>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-sm font-semibold">{entry.name}</span>
          <span className="line-clamp-2 text-xs text-muted-foreground">{entry.description}</span>
          {entry.requires ? (
            <span className="text-xs text-muted-foreground">
              {gt`Needs ${{ program: entry.requires }}`}
            </span>
          ) : null}
        </div>
        {asking && needsEnv ? (
          <EnvFields fields={entry.env ?? []} values={env} onChange={setEnv} />
        ) : null}
        <div className="mt-auto flex items-center justify-end gap-2 pt-1">
          <span className="me-auto truncate text-xs text-muted-foreground">
            {resolve(CATEGORY[entry.category].label)}
          </span>
          {props.installed ? (
            <Button size="xs" variant="outline" disabled={props.busy} onClick={props.onRemove}>
              {gt`Remove`}
            </Button>
          ) : null}
          {entry.manual ? (
            <Button size="xs" variant="outline" onClick={() => openLink(entry.homepage)}>
              {gt`Setup guide`}
            </Button>
          ) : (
            <Button
              size="xs"
              disabled={props.busy}
              onClick={() => {
                if (needsEnv && !asking) {
                  setAsking(true);
                  return;
                }
                props.onInstall(env);
              }}
            >
              {props.installed ? gt`Reinstall` : gt`Install`}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/** A server name the agents accept, from a registry name such as `io.github.owner/server`. */
function serverNameFor(server: McpRegistryServer): string {
  const last = server.name.split("/").at(-1) ?? server.name;
  return last
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 60);
}

function registryInstall(server: McpRegistryServer, env: Record<string, string>): CustomServer {
  const name = serverNameFor(server) || "plugin";
  if (server.package) {
    const pkg = server.package;
    return {
      name,
      command: pkg.registry === "npm" ? "npx" : "uvx",
      args: pkg.registry === "npm" ? ["-y", pkg.identifier] : [pkg.identifier],
      env,
    };
  }
  return { name, url: server.remote?.url ?? "" };
}

function RegistryCard(props: {
  readonly server: McpRegistryServer;
  readonly installed: boolean;
  readonly busy: boolean;
  readonly onInstall: (custom: CustomServer) => void;
}) {
  const gt = useGT();
  const { server } = props;
  const [env, setEnv] = useState<Record<string, string>>({});
  const [asking, setAsking] = useState(false);
  const fields = (server.package?.env ?? []).map((variable) => ({
    name: variable.name,
    label: variable.required ? variable.name : `${variable.name} (${gt`optional`})`,
  }));
  const installable = Boolean(server.package ?? server.remote);
  return (
    <div className="flex flex-col overflow-hidden rounded-xl bg-muted/40 transition-colors hover:bg-muted/70">
      <StorePreview
        toneKey={server.name}
        repo={githubRepoOf(server.repository ?? undefined)}
        fallback={BlocksIcon}
      />
      <div className="flex flex-1 flex-col gap-2 p-3">
        <div className="flex items-start gap-3">
          <PluginLogo fallback={BlocksIcon} />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
              {server.title ?? server.name}
              {props.installed ? (
                <Badge variant="secondary">
                  <CheckIcon className="me-0.5 size-3" aria-hidden />
                  {gt`Installed`}
                </Badge>
              ) : null}
              {server.package ? (
                <Badge variant="outline">{server.package.registry}</Badge>
              ) : server.remote ? (
                <Badge variant="outline">{gt`Hosted`}</Badge>
              ) : null}
            </span>
            <span className="truncate text-xs text-muted-foreground">{server.name}</span>
            <span className="line-clamp-2 text-xs text-muted-foreground">{server.description}</span>
          </div>
          {server.repository ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Website`}
              onClick={() => {
                if (server.repository) openLink(server.repository);
              }}
            >
              <ExternalLinkIcon className="size-3.5" aria-hidden />
            </Button>
          ) : null}
        </div>
        {asking && fields.length > 0 ? (
          <EnvFields fields={fields} values={env} onChange={setEnv} />
        ) : null}
        <div className="mt-auto flex justify-end">
          <Button
            size="xs"
            disabled={props.busy || !installable}
            onClick={() => {
              if (fields.length > 0 && !asking) {
                setAsking(true);
                return;
              }
              const filled = Object.fromEntries(
                Object.entries(env).filter(([, value]) => value.trim().length > 0),
              );
              props.onInstall(registryInstall(server, filled));
            }}
          >
            {installable ? gt`Install` : gt`No package`}
          </Button>
        </div>
      </div>
    </div>
  );
}

type CustomTransport = "stdio" | "http" | "sse";

/** "KEY=value" (or "Name: value" for headers) per line into a record; blank lines skipped. */
function parsePairs(text: string, separator: "=" | ":"): Record<string, string> {
  const pairs: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const at = line.indexOf(separator);
    if (at > 0) pairs[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return pairs;
}

/** T5 Code: a custom MCP server with every setting the agents take. */
function CustomServerForm(props: {
  readonly busy: boolean;
  readonly agents: ReadonlyArray<McpStoreAgent>;
  readonly onAdd: (custom: CustomServer) => void;
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<CustomTransport>("stdio");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [url, setUrl] = useState("");
  const [envText, setEnvText] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [agents, setAgents] = useState<ReadonlyArray<McpStoreAgent>>(props.agents);
  const [timeout, setTimeoutText] = useState("");
  const [enabled, setEnabled] = useState(true);
  const stdio = transport === "stdio";
  // A whole command line pasted into the command field splits into command and arguments.
  const commandParts = command.trim().split(/\s+/).filter(Boolean);
  const args = [
    ...commandParts.slice(1),
    ...argsText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  ];
  const timeoutMs = Number(timeout);
  const ready =
    name.trim().length > 0 &&
    agents.length > 0 &&
    (stdio ? commandParts.length > 0 : /^https?:\/\/\S+$/.test(url.trim()));
  const label = "grid gap-1 text-xs text-muted-foreground";
  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        const env = parsePairs(envText, "=");
        props.onAdd({
          name: name.trim(),
          agents,
          enabled,
          ...(timeout.trim() && timeoutMs > 0 ? { timeoutMs } : {}),
          ...(stdio
            ? { command: commandParts[0] ?? "", args, env }
            : {
                url: url.trim(),
                transport,
                env,
                headers: parsePairs(headersText, ":"),
              }),
        });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-[12rem_1fr]">
        <label className={label}>
          {gt`Name`}
          <Input
            placeholder={gt`e.g. my-tools`}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <div className={label}>
          {gt`Transport`}
          <ToggleGroup
            value={[transport]}
            onValueChange={(value) => {
              const next = value[0] as CustomTransport | undefined;
              if (next) setTransport(next);
            }}
            className="w-max"
          >
            <Toggle value="stdio">{gt`Command (stdio)`}</Toggle>
            <Toggle value="http">{gt`HTTP`}</Toggle>
            <Toggle value="sse">{gt`SSE`}</Toggle>
          </ToggleGroup>
        </div>
      </div>
      {stdio ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={label}>
            {gt`Command`}
            <Input
              placeholder={gt`npx -y @scope/server`}
              value={command}
              onChange={(event) => setCommand(event.target.value)}
            />
          </label>
          <label className={label}>
            {gt`More arguments, one per line`}
            <Textarea
              rows={2}
              placeholder={gt`--port\n3000`}
              value={argsText}
              onChange={(event) => setArgsText(event.target.value)}
            />
          </label>
        </div>
      ) : (
        <label className={label}>
          {gt`URL`}
          <Input
            placeholder={
              transport === "sse" ? "https://example.com/sse" : "https://example.com/mcp"
            }
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>
          {gt`Environment variables, one KEY=value per line`}
          <Textarea
            rows={2}
            placeholder={gt`API_KEY=your key`}
            value={envText}
            onChange={(event) => setEnvText(event.target.value)}
          />
        </label>
        {stdio ? null : (
          <label className={label}>
            {gt`Headers, one Name: value per line`}
            <Textarea
              rows={2}
              placeholder={gt`Authorization: Bearer your token`}
              value={headersText}
              onChange={(event) => setHeadersText(event.target.value)}
            />
          </label>
        )}
      </div>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
        <div className={label}>
          {gt`Add to`}
          <ToggleGroup
            multiple
            value={[...agents]}
            onValueChange={(value) => setAgents(value as McpStoreAgent[])}
            className="w-max"
          >
            {props.agents.map((agent) => (
              <Toggle key={agent} value={agent}>
                {AGENT_LABEL[agent]}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>
        <label className={label}>
          {gt`Timeout in ms (OpenCode)`}
          <Input
            className="w-32"
            inputMode="numeric"
            placeholder="5000"
            value={timeout}
            onChange={(event) => setTimeoutText(event.target.value.replace(/\D/g, ""))}
          />
        </label>
        <label className="flex h-8 items-center gap-2 text-xs text-muted-foreground">
          <Switch checked={enabled} onCheckedChange={(checked) => setEnabled(Boolean(checked))} />
          {gt`Switched on (OpenCode)`}
        </label>
        <Button size="xs" type="submit" className="ms-auto" disabled={props.busy || !ready}>
          <PlusIcon className="size-3.5" aria-hidden />
          {gt`Add connector`}
        </Button>
      </div>
    </form>
  );
}

type View = "store" | "abilities" | "registry" | "installed";

export function McpStoreSettingsPanel() {
  const gt = useGT();
  const resolve = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const query = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.mcpStoreList({ environmentId, input: {} }),
    resolve,
  );
  const install = useAtomCommand(serverEnvironment.mcpStoreInstall, { reportFailure: false });
  const uninstall = useAtomCommand(serverEnvironment.mcpStoreUninstall, { reportFailure: false });
  const [view, setView] = useState<View>("store");
  const [customOpen, setCustomOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<McpCatalogCategory | null>(null);
  const [registryQuery, setRegistryQuery] = useState("");
  const registry = useEnvironmentQuery(
    environmentId === null || view !== "registry"
      ? null
      : serverEnvironment.mcpStoreSearch({ environmentId, input: { query: registryQuery } }),
    resolve,
  );

  const change = async (id: string, action: () => ReturnType<typeof install>) => {
    setBusyId(id);
    setStatus(null);
    const result = await action();
    setBusyId(null);
    query.refresh();
    if (result._tag !== "Success") {
      setStatus(gt`That did not work. Check that T5 may manage providers.`);
      return;
    }
    const { changed, errors } = result.value;
    setStatus(
      [
        changed.length > 0
          ? gt`Done for ${{ agents: changed.map((agent) => AGENT_LABEL[agent]).join(", ") }}.`
          : null,
        ...errors.map((error) => `${AGENT_LABEL[error.agent]}: ${error.message}`),
      ]
        .filter(Boolean)
        .join(" "),
    );
  };
  const addCustom = (custom: CustomServer) => {
    if (environmentId === null) return;
    void change(custom.name, () => install({ environmentId, input: { id: "", custom } }));
  };

  const needle = search.trim().toLowerCase();
  const entries = MCP_CATALOG.filter(
    (entry) =>
      (category === null || entry.category === category) &&
      (!needle ||
        entry.name.toLowerCase().includes(needle) ||
        entry.description.toLowerCase().includes(needle) ||
        resolve(CATEGORY[entry.category].label).toLowerCase().includes(needle)),
  );
  const agents = query.data?.agents ?? [];
  const servers = query.data?.servers ?? [];
  const others = query.data?.others ?? [];
  const serverNames = new Set(servers.map((server) => server.name));
  const skillsQuery = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.skillsList({ environmentId, input: {} }),
    resolve,
  );
  const installedSkillCount = skillsQuery.data?.skills.length ?? 0;
  const busy = busyId !== null || environmentId === null;
  return (
    <SettingsPageContainer>
      <SettingsSection
        id="mcp-store"
        variant="plain"
        title={gt`Connectors`}
        icon={<BlocksIcon className="size-4" aria-hidden />}
      >
        <div className="flex flex-col gap-3 px-3 sm:px-4">
          <p className="text-sm text-muted-foreground">
            {agents.length > 0
              ? gt`Connectors link your agents to apps and services; skills teach them how to do a job. Installs for: ${{ agents: agents.map((agent) => AGENT_LABEL[agent]).join(", ") }}. New threads pick them up.`
              : gt`No agent CLI (Claude Code, Codex, OpenCode) was found on this computer yet.`}
          </p>
          <ToggleGroup
            value={[view]}
            onValueChange={(value) => {
              const next = value[0];
              if (
                next === "store" ||
                next === "abilities" ||
                next === "registry" ||
                next === "installed"
              )
                setView(next);
            }}
          >
            <Toggle value="store">{gt`Connectors (${{ count: MCP_CATALOG.length }})`}</Toggle>
            <Toggle value="abilities">{gt`Skills (${{ count: SKILL_CATALOG.length }})`}</Toggle>
            <Toggle value="registry">{gt`MCP registry`}</Toggle>
            <Toggle value="installed">
              {gt`Installed (${{ count: servers.length + others.length + installedSkillCount }})`}
            </Toggle>
          </ToggleGroup>
          {status ? <p className="text-sm">{status}</p> : null}
          {view === "store" ? (
            <>
              <Input
                placeholder={gt`Search ${{ count: MCP_CATALOG.length }} connectors`}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              <div className="flex flex-wrap gap-1.5">
                <Button
                  size="xs"
                  variant={category === null ? "secondary" : "ghost"}
                  onClick={() => setCategory(null)}
                >
                  {gt`All`}
                </Button>
                {(Object.keys(CATEGORY) as McpCatalogCategory[]).map((key) => {
                  const Icon = CATEGORY[key].icon;
                  return (
                    <Button
                      key={key}
                      size="xs"
                      variant={category === key ? "secondary" : "ghost"}
                      onClick={() => setCategory(key)}
                    >
                      <Icon className="size-3.5" />
                      {resolve(CATEGORY[key].label)}
                    </Button>
                  );
                })}
              </div>
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {entries.map((entry) => (
                  <StoreCard
                    key={entry.id}
                    entry={entry}
                    installed={(query.data?.installed[entry.id]?.length ?? 0) > 0}
                    busy={busy}
                    onInstall={(env) => {
                      if (environmentId === null) return;
                      void change(entry.id, () =>
                        install({ environmentId, input: { id: entry.id, env } }),
                      );
                    }}
                    onRemove={() => {
                      if (environmentId === null) return;
                      void change(entry.id, () =>
                        uninstall({ environmentId, input: { id: entry.id } }),
                      );
                    }}
                  />
                ))}
              </div>
              {entries.length === 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setRegistryQuery(search);
                    setView("registry");
                  }}
                >
                  {gt`Search the MCP registry for ${{ query: search }}`}
                </Button>
              ) : null}
            </>
          ) : null}
          {view === "abilities" ? <AbilitiesView /> : null}
          {view === "registry" ? (
            <>
              <form
                className="flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  setRegistryQuery(String(new FormData(event.currentTarget).get("q") ?? ""));
                }}
              >
                <Input
                  name="q"
                  defaultValue={registryQuery}
                  placeholder={gt`Search thousands of MCP servers, e.g. calendar, spotify, home assistant`}
                />
                <Button type="submit">
                  <SearchIcon className="size-4" aria-hidden />
                  {gt`Search`}
                </Button>
              </form>
              <p className="text-xs text-muted-foreground">
                {gt`From registry.modelcontextprotocol.io; only your search words are sent. Check a server before you install it.`}
              </p>
              {registry.data?.error ? (
                <p className="text-sm text-destructive">{registry.data.error}</p>
              ) : null}
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {registryResults(registry.data?.servers ?? []).map((server) => (
                  <RegistryCard
                    key={server.name}
                    server={server}
                    installed={serverNames.has(serverNameFor(server))}
                    busy={busy}
                    onInstall={addCustom}
                  />
                ))}
              </div>
              {registry.data &&
              registryResults(registry.data.servers).length === 0 &&
              !registry.data.error ? (
                <p className="text-sm text-muted-foreground">{gt`Nothing found.`}</p>
              ) : null}
            </>
          ) : null}
          {view === "installed" ? (
            <>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium">
                  {gt`Connectors (${{ count: servers.length }})`}
                </h3>
                <Button size="xs" onClick={() => setCustomOpen(true)}>
                  <PlusIcon className="size-3.5" aria-hidden />
                  {gt`Add custom MCP`}
                </Button>
              </div>
              <Dialog open={customOpen} onOpenChange={setCustomOpen}>
                <DialogPopup className="max-w-2xl">
                  <DialogHeader>
                    <DialogTitle>{gt`Add custom MCP server`}</DialogTitle>
                    <DialogDescription>
                      {gt`A command that runs on this machine (stdio) or a server URL (HTTP or SSE). It is added to the agents you pick.`}
                    </DialogDescription>
                  </DialogHeader>
                  <DialogPanel>
                    <CustomServerForm
                      key={agents.join(",")}
                      busy={busy}
                      agents={agents}
                      onAdd={(custom) => {
                        setCustomOpen(false);
                        addCustom(custom);
                      }}
                    />
                  </DialogPanel>
                </DialogPopup>
              </Dialog>
              {servers.length === 0 ? (
                <p className="text-sm text-muted-foreground">{gt`No connectors yet.`}</p>
              ) : (
                <ul className="flex flex-col divide-y divide-border/50 rounded-xl bg-muted/40">
                  {servers.map((server) => {
                    const entry = MCP_CATALOG.find(
                      (candidate) => `t5-${candidate.id}` === server.name,
                    );
                    return (
                      <li key={server.name} className="flex items-center gap-3 px-3 py-2">
                        <PluginLogo
                          logo={entry?.logo}
                          fallback={entry ? CATEGORY[entry.category].icon : AppWindowIcon}
                        />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-sm font-medium">
                            {entry?.name ?? server.name}
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            {server.name} ·{" "}
                            {server.agents.map((agent) => AGENT_LABEL[agent]).join(", ")}
                          </span>
                        </span>
                        <Button
                          size="icon-xs"
                          variant="ghost-destructive"
                          aria-label={gt`Remove ${{ name: server.name }}`}
                          disabled={busy}
                          onClick={() => {
                            if (environmentId === null) return;
                            void change(server.name, () =>
                              uninstall({ environmentId, input: { id: server.name } }),
                            );
                          }}
                        >
                          <Trash2Icon className="size-3.5" aria-hidden />
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {others.length > 0 ? (
                <>
                  <h3 className="text-sm font-medium">{gt`From other apps`}</h3>
                  <p className="text-xs text-muted-foreground">
                    {gt`Set up in the Claude app, Claude Code projects or Claude Code plugins. Change them there.`}
                  </p>
                  <ul className="flex flex-col divide-y divide-border/50 rounded-xl bg-muted/40">
                    {others.map((other) => (
                      <li
                        key={`${other.source}:${other.name}`}
                        className="flex items-center gap-3 px-3 py-2"
                      >
                        <PluginLogo fallback={AppWindowIcon} />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-sm font-medium">{other.name}</span>
                          <span className="truncate text-xs text-muted-foreground">
                            {other.source}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
              <InstalledSkillsSection />
            </>
          ) : null}
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}
