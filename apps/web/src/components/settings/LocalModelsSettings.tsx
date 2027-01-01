// T5 Code: Local models. The runtimes found on this computer (Ollama, LM Studio, Bionic, Jan,
// Strata, Magnitude), their models with a plan for VRAM (hot), RAM (warm) and SSD (cold) and an
// estimated speed, and a download store with top picks for this hardware. Running runtimes are added
// as providers once, so their models show up in the model picker.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  LocalCatalogModel,
  LocalDownload,
  LocalRuntime,
  LocalTierPlan,
} from "@t3tools/contracts/localModels";
import {
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import { useGT, useMessages } from "gt-react";
import {
  SearchIcon,
  SlidersHorizontalIcon,
  TriangleAlertIcon,
  CheckIcon,
  CpuIcon,
  DownloadIcon,
  EyeIcon,
  FolderOpenIcon,
  Trash2Icon,
  ExternalLinkIcon,
  HardDriveIcon,
  LayersIcon,
  MemoryStickIcon,
  ShieldCheckIcon,
  StarIcon,
  TrophyIcon,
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
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { LocalModelBenchmarks } from "./LocalModelBenchmarks";
import {
  benchmarkFor,
  QUANT_LEVELS,
  type QuantLevel,
  quantLevel,
  sourceTrust,
  t5Score,
} from "./localModelBenchmarkData";
import {
  LOCAL_MODELS_LOGO,
  LOCAL_MODELS_PROVIDER_NAME,
  LOCAL_RUNTIME_LOGOS,
} from "../../localRuntimeLogos";
import { LocalModelUnload } from "../localModels/LocalRuntimeSwitch";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { StoreLogoTile } from "./StorePreview";
import { modelFamilyLogo } from "../../modelFamilyLogos";

const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const AUTO_ADDED_KEY = "t5:local-runtimes-added:v1";
const TAB_KEY = "t5:local-models-tab";
/** A best pick should answer at least this fast. */
const BEST_MIN_SPEED = 15;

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

function Speed(props: { readonly plan: LocalTierPlan; readonly measured?: boolean | undefined }) {
  const gt = useGT();
  const { plan, measured } = props;
  const tone =
    plan.tokensPerSecond >= 20
      ? "text-success"
      : plan.tokensPerSecond >= 6
        ? "text-warning-foreground"
        : "text-destructive";
  return (
    <span className={cn("text-xs font-medium tabular-nums", tone)}>
      {measured
        ? gt`${{ speed: plan.tokensPerSecond }} tokens/s measured`
        : gt`~${{ speed: plan.tokensPerSecond }} tokens/s`}
    </span>
  );
}

/** T5's own engines share the gateway, so together they are one provider. */
const GATEWAY_RUNTIMES: ReadonlySet<string> = new Set(["t5engine", "ikllama", "openset"]);
const providerKey = (runtime: LocalRuntime) =>
  GATEWAY_RUNTIMES.has(runtime.id) ? "t5engine" : runtime.id;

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
    // The gateway provider was called "T5 Engine" before; rename it once, keeping its settings.
    const renamed = Object.entries(instances).filter(
      ([, instance]) => instance.displayName === "T5 Engine",
    );
    if (renamed.length > 0) {
      busy.current = true;
      void (async () => {
        for (const [id, instance] of renamed) {
          await persist({
            operation: "upsert",
            instanceId: ProviderInstanceId.make(id),
            instance: {
              ...instance,
              displayName: LOCAL_MODELS_PROVIDER_NAME,
              logoUrl: LOCAL_MODELS_LOGO,
            },
          });
        }
        busy.current = false;
      })();
      return;
    }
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
      (runtime, index) =>
        runtime.running &&
        !added.has(providerKey(runtime)) &&
        !configured.has(runtime.baseUrl) &&
        !runtimes
          .slice(0, index)
          .some((other) => other.running && providerKey(other) === providerKey(runtime)),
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
        const isGateway = GATEWAY_RUNTIMES.has(runtime.id);
        const logo = isGateway ? LOCAL_MODELS_LOGO : RUNTIME_LOGO[runtime.id];
        const instance: ProviderInstanceConfig = {
          driver: OPENCODE_DRIVER,
          enabled: true,
          displayName: isGateway ? LOCAL_MODELS_PROVIDER_NAME : runtime.name,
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
        if (result._tag === "Success") added.add(providerKey(runtime));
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
  readonly showStrata: boolean;
}) {
  const gt = useGT();
  const { entry, progress } = props;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2 rounded-xl border bg-card p-3">
      <div className="flex items-start gap-3">
        <StoreLogoTile
          src={modelFamilyLogo(entry.family, entry.id, entry.name)}
          name={entry.name}
        />
        <div className="min-w-0 flex-1 pt-2">
          <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
            <span className="min-w-0 truncate">{entry.name}</span>
            <StrataMark supported={entry.strataSupported === true} show={props.showStrata} />
            <ScoreBadge entry={entry} />
            {sourceTrust(entry) === "official" && entry.hfRepo ? (
              <Badge variant="outline" title={gt`Published by the model's maker`}>
                <ShieldCheckIcon className="size-3" aria-hidden />
                {gt`Official`}
              </Badge>
            ) : null}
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
          <Badge variant="success" className="mt-2 shrink-0">
            <CheckIcon className="size-3" aria-hidden />
            {gt`Installed`}
          </Badge>
        ) : progress?.status === "running" ? (
          <span className="pt-2 text-xs tabular-nums text-muted-foreground">{`${progress.percent}%`}</span>
        ) : (
          <Button size="xs" variant="outline" className="mt-2 shrink-0" onClick={props.onGet}>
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

/** The T5 benchmark score of the model an entry is a build of. */
function ScoreBadge({ entry }: { readonly entry: LocalCatalogModel }) {
  const gt = useGT();
  const model = benchmarkFor(entry);
  if (!model) return null;
  return (
    <Badge
      variant="info"
      title={gt`T5 score of ${{ name: model.name }}, from published benchmarks`}
    >
      <TrophyIcon className="size-3" aria-hidden />
      {gt`Score ${{ score: t5Score(model) }}`}
    </Badge>
  );
}

export interface CatalogFilters {
  /** All of the model and its context fit in VRAM. */
  readonly inVram: boolean;
  /** At least this much context fits next to the weights (0: any). */
  readonly minContext: number;
  readonly source: "all" | "trusted" | "official";
  /** Empty: every quantization. */
  readonly quants: ReadonlyArray<QuantLevel>;
  /** At least 20 tokens a second. */
  readonly fast: boolean;
  /** Only builds of benchmarked models. */
  readonly benchmarked: boolean;
}

const NO_FILTERS: CatalogFilters = {
  inVram: false,
  minContext: 0,
  source: "all",
  quants: [],
  fast: false,
  benchmarked: false,
};

function activeFilterCount(filters: CatalogFilters): number {
  return (
    Number(filters.inVram) +
    Number(filters.minContext > 0) +
    Number(filters.source !== "all") +
    Number(filters.quants.length > 0) +
    Number(filters.fast) +
    Number(filters.benchmarked)
  );
}

function matchesFilters(entry: LocalCatalogModel, filters: CatalogFilters): boolean {
  if (filters.inVram && (entry.plan.ramGb > 0 || entry.plan.ssdGb > 0)) return false;
  if (filters.minContext > 0 && (entry.maxContextTokens ?? 0) < filters.minContext) return false;
  if (filters.source !== "all") {
    const trust = sourceTrust(entry);
    if (trust === "community" || (filters.source === "official" && trust !== "official"))
      return false;
  }
  if (filters.quants.length > 0) {
    const level = quantLevel(entry.quant);
    if (level === null || !filters.quants.includes(level)) return false;
  }
  if (filters.fast && entry.plan.tokensPerSecond < 20) return false;
  if (filters.benchmarked && benchmarkFor(entry) === null) return false;
  return true;
}

const CONTEXT_STEPS = [0, 32_768, 131_072, 262_144] as const;

/** The filter button in the search bar and its panel. */
function CatalogFilterButton(props: {
  readonly filters: CatalogFilters;
  readonly onChange: (filters: CatalogFilters) => void;
}) {
  const gt = useGT();
  const { filters, onChange } = props;
  const count = activeFilterCount(filters);
  const set = (patch: Partial<CatalogFilters>) => onChange({ ...filters, ...patch });
  const check = (
    label: string,
    value: boolean,
    patch: (next: boolean) => Partial<CatalogFilters>,
  ) => (
    <label className="flex cursor-pointer items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={value}
        onChange={(event) => set(patch(event.target.checked))}
      />
      {label}
    </label>
  );
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant={count > 0 ? "secondary" : "ghost"}
            aria-label={gt`Filter models`}
          />
        }
      >
        <SlidersHorizontalIcon className="size-3.5" aria-hidden />
        {count > 0 ? gt`Filters (${{ count }})` : gt`Filter`}
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" width="md" padding="compact">
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{gt`Graphics card`}</span>
            {check(gt`Fits entirely in VRAM`, filters.inVram, (inVram) => ({ inVram }))}
            {check(gt`Fast here (20+ tokens/s)`, filters.fast, (fast) => ({ fast }))}
          </div>
          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{gt`Context that fits here`}</span>
            <ToggleGroup
              aria-label={gt`Context that fits here`}
              value={[String(filters.minContext)]}
              onValueChange={(next) => set({ minContext: Number(next[0] ?? 0) })}
            >
              {CONTEXT_STEPS.map((step) => (
                <Toggle key={step} value={String(step)}>
                  {step === 0 ? gt`Any` : `${Math.round(step / 1024)}k+`}
                </Toggle>
              ))}
            </ToggleGroup>
          </div>
          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{gt`Publisher`}</span>
            <ToggleGroup
              aria-label={gt`Publisher`}
              value={[filters.source]}
              onValueChange={(next) => {
                const source = next[0];
                if (source === "all" || source === "trusted" || source === "official")
                  set({ source });
              }}
            >
              <Toggle value="all">{gt`Anyone`}</Toggle>
              <Toggle value="trusted">{gt`Trusted`}</Toggle>
              <Toggle value="official">{gt`Official only`}</Toggle>
            </ToggleGroup>
            <span className="text-2xs text-muted-foreground">
              {gt`Official: the model's maker. Trusted: also well-known quantizers such as unsloth and bartowski.`}
            </span>
          </div>
          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{gt`Quantization`}</span>
            <ToggleGroup
              aria-label={gt`Quantization`}
              multiple
              value={[...filters.quants]}
              onValueChange={(next) =>
                set({
                  quants: QUANT_LEVELS.filter((level) =>
                    (next as ReadonlyArray<string>).includes(level),
                  ),
                })
              }
            >
              {QUANT_LEVELS.map((level) => (
                <Toggle key={level} value={level}>
                  {level}
                </Toggle>
              ))}
            </ToggleGroup>
          </div>
          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{gt`Quality`}</span>
            {check(gt`Only benchmarked models`, filters.benchmarked, (benchmarked) => ({
              benchmarked,
            }))}
          </div>
          {count > 0 ? (
            <Button size="xs" variant="outline" onClick={() => onChange(NO_FILTERS)}>
              {gt`Clear filters`}
            </Button>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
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
  const benchmark = benchmarkFor(entry);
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
        {benchmark ? (
          <span className="font-medium text-foreground">
            {gt`T5 score ${{ score: t5Score(benchmark) }} (${{ name: benchmark.name }})`}
          </span>
        ) : null}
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
  const [search, setSearch] = useState("");
  const [hfBusy, setHfBusy] = useState(false);
  const [hfResults, setHfResults] = useState<ReadonlyArray<LocalCatalogModel> | null>(null);
  const [picks, setPicks] = useState<ReadonlyArray<LocalCatalogModel>>([]);
  const [filters, setFilters] = useState<CatalogFilters>(NO_FILTERS);
  const [tab, setTab] = useState<"benchmarks" | "models">(() =>
    localStorage.getItem(TAB_KEY) === "models" ? "models" : "benchmarks",
  );
  const pickTab = (next: "benchmarks" | "models") => {
    setTab(next);
    localStorage.setItem(TAB_KEY, next);
  };
  const data = query.data;
  const downloading = data?.downloads.some((entry) => entry.status === "running") ?? false;

  // Refresh while a download runs, and now and then for the running state.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a polling timer for the server snapshot while the page is open.
  useEffect(() => {
    const timer = setInterval(
      () => {
        if (document.visibilityState === "visible") query.refresh();
      },
      downloading ? 1500 : 30_000,
    );
    return () => clearInterval(timer);
  }, [downloading, query]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads this week's trending Hugging Face models that run well on this PC, once per visit.
  useEffect(() => {
    if (environmentId === null) return;
    let alive = true;
    void searchHf({ environmentId, input: { query: ":best" } }).then((result) => {
      if (alive && result._tag === "Success") setPicks(result.value);
    });
    return () => {
      alive = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- searchHf is stable per environment.
  }, [environmentId]);

  const needle = search.trim().toLowerCase();
  // One search box: the store filters as you type and Hugging Face is searched as well.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounced Hugging Face search for what was typed.
  useEffect(() => {
    if (environmentId === null || needle.length < 2) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      setHfBusy(true);
      void searchHf({ environmentId, input: { query: needle } }).then((result) => {
        if (!alive) return;
        setHfBusy(false);
        setHfResults(result._tag === "Success" ? result.value : []);
      });
    }, 450);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- searchHf is stable per environment; only a new query restarts the timer.
  }, [needle, environmentId]);

  const [deleting, setDeleting] = useState<string | null>(null);
  const deleteModel = async (model: { readonly runtime: string; readonly id: string }) => {
    if (environmentId === null) return;
    const key = `${model.runtime}:${model.id}`;
    setDeleting(key);
    setStatus(null);
    const result = await download({
      environmentId,
      input: { id: `delete:${model.runtime}:${model.id}` },
    });
    setDeleting(null);
    if (result._tag !== "Success") setStatus(gt`The model could not be deleted.`);
    else if (!result.value.ok)
      setStatus(result.value.message ?? gt`The model could not be deleted.`);
    query.refresh();
  };
  const pickFolder = window.desktopBridge?.pickFolder;
  const chooseFolder = async () => {
    if (environmentId === null || !pickFolder) return;
    const folder = await pickFolder(
      data?.engine.folder ? { initialPath: data.engine.folder } : undefined,
    ).catch(() => null);
    if (!folder) return;
    const result = await download({ environmentId, input: { id: `folder:${folder}` } });
    if (result._tag !== "Success") setStatus(gt`That folder can't be used.`);
    else if (!result.value.ok) setStatus(result.value.message ?? gt`That folder can't be used.`);
    query.refresh();
  };

  const startDownload = async (entry: { readonly id: string }) => {
    if (environmentId === null) return;
    setStatus(null);
    const result = await download({ environmentId, input: { id: entry.id } });
    if (result._tag !== "Success") setStatus(gt`The download could not start.`);
    else if (!result.value.ok) setStatus(result.value.message ?? gt`The download could not start.`);
    query.refresh();
  };

  const storeMatches = (data?.catalog ?? []).filter(
    (entry) =>
      !needle ||
      entry.name.toLowerCase().includes(needle) ||
      entry.tags.some((tag) => tag.includes(needle)),
  );
  // Without a search: this week's trending picks first, then the curated store.
  const pickIds = new Set(picks.map((entry) => entry.hfRepo ?? entry.id));
  const shown = (
    needle
      ? [...storeMatches, ...(needle.length >= 2 ? (hfResults ?? []) : [])]
      : [...picks, ...storeMatches.filter((entry) => !pickIds.has(entry.hfRepo ?? entry.id))]
  ).filter((entry) => matchesFilters(entry, filters));
  const hardware = data?.hardware;
  const strataInstalled =
    data?.runtimes.some((runtime) => runtime.id === "strata" && runtime.installed) ?? false;
  // The best pick: the highest benchmark score among models fast enough here, else the fastest
  // trending pick, else the server's choice.
  const candidates = [...picks, ...(data?.catalog ?? [])].filter(
    (entry) => entry.plan.tokensPerSecond >= BEST_MIN_SPEED,
  );
  const scoreOf = (entry: LocalCatalogModel) => {
    const model = benchmarkFor(entry);
    return model ? t5Score(model) : -1;
  };
  const bestScored = candidates
    .filter((entry) => scoreOf(entry) >= 0)
    .toSorted(
      (a, b) =>
        scoreOf(b) - scoreOf(a) ||
        // The same model in several builds: the one with the most room left for context.
        (b.maxContextTokens ?? 0) - (a.maxContextTokens ?? 0),
    )[0];
  const bestEntry =
    bestScored ??
    picks.find((entry) => entry.plan.tokensPerSecond >= 20) ??
    data?.catalog.find((entry) => entry.id === data.best) ??
    null;
  const runtimeName = (id: string) =>
    id === "t5engine" ? "llama.cpp" : (data?.runtimes.find((r) => r.id === id)?.name ?? id);

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="local-models"
        variant="plain"
        title={gt`Local models`}
        icon={<img src={LOCAL_MODELS_LOGO} alt="" className="size-4 rounded-sm" />}
        headerAction={
          <ToggleGroup
            aria-label={gt`Local models view`}
            value={[tab]}
            onValueChange={(next) => {
              if (next[0] === "benchmarks" || next[0] === "models") pickTab(next[0]);
            }}
          >
            <Toggle value="benchmarks">
              <TrophyIcon className="size-3.5" aria-hidden />
              {gt`Benchmarks`}
            </Toggle>
            <Toggle value="models">
              <CpuIcon className="size-3.5" aria-hidden />
              {gt`Models`}
            </Toggle>
          </ToggleGroup>
        }
      >
        <div className="flex min-w-0 flex-col gap-4 px-3 sm:px-4">
          {hardware ? (
            <div className="grid gap-2 rounded-xl border bg-card p-3 text-sm sm:grid-cols-3">
              <div className="flex min-w-0 items-center gap-2">
                <LayersIcon className="size-4 shrink-0 text-destructive" aria-hidden />
                <span className="truncate">
                  {hardware.vramGb !== null
                    ? gt`VRAM ${{ gb: hardware.vramGb }} GB · ${{ gpu: hardware.gpuName ?? "GPU" }}`
                    : gt`No GPU found (CPU only)`}
                </span>
              </div>
              <div className="flex min-w-0 items-center gap-2">
                <MemoryStickIcon className="size-4 shrink-0 text-warning-foreground" aria-hidden />
                <span className="truncate">{gt`RAM ${{ gb: hardware.ramGb }} GB (${{ free: hardware.freeRamGb }} GB free)`}</span>
              </div>
              <div className="flex min-w-0 items-center gap-2">
                <HardDriveIcon className="size-4 shrink-0 text-info" aria-hidden />
                <span className="truncate">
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
          {data?.engine.lastError ? (
            <p className="text-xs text-destructive">{data.engine.lastError}</p>
          ) : null}

          {tab === "benchmarks" ? (
            <LocalModelBenchmarks hardware={hardware} />
          ) : (
            <>
              <h3 className="text-sm font-semibold">{gt`Engines`}</h3>
              <div className="grid gap-2">
                {(data?.runtimes ?? [])
                  .filter(
                    (runtime) =>
                      runtime.id !== "bionic" &&
                      // Runtimes T5 can neither start nor install stay off the list.
                      (runtime.installed ||
                        runtime.running ||
                        (runtime.installable !== false && runtime.id !== "lmstudio")),
                  )
                  .toSorted(
                    (a, b) =>
                      Number(b.running) - Number(a.running) ||
                      Number(b.installed) - Number(a.installed),
                  )
                  .map((runtime) => (
                    <RuntimeRow
                      key={runtime.id}
                      runtime={runtime}
                      inUse={(data?.engine.backend ?? "t5engine") === runtime.id}
                      progress={data?.downloads.find(
                        (item) =>
                          item.id ===
                          (runtime.id === "t5engine" ? "engine" : `runtime:${runtime.id}`),
                      )}
                      onAction={(id) => void startDownload({ id })}
                    />
                  ))}
              </div>

              <h3 className="text-sm font-semibold">
                {gt`Installed models (${{ count: data?.models.length ?? 0 }})`}
              </h3>
              {data ? (
                <div className="flex min-w-0 items-center gap-2 rounded-xl border bg-card p-3">
                  <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs text-muted-foreground">{gt`New models are saved in`}</div>
                    <div className="truncate font-mono text-xs">{data.engine.folder}</div>
                  </div>
                  {pickFolder ? (
                    <Button
                      size="xs"
                      variant="outline"
                      className="shrink-0"
                      onClick={() => void chooseFolder()}
                    >
                      {gt`Change`}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <div className="grid gap-2">
                {data && data.models.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{gt`No model on this computer yet. Get one below.`}</p>
                ) : null}
                {(data?.models ?? []).map((model) => (
                  <div
                    key={`${model.runtime}:${model.id}`}
                    className="grid min-w-0 grid-cols-1 gap-2 rounded-xl border bg-card p-3"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <img
                        src={LOCAL_RUNTIME_LOGOS[model.runtime] ?? LOCAL_MODELS_LOGO}
                        alt=""
                        className="size-4 shrink-0 rounded-sm"
                      />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {model.name}
                      </span>
                      {model.loaded ? <Badge variant="success">{gt`Loaded`}</Badge> : null}
                      {model.loaded && model.engine ? (
                        <LocalModelUnload className="size-7 sm:size-6" />
                      ) : null}
                      {model.draftOnly ? (
                        <Badge
                          variant="warning"
                          className="shrink-0"
                          title={gt`A speculative-decoding helper without its model. It is no chat model of its own.`}
                        >
                          {gt`Helper file only`}
                        </Badge>
                      ) : (
                        <StrataMark
                          supported={model.strataSupported === true}
                          show={strataInstalled}
                        />
                      )}
                      {model.vision ? (
                        <Badge variant="info" className="shrink-0">
                          <EyeIcon className="size-3" aria-hidden />
                          {gt`Vision`}
                        </Badge>
                      ) : null}
                      <Badge variant="outline">{runtimeName(model.engine ?? model.runtime)}</Badge>
                      <span className="text-xs text-muted-foreground">{gt`${{ gb: model.sizeGb }} GB`}</span>
                      {model.draftOnly ? null : (
                        <Speed plan={model.plan} measured={model.measured} />
                      )}
                      {model.deletable ? (
                        <Button
                          size="icon-xs"
                          variant="ghost-destructive"
                          className="shrink-0"
                          aria-label={gt`Delete ${{ name: model.name }}`}
                          disabled={deleting === `${model.runtime}:${model.id}`}
                          onClick={() => void deleteModel(model)}
                        >
                          <Trash2Icon className="size-3.5" aria-hidden />
                        </Button>
                      ) : null}
                    </div>
                    <TierBar plan={model.plan} />
                  </div>
                ))}
              </div>

              {bestEntry && !needle ? (
                <BestPick
                  entry={bestEntry}
                  progress={data?.downloads.find((item) => item.id === bestEntry.id)}
                  onGet={() => void startDownload(bestEntry)}
                />
              ) : null}

              <h3 className="text-sm font-semibold">{gt`Get models`}</h3>
              <InputGroup>
                <InputGroupAddon>
                  <SearchIcon aria-hidden />
                </InputGroupAddon>
                <InputGroupInput
                  placeholder={gt`Search models on Hugging Face, e.g. qwen coder, gemma, vision`}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
                <InputGroupAddon align="inline-end">
                  <CatalogFilterButton filters={filters} onChange={setFilters} />
                </InputGroupAddon>
              </InputGroup>
              {hfBusy ? (
                <p className="text-xs text-muted-foreground">{gt`Searching Hugging Face…`}</p>
              ) : null}
              {!hfBusy && shown.length === 0 && (needle || activeFilterCount(filters) > 0) ? (
                <p className="text-xs text-muted-foreground">
                  {activeFilterCount(filters) > 0
                    ? gt`No model matches these filters.`
                    : gt`No GGUF model found for that search.`}
                </p>
              ) : null}
              <div className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(min(100%,22rem),1fr))]">
                {shown.map((entry) => (
                  <CatalogCard
                    key={entry.id}
                    entry={entry}
                    showStrata={strataInstalled}
                    progress={data?.downloads.find((item) => item.id === entry.id)}
                    onGet={() => void startDownload(entry)}
                  />
                ))}
              </div>
              <p className="text-2xs text-muted-foreground">
                {gt`Speeds are estimates from how much of the model sits in VRAM, RAM and SSD; Chats shows the measured speed of every answer. llama.cpp (MIT), Strata (MIT) and Magnitude (Apache-2.0) are separate projects that T5 uses through their APIs.`}
              </p>
            </>
          )}
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

const RUNTIME_ABOUT: Record<string, string> = {
  t5engine: "Runs every GGUF model, spreads it over VRAM, RAM and SSD",
  ikllama: "Fastest without a graphics card: built for this processor, tuned per model",
  openset: "Runs Bonsai models, which no other engine knows",
  strata: "Large mixture-of-experts models streamed from the SSD",
  magnitude: "Fast serving for big models",
  basalt: "NVIDIA RTX 50 only",
  ollama: "Simple model manager",
  lmstudio: "Desktop app with its own model store",
  jan: "Desktop chat app with a local server",
  koboldcpp: "One-file llama.cpp runner with its own launcher",
  textgenwebui: "Web UI with many loaders; start it with --api",
  gpt4all: "Desktop chat app; turn on its local API server",
  sglang: "Fast serving on NVIDIA and AMD GPUs",
  msty: "Desktop chat app with a built-in Ollama",
};

/** One engine: its icon, state, and one button (use it, install it, or open its website). */
function RuntimeRow(props: {
  readonly runtime: LocalRuntime;
  readonly inUse: boolean;
  readonly progress: LocalDownload | undefined;
  readonly onAction: (id: string) => void;
}) {
  const gt = useGT();
  const { runtime, progress } = props;
  const name = runtime.id === "t5engine" ? "llama.cpp" : runtime.name;
  const logo = LOCAL_RUNTIME_LOGOS[runtime.id] ?? RUNTIME_LOGO[runtime.id];
  const ready = runtime.installed || runtime.running;
  return (
    <div className="grid min-w-0 gap-1 rounded-xl border bg-card p-3">
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted">
          {logo ? (
            <img src={logo} alt="" className="size-full object-cover" />
          ) : (
            <CpuIcon className="size-4" aria-hidden />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-medium">{name}</span>
            {runtime.tiered ? (
              <Badge variant="outline" className="shrink-0">
                {gt`VRAM · RAM · SSD`}
              </Badge>
            ) : null}
            {ready ? (
              <Badge variant={runtime.running ? "success" : "outline"} className="shrink-0">
                {runtime.running ? gt`Running` : gt`Installed`}
              </Badge>
            ) : null}
          </div>
          <div className="truncate text-xs text-muted-foreground">
            {RUNTIME_ABOUT[runtime.id] ?? runtime.baseUrl}
          </div>
        </div>
        {runtime.automatic && ready ? (
          <span className="shrink-0 text-xs text-muted-foreground">{gt`Used when needed`}</span>
        ) : ready || runtime.id === "lmstudio" || runtime.installable === false ? (
          ready ? (
            <Button
              size="xs"
              variant={props.inUse ? "default" : "outline"}
              className="shrink-0"
              onClick={() => props.onAction(props.inUse ? "use:t5engine" : `use:${runtime.id}`)}
            >
              {props.inUse ? (
                <>
                  <CheckIcon className="size-3.5" aria-hidden />
                  {gt`In use`}
                </>
              ) : (
                gt`Use`
              )}
            </Button>
          ) : (
            <Button
              size="xs"
              variant="outline"
              className="shrink-0"
              onClick={() => openExternal(runtime.websiteUrl)}
            >
              <ExternalLinkIcon className="size-3.5" aria-hidden />
              {gt`Website`}
            </Button>
          )
        ) : (
          <Button
            size="xs"
            className="shrink-0"
            disabled={progress?.status === "running"}
            onClick={() =>
              props.onAction(runtime.id === "t5engine" ? "engine" : `runtime:${runtime.id}`)
            }
          >
            <DownloadIcon className="size-3.5" aria-hidden />
            {progress?.status === "running" ? `${progress.percent}%` : gt`Install`}
          </Button>
        )}
      </div>
      {progress?.status === "running" ? (
        <span className="text-2xs text-muted-foreground">{progress.message}</span>
      ) : progress?.status === "failed" ? (
        <p className="text-xs text-destructive">{progress.message}</p>
      ) : null}
    </div>
  );
}

/** Strata's icon on models its engine runs; a warning on the ones it cannot. */
function StrataMark(props: { readonly supported: boolean; readonly show: boolean }) {
  const gt = useGT();
  if (!props.show) return null;
  return props.supported ? (
    <Badge variant="outline" className="shrink-0" title={gt`Runs on Strata`}>
      <img src={LOCAL_RUNTIME_LOGOS.strata} alt="" className="size-3 rounded-sm" />
      {gt`Strata`}
    </Badge>
  ) : (
    <Badge variant="warning" className="shrink-0">
      <TriangleAlertIcon className="size-3" aria-hidden />
      {gt`Doesn't run on Strata`}
    </Badge>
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
