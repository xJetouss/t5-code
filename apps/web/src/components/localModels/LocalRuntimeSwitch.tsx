// T5 Code: the runtime behind the T5 Engine provider, switched in two clicks: T5 Engine's own
// llama.cpp, Strata, Magnitude, Basalt, Ollama, LM Studio or Jan. A runtime that is not installed
// gets T5's one-click install instead (the right build for this PC).
import type { LocalRuntime } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, DownloadIcon } from "lucide-react";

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
import { LOCAL_MODELS_LOGO, LOCAL_RUNTIME_LOGOS } from "../../localRuntimeLogos";

/** Runtimes T5 can install itself; the others link to their website. */
const INSTALLABLE = new Set(["t5engine", "strata", "magnitude", "basalt", "ollama", "jan"]);

const RUNTIME_ORDER = ["t5engine", "strata", "magnitude", "basalt", "ollama", "lmstudio", "jan"];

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
