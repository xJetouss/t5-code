// T5 Code: Local models. The runtimes found on this computer (Ollama, LM Studio, Bionic, Jan,
// Strata, Magnitude), their models with a plan for VRAM (hot), RAM (warm) and SSD (cold) and an
// estimated speed, and a download store with top picks for this hardware. Running runtimes are added
// as providers once, so their models show up in the model picker.
import {
  type EnvironmentId,
  type LocalCatalogModel,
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

const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const AUTO_ADDED_KEY = "t5:local-runtimes-added:v1";

const FAMILY_LOGO: Record<string, string | undefined> = {
  openai: PRESET_LOGOS.openai,
  gemma: PRESET_LOGOS.gemini,
  deepseek: PRESET_LOGOS.deepseek,
  mistral: PRESET_LOGOS.mistral,
};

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
  const [status, setStatus] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const data = query.data;
  const downloading = data?.downloads.some((entry) => entry.status === "running") ?? false;

  // Refresh while a download runs, and now and then for the running state.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a polling timer for the server snapshot while the page is open.
  useEffect(() => {
    const timer = setInterval(() => query.refresh(), downloading ? 1500 : 10_000);
    return () => clearInterval(timer);
  }, [downloading, query]);

  useAutoAddRuntimes(environmentId, data?.runtimes ?? []);

  const startDownload = async (entry: LocalCatalogModel) => {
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
            {gt`Models that run on this computer. Each model is planned over three tiers: VRAM (hot, fastest), RAM (warm) and SSD (cold). Large and mixture-of-experts models run best with Strata or Magnitude, which move experts between the tiers while they run. Running runtimes are added under Providers, so their models show up in the model picker and in Chats.`}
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

          <h3 className="text-sm font-semibold">{gt`Download store`}</h3>
          <Input
            placeholder={gt`Search models, or try code, vision, moe`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <div className="grid gap-2 sm:grid-cols-2">
            {catalog.map((entry) => {
              const progress = data?.downloads.find((item) => item.id === entry.id);
              return (
                <div key={entry.id} className="grid gap-2 rounded-xl border bg-card p-3">
                  <div className="flex items-start gap-3">
                    <StoreLogoTile src={FAMILY_LOGO[entry.family]} fallback={CpuIcon} />
                    <div className="min-w-0 flex-1 pt-2">
                      <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                        {entry.name}
                        {entry.recommended ? (
                          <Badge variant="info">
                            <StarIcon className="size-3" aria-hidden />
                            {gt`Top pick`}
                          </Badge>
                        ) : null}
                      </div>
                      <div className="text-xs text-muted-foreground">{entry.description}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span>{entry.parameters}</span>
                        <span>{gt`${{ gb: entry.sizeGb }} GB`}</span>
                        <Speed plan={entry.plan} />
                      </div>
                    </div>
                    {entry.installed || progress?.status === "done" ? (
                      <Badge variant="success">
                        <CheckIcon className="size-3" aria-hidden />
                        {gt`Installed`}
                      </Badge>
                    ) : progress?.status === "running" ? (
                      <span className="pt-2 text-xs tabular-nums text-muted-foreground">
                        {`${progress.percent}%`}
                      </span>
                    ) : (
                      <Button
                        size="xs"
                        variant="outline"
                        className="mt-2"
                        onClick={() => void startDownload(entry)}
                      >
                        <DownloadIcon className="size-3.5" aria-hidden />
                        {gt`Get`}
                      </Button>
                    )}
                  </div>
                  <TierBar plan={entry.plan} />
                  {progress?.status === "running" ? (
                    <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full bg-primary"
                        style={{ width: `${progress.percent}%` }}
                      />
                    </div>
                  ) : progress?.status === "failed" ? (
                    <p className="text-xs text-destructive">{progress.message}</p>
                  ) : null}
                </div>
              );
            })}
          </div>
          <p className="text-2xs text-muted-foreground">
            {gt`Speeds are estimates from how much of the model sits in VRAM, RAM and SSD. Strata (MIT) and Magnitude (Apache-2.0) are separate projects; T5 talks to them through their APIs.`}
          </p>
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}
