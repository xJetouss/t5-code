// T5 Code: the runtime behind the T5 Engine provider, switched in two clicks: T5 Engine's own
// llama.cpp or ik_llama.cpp, Strata, Magnitude, Basalt, Ollama, LM Studio or Jan. A runtime that is not installed
// gets T5's one-click install instead (the right build for this PC).
import type { LocalRuntime } from "@t3tools/contracts/localModels";
import { upstreamCustomModelId } from "@t3tools/shared/customModelSlug";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, DownloadIcon, PowerIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { LOCAL_MODELS_LOGO, LOCAL_RUNTIME_LOGOS } from "../../localRuntimeLogos";

/** Runtimes T5 can install itself; the others link to their website. */
const INSTALLABLE = new Set([
  "t5engine",
  "ikllama",
  "strata",
  "magnitude",
  "basalt",
  "ollama",
  "jan",
]);

const RUNTIME_ORDER = [
  "t5engine",
  "ikllama",
  "strata",
  "magnitude",
  "basalt",
  "ollama",
  "lmstudio",
  "jan",
];

function useLocalRuntimes() {
  const resolve = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.localModelsSnapshot({ environmentId, input: {} }),
    resolve,
  );
  // Only the engines T5 can switch to; the snapshot also lists others it merely detects.
  const runtimes = [...(query.data?.runtimes ?? [])]
    .filter((runtime) => RUNTIME_ORDER.includes(runtime.id))
    .sort((a, b) => RUNTIME_ORDER.indexOf(a.id) - RUNTIME_ORDER.indexOf(b.id));
  return {
    environmentId,
    runtimes,
    backend: query.data?.engine.backend ?? "t5engine",
    refresh: query.refresh,
  };
}

/** The runtimes and what choosing one does: use it, or install it first. */
function useRuntimeChooser() {
  const { environmentId, runtimes, backend, refresh } = useLocalRuntimes();
  const run = useAtomCommand(serverEnvironment.localModelsDownload, { reportFailure: false });
  const act = (id: string) => {
    if (environmentId === null) return;
    void run({ environmentId, input: { id } }).then(() => refresh());
  };
  const choose = (runtime: LocalRuntime) => {
    if (runtime.installed || runtime.running || runtime.id === "lmstudio") act(`use:${runtime.id}`);
    else if (runtime.id === "t5engine") act("engine");
    else if (INSTALLABLE.has(runtime.id)) act(`runtime:${runtime.id}`);
  };
  return { runtimes, backend, choose };
}

const LOAD_POLL_MS = 2500;
const BUSY_POLL_MS = 1000;

/** What the engine holds, asked again and again: the server loads and unloads models by itself. */
function useEngineLoad() {
  const resolve = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const { refresh, data } = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.localModelsEngine({ environmentId, input: {} }),
    resolve,
  );
  const pollMs = data?.answering || data?.loading ? BUSY_POLL_MS : LOAD_POLL_MS;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a polling timer: the server loads and unloads models by itself.
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, pollMs);
    return () => clearInterval(timer);
  }, [refresh, pollMs]);
  return { environmentId, data, refresh };
}

type EngineLoadView = ReturnType<typeof useEngineLoad>;

function UnloadButton(props: { readonly load: EngineLoadView; readonly className?: string }) {
  const gt = useGT();
  const { environmentId, data, refresh } = props.load;
  const run = useAtomCommand(serverEnvironment.localModelsDownload, { reportFailure: false });
  const [unloading, setUnloading] = useState(false);
  if (environmentId === null || !data?.model) return null;
  const blocked = data.answering || unloading;
  const label = data.loading
    ? gt`Loading ${{ model: data.model }}. Click to cancel.`
    : data.answering
      ? gt`${{ model: data.model }} is answering`
      : gt`Unload ${{ model: data.model }}. It unloads by itself after 3 minutes without a task.`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-disabled={blocked}
            className={cn(
              "flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs shadow-message-action/24 inset-shadow-control-highlight transition-all duration-150 hover:scale-105 hover:bg-message-action-hover active:inset-shadow-control-pressed active:shadow-none aria-disabled:cursor-default aria-disabled:scale-100 aria-disabled:bg-foreground/12 aria-disabled:text-muted-foreground aria-disabled:shadow-none sm:size-8",
              props.className,
            )}
            onClick={() => {
              if (blocked) return;
              setUnloading(true);
              void run({ environmentId, input: { id: "unload" } }).then(() => {
                setUnloading(false);
                refresh();
              });
            }}
          />
        }
      >
        {data.loading || unloading ? (
          <Spinner size="sm" aria-hidden="true" />
        ) : (
          <PowerIcon className="size-3.5" aria-hidden />
        )}
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Frees the memory of the model that is loaded now; nothing while none is. T5 also does it by
 * itself after three minutes without a request.
 */
export function LocalModelUnload(props: { readonly className?: string }) {
  return <UnloadButton load={useEngineLoad()} {...props} />;
}

