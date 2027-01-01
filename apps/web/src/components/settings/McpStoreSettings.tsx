// T5 Code: T5 Market. Connectors (MCP servers) for apps, chat channels, media, data and dev tools;
// Claude Code plugins from the marketplaces Claude Code knows; skills; and a manager for everything
// installed, including MCP servers added by hand. Installing adds the server to Claude Code, Codex and
// OpenCode at once, so every agent and workflow can use it.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MCP_CATALOG,
  type McpCatalogCategory,
  type McpCatalogEntry,
  type MarketPlugin,
  type McpStoreAgent,
  type McpStoreInstallInput,
} from "@t3tools/contracts/mcpStore";
import { SKILL_CATALOG } from "@t3tools/contracts/skillCatalog";
import { msg, useGT, useMessages } from "gt-react";
import {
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
  StoreIcon,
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
import { cn } from "~/lib/utils";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { AbilitiesView, InstalledSkillsSection } from "./AbilitiesStore";
import { EngineSetupDialog } from "./EngineSetupDialog";
import { githubRepoOf, StoreItemIcon, StoreLogoTile, StorePreview } from "./StorePreview";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { EXTRA_CONNECTORS, extraServerName, resolveExtraConnector } from "./marketExtraConnectors";

const EXTRA_IDS = new Set(EXTRA_CONNECTORS.map((entry) => entry.id));
const CATALOG: ReadonlyArray<McpCatalogEntry> = [
  ...MCP_CATALOG,
  ...EXTRA_CONNECTORS.filter((extra) => !MCP_CATALOG.some((entry) => entry.id === extra.id)),
];

/** Pictures for an item's detail view: its repository card and a shot of its homepage. */
function galleryOf(homepage: string): ReadonlyArray<string> {
  const repo = githubRepoOf(homepage);
  return [
    ...(repo ? [`https://opengraph.githubassets.com/t5/${repo}`] : []),
    `https://image.thum.io/get/width/1200/crop/750/${homepage}`,
  ];
}

function Gallery(props: { readonly images: ReadonlyArray<string>; readonly name: string }) {
  const [current, setCurrent] = useState(0);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const images = props.images.filter((image) => !failed.has(image));
  const shown = images[Math.min(current, images.length - 1)];
  if (!shown) return null;
  return (
    <div className="flex flex-col gap-2">
      <img
        src={shown}
        alt={props.name}
        referrerPolicy="no-referrer"
        className="aspect-video w-full rounded-lg bg-muted object-cover"
        onError={() => setFailed(new Set([...failed, shown]))}
      />
      {images.length > 1 ? (
        <div className="flex gap-2">
          {images.map((image, index) => (
            <button
              key={image}
              type="button"
              aria-label={`${props.name} ${index + 1}`}
              className={cn(
                "h-12 w-20 overflow-hidden rounded-md opacity-60 ring-inset transition-opacity hover:opacity-100",
                image === shown && "opacity-100 ring-2 ring-ring",
              )}
              onClick={() => setCurrent(index)}
            >
              <img
                src={image}
                alt=""
                referrerPolicy="no-referrer"
                className="size-full object-cover"
              />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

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

function logoUrl(logo: string): string {
  return logo.startsWith("https://") ? logo : `https://cdn.simpleicons.org/${logo}`;
}

/** An MCP server's name without the prefix T5 gives the ones it installs. */
const serverDisplayName = (name: string) => name.replace(/^t5-/, "");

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
  /** An engine's setup finished in its own dialog. */
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { entry } = props;
  const [settingUp, setSettingUp] = useState(false);
  const [env, setEnv] = useState<Record<string, string>>({});
  const [asking, setAsking] = useState(false);
  const [details, setDetails] = useState(false);
  const needsEnv = (entry.env?.length ?? 0) > 0;
  return (
    <div className="group flex flex-col overflow-hidden rounded-xl bg-muted/40 transition-colors hover:bg-muted/70">
      <Dialog open={details} onOpenChange={setDetails}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{entry.name}</DialogTitle>
            <DialogDescription>{entry.description}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Gallery images={galleryOf(entry.homepage)} name={entry.name} />
            {entry.command ? (
              <code className="mt-3 block rounded-md bg-muted px-2 py-1.5 text-xs">
                {[entry.command, ...(entry.args ?? [])].join(" ")}
              </code>
            ) : null}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
      {entry.engine ? (
        <EngineSetupDialog
          entry={entry}
          engine={entry.engine}
          open={settingUp}
          onOpenChange={setSettingUp}
          onInstalled={props.onChanged}
        />
      ) : null}
      <button
        type="button"
        aria-label={gt`Details for ${{ name: entry.name }}`}
        className="text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onClick={() => setDetails(true)}
      >
        <StorePreview
          toneKey={entry.category}
          repo={entry.homepage.includes("/tree/") ? null : githubRepoOf(entry.homepage)}
          fallback={CATEGORY[entry.category].icon}
        />
      </button>
      <div className="flex flex-1 flex-col gap-2 px-3 pb-3">
        <div className="flex items-end justify-between gap-2">
          <StoreLogoTile src={entry.logo ? logoUrl(entry.logo) : null} name={entry.name} />
          <span className="flex items-center gap-1 pt-2">
            {props.installed ? (
              <Badge variant="success">
                <CheckIcon aria-hidden />
                {gt`Installed`}
              </Badge>
            ) : null}
            {entry.url && !entry.engine ? <Badge variant="outline">{gt`Hosted`}</Badge> : null}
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
          {entry.engine ? (
            <Button size="xs" disabled={props.busy} onClick={() => setSettingUp(true)}>
              {props.installed ? gt`Projects` : gt`Set up`}
            </Button>
          ) : entry.manual ? (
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

type CustomTransport = "stdio" | "http" | "sse";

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

type View = "plugins" | "abilities" | "installed";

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
  const [view, setView] = useState<View>("plugins");
  const [customOpen, setCustomOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<McpCatalogCategory | null>(null);
  const pluginsQuery = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.marketPlugins({ environmentId, input: {} }),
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
  const entries = CATALOG.filter(
    (entry) =>
      (category === null || entry.category === category) &&
      (!needle ||
        entry.name.toLowerCase().includes(needle) ||
        entry.description.toLowerCase().includes(needle) ||
        resolve(CATEGORY[entry.category].label).toLowerCase().includes(needle)),
  );
  const agents = query.data?.agents ?? [];
  const servers = query.data?.servers ?? [];
  const isInstalled = (id: string) =>
    EXTRA_IDS.has(id) && !MCP_CATALOG.some((entry) => entry.id === id)
      ? servers.some((server) => server.name === extraServerName(id))
      : (query.data?.installed[id]?.length ?? 0) > 0;
  const installEntry = (entry: McpCatalogEntry, values: Record<string, string>) => {
    if (environmentId === null) return;
    if (!MCP_CATALOG.some((candidate) => candidate.id === entry.id)) {
      const missing = (entry.env ?? []).find((field) => !values[field.name]?.trim());
      if (missing) {
        setStatus(gt`${{ field: missing.label }} is missing.`);
        return;
      }
      const { args, env } = resolveExtraConnector(entry, values);
      void change(entry.id, () =>
        install({
          environmentId,
          input: {
            id: "",
            custom: {
              name: extraServerName(entry.id),
              agents,
              enabled: true,
              command: entry.command ?? "",
              args: [...args],
              env,
            },
          },
        }),
      );
      return;
    }
    void change(entry.id, () => install({ environmentId, input: { id: entry.id, env: values } }));
  };
  const others = query.data?.others ?? [];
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
        title={gt`T5 Market`}
        icon={<StoreIcon className="size-4" aria-hidden />}
      >
        <div className="flex flex-col gap-3 px-3 sm:px-4">
          <p className="text-sm text-muted-foreground">
            {agents.length > 0
              ? gt`Connectors link your agents to apps and services; skills teach them how to do a job. Installs for: ${{ agents: agents.map((agent) => AGENT_LABEL[agent]).join(", ") }}. New threads pick them up.`
              : gt`No agent CLI (Claude Code, Codex, OpenCode) was found on this computer yet.`}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              value={[view]}
              onValueChange={(value) => {
                const next = value[0];
                if (next === "plugins" || next === "abilities" || next === "installed")
                  setView(next);
              }}
            >
              <Toggle value="plugins">
                {gt`Plugins (${{ count: CATALOG.length + (pluginsQuery.data?.plugins.length ?? 0) }})`}
              </Toggle>
              <Toggle value="abilities">{gt`Skills (${{ count: SKILL_CATALOG.length }})`}</Toggle>
              <Toggle value="installed">
                {gt`Installed (${{ count: servers.length + others.length + installedSkillCount + (pluginsQuery.data?.plugins.filter((plugin) => plugin.installed).length ?? 0) }})`}
              </Toggle>
            </ToggleGroup>
            <Button size="sm" variant="outline" onClick={() => setCustomOpen(true)}>
              <PlusIcon className="size-3.5" aria-hidden />
              {gt`Custom MCP`}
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
          {status ? <p className="text-sm">{status}</p> : null}
          {view === "plugins" ? (
            <>
              <Input
                placeholder={gt`Search ${{ count: CATALOG.length + (pluginsQuery.data?.plugins.length ?? 0) }} connectors and plugins`}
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
                    installed={isInstalled(entry.id)}
                    busy={busy}
                    onInstall={(env) => installEntry(entry, env)}
                    onChanged={() => query.refresh()}
                    onRemove={() => {
                      if (environmentId === null) return;
                      const id = MCP_CATALOG.some((candidate) => candidate.id === entry.id)
                        ? entry.id
                        : extraServerName(entry.id);
                      void change(entry.id, () => uninstall({ environmentId, input: { id } }));
                    }}
                  />
                ))}
              </div>
              {entries.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {gt`No connector matches. Add any MCP server with Custom MCP.`}
                </p>
              ) : null}
            </>
          ) : null}
          {view === "abilities" ? <AbilitiesView /> : null}
          {view === "plugins" ? (
            <h3 className="mt-2 text-sm font-medium">{gt`Claude Code plugins`}</h3>
          ) : null}
          {view === "plugins" ? (
            <PluginsView
              plugins={pluginsQuery.data?.plugins}
              canInstall={pluginsQuery.data?.canInstall ?? false}
              search={search}
              onChanged={() => pluginsQuery.refresh()}
              environmentId={environmentId}
            />
          ) : null}
          {view === "installed" ? (
            <>
              <h3 className="text-sm font-medium">{gt`Connectors (${{ count: servers.length }})`}</h3>
              {servers.length === 0 ? (
                <p className="text-sm text-muted-foreground">{gt`No connectors yet.`}</p>
              ) : (
                <ul className="flex flex-col divide-y divide-border/50 rounded-xl bg-muted/40">
                  {servers.map((server) => {
                    const entry = CATALOG.find((candidate) => `t5-${candidate.id}` === server.name);
                    return (
                      <li key={server.name} className="flex items-center gap-3 px-3 py-2">
                        <StoreItemIcon
                          src={entry?.logo ? logoUrl(entry.logo) : null}
                          name={entry?.name ?? serverDisplayName(server.name)}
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
                        <StoreItemIcon name={other.name} />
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
              <InstalledPlugins
                plugins={(pluginsQuery.data?.plugins ?? []).filter((plugin) => plugin.installed)}
              />
              <InstalledSkillsSection />
            </>
          ) : null}
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function PluginCard(props: {
  readonly plugin: MarketPlugin;
  readonly busy: boolean;
  readonly canInstall: boolean;
  readonly onChange: (action: "install" | "uninstall") => void;
}) {
  const gt = useGT();
  const { plugin } = props;
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-xl bg-muted/40 p-3 transition-colors hover:bg-muted/70">
      <div className="flex items-start gap-3">
        <StoreLogoTile name={plugin.name} description={plugin.description} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 pt-3">
          <span className="truncate text-sm font-semibold">{plugin.name}</span>
          <span className="truncate text-xs text-muted-foreground">
            {[plugin.author, plugin.marketplace].filter(Boolean).join(" · ")}
          </span>
        </div>
        {plugin.installed ? (
          <Badge variant="success" className="mt-3 shrink-0">
            <CheckIcon aria-hidden />
            {gt`Installed`}
          </Badge>
        ) : null}
      </div>
      <span className="line-clamp-2 text-xs text-muted-foreground">{plugin.description}</span>
      <div className="mt-auto flex items-center justify-end gap-2">
        {plugin.category ? (
          <span className="me-auto truncate text-xs text-muted-foreground">{plugin.category}</span>
        ) : null}
        {plugin.homepage ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Website`}
            onClick={() => openLink(plugin.homepage ?? "")}
          >
            <ExternalLinkIcon className="size-3.5" aria-hidden />
          </Button>
        ) : null}
        <Button
          size="xs"
          variant={plugin.installed ? "outline" : "default"}
          disabled={props.busy || !props.canInstall}
          onClick={() => props.onChange(plugin.installed ? "uninstall" : "install")}
        >
          {plugin.installed ? gt`Remove` : gt`Install`}
        </Button>
      </div>
    </div>
  );
}

/** Claude Code plugins from every marketplace Claude Code knows; one click installs one. */
function PluginsView(props: {
  readonly plugins: ReadonlyArray<MarketPlugin> | undefined;
  readonly canInstall: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly onChanged: () => void;
  /** The market's one search box, shared with the connectors. */
  readonly search: string;
}) {
  const gt = useGT();
  const change = useAtomCommand(serverEnvironment.marketPluginChange, { reportFailure: false });
  const { search } = props;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const needle = search.trim().toLowerCase();
  const plugins = (props.plugins ?? []).filter(
    (plugin) =>
      !needle ||
      plugin.name.toLowerCase().includes(needle) ||
      plugin.description.toLowerCase().includes(needle) ||
      (plugin.category ?? "").toLowerCase().includes(needle),
  );
  const run = async (plugin: MarketPlugin, action: "install" | "uninstall") => {
    if (props.environmentId === null) return;
    setBusyId(plugin.id);
    setStatus(null);
    const result = await change({
      environmentId: props.environmentId,
      input: { id: plugin.id, action },
    });
    setBusyId(null);
    setStatus(result._tag === "Success" ? result.value.message : gt`That did not work.`);
    props.onChanged();
  };
  if (!props.plugins)
    return <p className="text-sm text-muted-foreground">{gt`Loading plugins…`}</p>;
  return (
    <>
      {props.canInstall ? null : (
        <p className="text-xs text-warning-foreground">
          {gt`Plugins install through Claude Code. Install Claude Code to add them.`}
        </p>
      )}
      {status ? <p className="text-sm">{status}</p> : null}
      {props.plugins.length > 0 && plugins.length === 0 ? (
        <p className="text-sm text-muted-foreground">{gt`No plugin matches.`}</p>
      ) : null}
      {props.plugins.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {gt`No plugin marketplace yet. Add one in Claude Code with /plugin marketplace add.`}
        </p>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {plugins.map((plugin) => (
          <PluginCard
            key={plugin.id}
            plugin={plugin}
            busy={busyId !== null}
            canInstall={props.canInstall}
            onChange={(action) => void run(plugin, action)}
          />
        ))}
      </div>
    </>
  );
}

function InstalledPlugins(props: { readonly plugins: ReadonlyArray<MarketPlugin> }) {
  const gt = useGT();
  if (props.plugins.length === 0) return null;
  return (
    <>
      <h3 className="text-sm font-medium">{gt`Plugins (${{ count: props.plugins.length }})`}</h3>
      <ul className="flex flex-col divide-y divide-border/50 rounded-xl bg-muted/40">
        {props.plugins.map((plugin) => (
          <li key={plugin.id} className="flex items-center gap-3 px-3 py-2">
            <StoreItemIcon name={plugin.name} description={plugin.description} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm font-medium">{plugin.name}</span>
              <span className="truncate text-xs text-muted-foreground">{plugin.marketplace}</span>
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
