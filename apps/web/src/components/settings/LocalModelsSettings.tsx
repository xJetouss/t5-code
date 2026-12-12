// T5 Code: Local models. The runtimes found on this computer (Ollama, LM Studio, Bionic, Jan,
// Strata, Magnitude), their models with a plan for VRAM (hot), RAM (warm) and SSD (cold) and an
// estimated speed, and a download store with top picks for this hardware. Running runtimes are added
// as providers once, so their models show up in the model picker.
import {
  type EnvironmentId,
  type LocalCatalogModel,
  type LocalDownload,
  type LocalRuntime,
  type LocalTierPlan,
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import { useGT, useMessages } from "gt-react";
import {
  SearchIcon,
  ZapIcon,
  CheckIcon,
  CpuIcon,
  DownloadIcon,
  ExternalLinkIcon,
  HardDriveIcon,
  LayersIcon,
  MemoryStickIcon,
  StarIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { PRESET_LOGOS } from "../../customProviderLogos";
import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { StoreLogoTile } from "./StorePreview";
import { modelFamilyLogo } from "../../modelFamilyLogos";

const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const AUTO_ADDED_KEY = "t5:local-runtimes-added:v1";

const RUNTIME_LOGO: Record<string, string | undefined> = {
  ollama: PRESET_LOGOS.ollama,
  lmstudio: PRESET_LOGOS.lmstudio,
  bionic: PRESET_LOGOS.bionic,
};

function openExternal(url: string) {
  void ensureLocalApi().shell.openExternal(url);
}

/** A bar split into the three tiers: VRAM hot, RAM warm, SSD cold. */
function TierBar({ plan }: { readonly plan: LocalTierPlan }) {
  const gt = useGT();
  const total = plan.vramGb + plan.ramGb + plan.ssdGb || 1;
  const part = (value: number) => `${(value / total) * 100}%`;
  return (
    <div className="grid gap-1">
      <div
        className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted"
        aria-label={gt`VRAM ${{ vram: plan.vramGb }} GB, RAM ${{ ram: plan.ramGb }} GB, SSD ${{ ssd: plan.ssdGb }} GB`}
        role="img"
      >
        <span className="h-full bg-destructive/80" style={{ width: part(plan.vramGb) }} />
        <span className="h-full bg-warning" style={{ width: part(plan.ramGb) }} />
        <span className="h-full bg-info" style={{ width: part(plan.ssdGb) }} />
      </div>
      <div className="flex flex-wrap gap-x-3 text-2xs text-muted-foreground">
        {plan.vramGb > 0 ? <span>{gt`VRAM (hot) ${{ gb: plan.vramGb }} GB`}</span> : null}
        {plan.ramGb > 0 ? <span>{gt`RAM (warm) ${{ gb: plan.ramGb }} GB`}</span> : null}
        {plan.ssdGb > 0 ? <span>{gt`SSD (cold) ${{ gb: plan.ssdGb }} GB`}</span> : null}
      </div>
    </div>
  );
}

function Speed({ plan }: { readonly plan: LocalTierPlan }) {
  const gt = useGT();
  const tone =
    plan.tokensPerSecond >= 20
      ? "text-success"
      : plan.tokensPerSecond >= 6
        ? "text-warning-foreground"
        : "text-destructive";
  return (
    <span className={cn("text-xs font-medium tabular-nums", tone)}>
      {gt`~${{ speed: plan.tokensPerSecond }} tokens/s`}
    </span>
  );
}

function useAutoAddRuntimes(
  environmentId: EnvironmentId | null,
  runtimes: ReadonlyArray<LocalRuntime>,
) {
  const persist = usePersistEnvironmentProviderInstanceMutation(
    environmentId ?? ("" as EnvironmentId),
  );
  const instances = useEnvironmentSettings(
    environmentId ?? ("" as EnvironmentId),
    (settings) => settings.providerInstances ?? {},
  );
  const busy = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes running local runtimes into the server's provider settings once each.
  useEffect(() => {
    if (environmentId === null || busy.current) return;
    const added = new Set<string>(
      JSON.parse(localStorage.getItem(AUTO_ADDED_KEY) ?? "[]") as string[],
    );
    const configured = new Set(
      Object.values(instances).map((instance) =>
        String(
          (instance.config as Record<string, unknown> | undefined)?.customProviderBaseUrl ?? "",
        )
          .replace("localhost", "127.0.0.1")
          .replace(/\/+$/, ""),
      ),
    );
    const missing = runtimes.filter(
      (runtime) => runtime.running && !added.has(runtime.id) && !configured.has(runtime.baseUrl),
    );
    if (missing.length === 0) return;
    busy.current = true;
    void (async () => {
      const ids = new Set(["codex", "claudeAgent", ...Object.keys(instances)]);
      for (const runtime of missing) {
        const id = deriveAvailableInstanceId(
          (label) => deriveInstanceId(OPENCODE_DRIVER, label),
          runtime.name,
          ids,
        );
        ids.add(id);
        const logo = RUNTIME_LOGO[runtime.id];
        const instance: ProviderInstanceConfig = {
          driver: OPENCODE_DRIVER,
          enabled: true,
          displayName: runtime.name,
          websiteUrl: runtime.websiteUrl,
          ...(logo ? { logoUrl: logo } : {}),
          config: { customProviderBaseUrl: runtime.baseUrl, onlyUsableModels: true },
        };
        const result = await persist({
          operation: "create",
          instanceId: ProviderInstanceId.make(id),
          instance,
        });
        // Added once; removing it later in Providers keeps it removed.
        if (result._tag === "Success") added.add(runtime.id);
      }
      localStorage.setItem(AUTO_ADDED_KEY, JSON.stringify([...added]));
      busy.current = false;
    })();
  }, [environmentId, runtimes, instances, persist]);
}

/** One model in the download store or the Hugging Face results. */
function CatalogCard(props: {
  readonly entry: LocalCatalogModel;
  readonly progress: LocalDownload | undefined;
  readonly onGet: () => void;
}) {
  const gt = useGT();
  const { entry, progress } = props;
  return (
    <div className="grid gap-2 rounded-xl border bg-card p-3">
      <div className="flex items-start gap-3">
        <StoreLogoTile
          src={modelFamilyLogo(entry.family, entry.id, entry.name)}
          fallback={CpuIcon}
        />
        <div className="min-w-0 flex-1 pt-2">
          <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
            <span className="truncate">{entry.name}</span>
            {entry.recommended ? (
              <Badge variant="info">
                <StarIcon className="size-3" aria-hidden />
                {gt`Top pick`}
              </Badge>
            ) : null}
          </div>
          <div className="truncate text-xs text-muted-foreground">{entry.description}</div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {entry.parameters ? <span>{entry.parameters}</span> : null}
            <span>{gt`${{ gb: entry.sizeGb }} GB`}</span>
            {entry.quant ? <span>{entry.quant}</span> : null}
            <ContextBadge entry={entry} />
            {entry.downloads ? (
              <span>{gt`${{ count: entry.downloads.toLocaleString() }} downloads`}</span>
            ) : null}
            <Speed plan={entry.plan} />
          </div>
        </div>
        {entry.installed || progress?.status === "done" ? (
          <Badge variant="success">
            <CheckIcon className="size-3" aria-hidden />
            {gt`Installed`}
          </Badge>
        ) : progress?.status === "running" ? (
          <span className="pt-2 text-xs tabular-nums text-muted-foreground">{`${progress.percent}%`}</span>
        ) : (
          <Button size="xs" variant="outline" className="mt-2" onClick={props.onGet}>
            <DownloadIcon className="size-3.5" aria-hidden />
            {gt`Get`}
          </Button>
        )}
      </div>
      <TierBar plan={entry.plan} />
      {progress?.status === "running" ? (
        <div className="grid gap-1">
          <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-full bg-primary" style={{ width: `${progress.percent}%` }} />
          </div>
          <span className="text-2xs text-muted-foreground">{progress.message}</span>
        </div>
      ) : progress?.status === "failed" ? (
        <p className="text-xs text-destructive">{progress.message}</p>
      ) : null}
    </div>
  );
}

/** Speed in words: how it compares to reading and how long a typical answer takes. */
function BestPick(props: {
  readonly entry: LocalCatalogModel;
  readonly onGet: () => void;
  readonly progress: LocalDownload | undefined;
}) {
  const gt = useGT();
  const { entry } = props;
  const speed = entry.plan.tokensPerSecond;
  // People read about 4 to 5 tokens a second (around 250 words a minute).
  const timesReading = Math.max(1, Math.round(speed / 4.5));
  const answerSeconds = speed > 0 ? Math.round(500 / speed) : null;
  return (
    <div className="grid gap-2 rounded-xl border border-primary/40 bg-primary/5 p-3">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <StarIcon className="size-4 text-primary" aria-hidden />
        {gt`Best for this PC: ${{ name: entry.name }}`}
      </div>
      <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
        <span>{gt`Speed: about ${{ speed }} tokens/s, ${{ times: timesReading }}× faster than you read`}</span>
        {answerSeconds !== null ? (
          <span>{gt`A long answer (500 tokens) takes about ${{ seconds: answerSeconds }} s`}</span>
        ) : null}
        <ContextBadge entry={entry} />
        <span>{gt`Size ${{ gb: entry.sizeGb }} GB, ${{ params: entry.parameters }} parameters`}</span>
      </div>
      <TierBar plan={entry.plan} />
      {entry.installed ? null : (
        <div>
          <Button size="xs" onClick={props.onGet} disabled={props.progress?.status === "running"}>
            <DownloadIcon className="size-3.5" aria-hidden />
            {props.progress?.status === "running" ? `${props.progress.percent}%` : gt`Get it`}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * Registers running local runtimes (T5 Engine first) as OpenCode providers once each, wherever the
 * app is open, so local models show up in the model picker and work as agents without a visit to
 * this page. A provider removed in Providers stays removed.
 */
export function LocalProvidersAutoRegister() {
  const resolve = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.localModelsSnapshot({ environmentId, input: {} }),
    resolve,
  );
  useAutoAddRuntimes(environmentId, query.data?.runtimes ?? []);
  return null;
}

export function LocalModelsSettingsPanel() {
  const gt = useGT();
  const resolve = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.localModelsSnapshot({ environmentId, input: {} }),
    resolve,
  );
  const download = useAtomCommand(serverEnvironment.localModelsDownload, { reportFailure: false });
  const searchHf = useAtomCommand(serverEnvironment.localModelsSearch, { reportFailure: false });
  const [status, setStatus] = useState<string | null>(null);
  const [hfQuery, setHfQuery] = useState("");
  const [hfBusy, setHfBusy] = useState(false);
  const [hfResults, setHfResults] = useState<ReadonlyArray<LocalCatalogModel> | null>(null);
  const runHfSearch = async () => {
    if (environmentId === null || !hfQuery.trim()) return;
    setHfBusy(true);
    const result = await searchHf({ environmentId, input: { query: hfQuery.trim() } });
    setHfBusy(false);
    setHfResults(result._tag === "Success" ? result.value : []);
  };
  const [search, setSearch] = useState("");
  const data = query.data;
  const downloading = data?.downloads.some((entry) => entry.status === "running") ?? false;

  // Refresh while a download runs, and now and then for the running state.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a polling timer for the server snapshot while the page is open.
  useEffect(() => {
    const timer = setInterval(() => query.refresh(), downloading ? 1500 : 10_000);
    return () => clearInterval(timer);
  }, [downloading, query]);

  const startDownload = async (entry: { readonly id: string }) => {
    if (environmentId === null) return;
    setStatus(null);
    const result = await download({ environmentId, input: { id: entry.id } });
    if (result._tag !== "Success") setStatus(gt`The download could not start.`);
    else if (!result.value.ok) setStatus(result.value.message ?? gt`The download could not start.`);
    query.refresh();
  };

  const needle = search.trim().toLowerCase();
  const catalog = (data?.catalog ?? []).filter(
    (entry) =>
      !needle ||
      entry.name.toLowerCase().includes(needle) ||
      entry.tags.some((tag) => tag.includes(needle)),
  );
  const hardware = data?.hardware;
  const engineDownload = data?.downloads.find((item) => item.id === "engine");
  const bestEntry = data?.catalog.find((entry) => entry.id === data.best) ?? null;

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="local-models"
        variant="plain"
        title={gt`Local models`}
        icon={<CpuIcon className="size-4" aria-hidden />}
      >
        <div className="flex flex-col gap-4 px-3 sm:px-4">
          <p className="text-sm text-muted-foreground">
            {gt`Models that run on this computer. Each model is planned over three tiers: VRAM (hot, fastest), RAM (warm) and SSD (cold). T5 Engine runs every GGUF model on this PC, including the ones LM Studio downloaded. Other runtimes that are running are found too. All of them are added under Providers, so their models show up in the model picker, in Chats and for agents.`}
          </p>
          {hardware ? (
            <div className="grid gap-2 rounded-xl border bg-card p-3 text-sm sm:grid-cols-3">
              <div className="flex items-center gap-2">
                <LayersIcon className="size-4 text-destructive" aria-hidden />
                <span>
                  {hardware.vramGb !== null
                    ? gt`VRAM ${{ gb: hardware.vramGb }} GB · ${{ gpu: hardware.gpuName ?? "GPU" }}`
                    : gt`No GPU found (CPU only)`}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <MemoryStickIcon className="size-4 text-warning-foreground" aria-hidden />
                <span>{gt`RAM ${{ gb: hardware.ramGb }} GB (${{ free: hardware.freeRamGb }} GB free)`}</span>
              </div>
              <div className="flex items-center gap-2">
                <HardDriveIcon className="size-4 text-info" aria-hidden />
                <span>
                  {hardware.freeDiskGb !== null
                    ? gt`SSD ${{ gb: hardware.freeDiskGb }} GB free`
                    : gt`SSD space unknown`}
                </span>
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{gt`Looking for local models…`}</p>
          )}
          {status ? <p className="text-sm text-destructive">{status}</p> : null}

          {data ? (
            <div className="grid gap-2 rounded-xl border bg-card p-3">
              <div className="flex items-center gap-2">
                <ZapIcon className="size-4 text-primary" aria-hidden />
                <span className="text-sm font-semibold">{gt`T5 Engine`}</span>
                <Badge variant={data.engine.installed ? "success" : "outline"}>
                  {data.engine.installed
                    ? data.engine.loadedModel
                      ? gt`Running ${{ model: data.engine.loadedModel }}`
                      : data.engine.loading
                        ? gt`Loading…`
                        : gt`Ready`
                    : gt`Not installed`}
                </Badge>
                {data.engine.installed ? null : (
                  <Button
                    size="xs"
                    className="ms-auto"
                    disabled={engineDownload?.status === "running"}
                    onClick={() => void startDownload({ id: "engine" })}
                  >
                    <DownloadIcon className="size-3.5" aria-hidden />
                    {engineDownload?.status === "running"
                      ? `${engineDownload.percent}%`
                      : gt`Install T5 Engine`}
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {gt`T5's own runner, built on llama.cpp (MIT). It plans every model for this PC: attention and shared weights in VRAM (hot), mixture-of-experts layers that do not fit in RAM (warm, computed on the CPU), the rest streamed from the SSD (cold), with an 8-bit KV cache, flash attention, prompt reuse between turns and tool calls for agents. All local models are served at one address and added as the provider "T5 Engine", for chats and for OpenCode agents.`}
              </p>
              <div className="grid gap-0.5 text-2xs text-muted-foreground">
                <span>{gt`Address: ${{ url: data.engine.baseUrl }}`}</span>
                <span>{gt`Models and engine folder: ${{ folder: data.engine.folder }}`}</span>
                {data.engine.plan ? <span>{gt`Plan: ${{ plan: data.engine.plan }}`}</span> : null}
              </div>
              {engineDownload?.status === "running" ? (
                <span className="text-2xs text-muted-foreground">{engineDownload.message}</span>
              ) : engineDownload?.status === "failed" ? (
                <p className="text-xs text-destructive">{engineDownload.message}</p>
              ) : null}
              {data.engine.lastError ? (
                <p className="text-xs text-destructive">{data.engine.lastError}</p>
              ) : null}
            </div>
          ) : null}
          {bestEntry ? (
            <BestPick
              entry={bestEntry}
              progress={data?.downloads.find((item) => item.id === bestEntry.id)}
              onGet={() => void startDownload(bestEntry)}
            />
          ) : null}

          <h3 className="text-sm font-semibold">{gt`Runtimes`}</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {(data?.runtimes ?? []).length === 0 && data ? (
              <p className="text-sm text-muted-foreground">
                {gt`No local runtime found. Install Ollama, LM Studio, Strata or Magnitude.`}
              </p>
            ) : null}
            {(data?.runtimes ?? []).map((runtime) => (
              <div
                key={runtime.id}
                className="flex items-center gap-3 rounded-xl border bg-card p-3"
              >
                <StoreLogoTile src={RUNTIME_LOGO[runtime.id]} fallback={CpuIcon} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {runtime.name}
                    {runtime.tiered ? (
                      <Badge variant="outline">{gt`VRAM · RAM · SSD`}</Badge>
                    ) : null}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">{runtime.baseUrl}</div>
                </div>
                <Badge variant={runtime.running ? "success" : "outline"}>
                  {runtime.running ? gt`Running` : gt`Installed, stopped`}
                </Badge>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            {[
              { name: "Ollama", url: "https://ollama.com/download" },
              { name: "LM Studio", url: "https://lmstudio.ai" },
              { name: "Strata", url: "https://github.com/Niko1221/Strata" },
              { name: "Magnitude", url: "https://magnitude.dev" },
            ]
              .filter(
                (entry) => !(data?.runtimes ?? []).some((runtime) => runtime.name === entry.name),
              )
              .map((entry) => (
                <Button
                  key={entry.name}
                  size="xs"
                  variant="outline"
                  onClick={() => openExternal(entry.url)}
                >
                  <ExternalLinkIcon className="size-3.5" aria-hidden />
                  {gt`Get ${{ name: entry.name }}`}
                </Button>
              ))}
          </div>

          <h3 className="text-sm font-semibold">
            {gt`Installed models (${{ count: data?.models.length ?? 0 }})`}
          </h3>
          <div className="grid gap-2">
            {(data?.models ?? []).map((model) => (
              <div
                key={`${model.runtime}:${model.id}`}
                className="grid gap-2 rounded-xl border bg-card p-3"
              >
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{model.name}</span>
                  {model.loaded ? <Badge variant="success">{gt`Loaded`}</Badge> : null}
                  <Badge variant="outline">
                    {data?.runtimes.find((r) => r.id === model.runtime)?.name ?? model.runtime}
                  </Badge>
                  <span className="text-xs text-muted-foreground">{gt`${{ gb: model.sizeGb }} GB`}</span>
                  <Speed plan={model.plan} />
                </div>
                <TierBar plan={model.plan} />
              </div>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <h3 className="flex-1 text-sm font-semibold">{gt`Download store`}</h3>
            <Button
              size="xs"
              variant={search === "long context" ? "default" : "outline"}
              onClick={() => setSearch(search === "long context" ? "" : "long context")}
            >
              {gt`Long context (256k to 1M)`}
            </Button>
          </div>
          <Input
            placeholder={gt`Search models, or try code, vision, moe`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <div className="grid gap-2 sm:grid-cols-2">
            {catalog.map((entry) => (
              <CatalogCard
                key={entry.id}
                entry={entry}
                progress={data?.downloads.find((item) => item.id === entry.id)}
                onGet={() => void startDownload(entry)}
              />
            ))}
          </div>
          <div className="flex gap-2">
            <Input
              placeholder={gt`Search Hugging Face, e.g. qwen3 coder, gemma, mistral`}
              value={hfQuery}
              onChange={(event) => setHfQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void runHfSearch();
              }}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={hfBusy}
              onClick={() => void runHfSearch()}
            >
              <SearchIcon className="size-3.5" aria-hidden />
              {hfBusy ? gt`Searching…` : gt`Search Hugging Face`}
            </Button>
          </div>
          {hfResults !== null && hfResults.length === 0 && !hfBusy ? (
            <p className="text-xs text-muted-foreground">{gt`No GGUF model found for that search.`}</p>
          ) : null}
          <div className="grid gap-2 sm:grid-cols-2">
            {(hfResults ?? []).map((entry) => (
              <CatalogCard
                key={entry.id}
                entry={entry}
                progress={data?.downloads.find((item) => item.id === entry.id)}
                onGet={() => void startDownload(entry)}
              />
            ))}
          </div>
          <p className="text-2xs text-muted-foreground">
            {gt`Speeds are estimates from how much of the model sits in VRAM, RAM and SSD; the Chats tab shows the measured speed of every answer. T5 Engine uses llama.cpp (MIT). Strata (MIT) and Magnitude (Apache-2.0) are separate projects; if they run, T5 uses them through their APIs.`}
          </p>
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function formatTokens(tokens: number): string {
  return tokens >= 1_000_000
    ? `${Math.round(tokens / 100_000) / 10}M`
    : `${Math.round(tokens / 1024)}k`;
}

/** The model's own max context, and what fits on this PC next to the weights. */
function ContextBadge({ entry }: { readonly entry: LocalCatalogModel }) {
  const gt = useGT();
  const native = entry.nativeContextTokens;
  const fits = entry.maxContextTokens;
  if (!native && !fits) return null;
  const long = (native ?? 0) >= 200_000;
  return (
    <span className={long ? "font-medium text-primary" : undefined}>
      {native
        ? gt`Max context ${{ native: formatTokens(native) }}`
        : gt`Context ${{ fits: formatTokens(fits ?? 0) }}`}
      {native && fits && fits < native ? gt` · ${{ fits: formatTokens(fits) }} fits here` : null}
    </span>
  );
}