export function TokenSpeed({ speed }: { readonly speed: number | null | undefined }) {
  const gt = useGT();
  if (!speed) return null;
  return (
    <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
      {gt`${{ speed: speed.toFixed(1) }} tokens/s`}
    </span>
  );
}

/** Beside the send button while a local model is chosen: how fast it writes, and its unload button. */
export function LocalModelStatus(props: {
  /** The id its runtime knows, or a provider's slug for it. */
  readonly model: string | null;
  /** The speed of the answer being written, when the caller knows it better than the engine. */
  readonly speed?: number | undefined;
  /** Shown when the engine has not measured this model. */
  readonly lastSpeed?: number | undefined;
  readonly buttonClassName?: string;
}) {
  const load = useEngineLoad();
  const id = props.model === null ? "" : upstreamCustomModelId(props.model).toLowerCase();
  return (
    <>
      <TokenSpeed speed={props.speed ?? load.data?.speeds?.[id] ?? props.lastSpeed} />
      <UnloadButton
        load={load}
        {...(props.buttonClassName ? { className: props.buttonClassName } : {})}
      />
    </>
  );
}

/** The engines as one row of buttons, for the provider picker while Local models is selected. */
export function LocalRuntimeChips(props: { readonly className?: string }) {
  const gt = useGT();
  const { runtimes: all, backend, choose } = useRuntimeChooser();
  // Installing an engine lives in the runtime menu and Settings; the chips switch between ready ones.
  const runtimes = all.filter(
    (runtime) => runtime.id === backend || runtime.installed || runtime.running,
  );
  if (runtimes.length === 0) return null;
  return (
    <div
      className={cn("flex flex-col gap-1.5 border-t border-border/70 px-3 py-2", props.className)}
    >
      <span className="text-2xs text-muted-foreground">{gt`Local models run on`}</span>
      <div role="radiogroup" aria-label={gt`Runtime`} className="flex flex-wrap gap-1">
        {runtimes.map((runtime) => {
          const active = runtime.id === backend;
          return (
            <button
              key={runtime.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={cn(
                "flex h-6 items-center gap-1 rounded-md border px-2 text-xs transition-colors",
                active
                  ? "border-primary/50 bg-primary/10 text-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
              onClick={() => choose(runtime)}
            >
              {active ? <CheckIcon className="size-3" aria-hidden /> : null}
              {LOCAL_RUNTIME_LOGOS[runtime.id] ? (
                <img src={LOCAL_RUNTIME_LOGOS[runtime.id]} alt="" className="size-3 rounded-sm" />
              ) : null}
              {runtime.id === "t5engine" ? gt`llama.cpp` : runtime.name}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function LocalRuntimeSwitch(props: {
  readonly className?: string;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const { runtimes, backend, choose } = useRuntimeChooser();
  const current = runtimes.find((runtime) => runtime.id === backend);
  const label = backend === "t5engine" ? gt`llama.cpp` : (current?.name ?? backend);
  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            aria-label={gt`Local runtime: ${{ name: label }}`}
            className={cn(
              "flex h-7 min-w-0 items-center gap-1.5 rounded-md border px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground data-popup-open:bg-accent",
              props.className,
            )}
          />
        }
      >
        <img
          src={LOCAL_RUNTIME_LOGOS[backend] ?? LOCAL_MODELS_LOGO}
          alt=""
          className="size-3.5 shrink-0 rounded-sm"
        />
        {props.compact ? null : <span className="shrink-0">{gt`Runtime`}</span>}
        <span className="truncate font-medium text-foreground">{label}</span>
        <ChevronDownIcon className="size-3 shrink-0" aria-hidden />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuGroup>
          <MenuGroupLabel>{gt`Engine for Local models`}</MenuGroupLabel>
          {runtimes.map((runtime) => {
            const active = runtime.id === backend;
            const usable = runtime.installed || runtime.running;
            return (
              <MenuItem key={runtime.id} onClick={() => choose(runtime)}>
                {active ? (
                  <CheckIcon className="size-4 text-primary" aria-hidden />
                ) : usable ? (
                  <span className="size-4" aria-hidden />
                ) : (
                  <DownloadIcon className="size-4 text-muted-foreground" aria-hidden />
                )}
                <img
                  src={LOCAL_RUNTIME_LOGOS[runtime.id] ?? LOCAL_MODELS_LOGO}
                  alt=""
                  className="size-4 shrink-0 rounded-sm"
                />
                <span className="flex-1">
                  {runtime.id === "t5engine" ? gt`llama.cpp` : runtime.name}
                </span>
                <span className="text-2xs text-muted-foreground">
                  {runtime.running
                    ? gt`running`
                    : runtime.installed
                      ? gt`installed`
                      : INSTALLABLE.has(runtime.id)
                        ? gt`install`
                        : gt`website`}
                </span>
              </MenuItem>
            );
          })}
        </MenuGroup>
        <MenuSeparator />
        <p className="max-w-64 px-2 py-1 text-2xs text-muted-foreground">
          {gt`One provider, any engine: switching keeps your chats and agents on "Local models". Engines that are not installed get the right build for this PC in one click.`}
        </p>
      </MenuPopup>
    </Menu>
  );
}
