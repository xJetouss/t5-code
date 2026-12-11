// T5 Code: the selected provider's fullest usage limit, small on the right of the composer bar.
// Hovering it lists every limit the provider reports.
import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ActivityIcon } from "lucide-react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

type UsageWindow = ServerProviderUsageLimits["windows"][number];

/** Whether a limit counts for `model`: one scoped to other models or providers does not. */
function usageWindowAppliesTo(window: UsageWindow, model: string | null): boolean {
  if (model === null) return window.modelIds === undefined && window.providerIds === undefined;
  if (window.modelIds !== undefined) {
    // An empty list is a limit the API cannot pin on one model; it may be this one.
    return window.modelIds.length === 0 || window.modelIds.includes(model);
  }
  if (window.providerIds !== undefined) {
    const provider = model.includes("/") ? model.slice(0, model.indexOf("/")) : model;
    return window.providerIds.includes(provider);
  }
  return true;
}

/** Prefer a limit scoped to the current model; fall back to the fullest account-wide limit. */
function pickRelevantWindow(
  windows: ReadonlyArray<UsageWindow>,
  _model: string | null,
): UsageWindow | undefined {
  const modelScoped = windows.filter((window) => window.modelIds !== undefined);
  const candidates = modelScoped.length > 0 ? modelScoped : windows;
  return candidates.toSorted((left, right) => right.usedPercent - left.usedPercent)[0];
}

export function ComposerProviderLimit({
  usageLimits,
  model,
}: {
  readonly usageLimits: ServerProviderUsageLimits | undefined;
  /** The selected model; only limits that count for it are shown. */
  readonly model: string | null;
}) {
  const gt = useGT();
  const visible = useClientSettings((settings) => settings.showProviderLimit);
  const windows = (usageLimits?.windows ?? []).filter((window) =>
    usageWindowAppliesTo(window, model),
  );
  const capped = windows.filter((window) => window.uncapped !== true);
  if (!visible || windows.length === 0) return null;
  // T5 Code: a provider without a cap (NVIDIA, Inception, Cloudflare, a broker…) still shows
  // what went through it, as a counter instead of a ring.
  if (capped.length === 0) {
    const counter = windows[0];
    const short = counter?.amountText?.split(" · ").at(-1) ?? null;
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              className="inline-flex h-7 shrink-0 cursor-default items-center gap-1 rounded-md px-1 text-xs text-muted-foreground tabular-nums"
              aria-label={gt`Usage of the selected provider`}
            />
          }
        >
          <ActivityIcon className="size-3.5" aria-hidden />
          {short ? <span>{short}</span> : null}
        </TooltipTrigger>
        <TooltipPopup>
          <div className="flex flex-col gap-0.5 text-xs">
            {windows.map((window) => (
              <div key={window.id} className="flex justify-between gap-4">
                <span>{window.label}</span>
                <span className="tabular-nums text-muted-foreground">
                  {window.amountText ?? ""}
                </span>
              </div>
            ))}
          </div>
        </TooltipPopup>
      </Tooltip>
    );
  }
  const fullest = pickRelevantWindow(capped, model);
  const percent = fullest ? Math.round(fullest.usedPercent) : null;
  const tone =
    percent === null
      ? "text-muted-foreground"
      : percent >= 90
        ? "text-destructive"
        : percent >= 70
          ? "text-warning"
          : "text-muted-foreground";
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "inline-flex h-7 shrink-0 cursor-default items-center gap-1 rounded-md px-1 text-xs tabular-nums",
              tone,
            )}
            aria-label={gt`Usage limit of the selected provider`}
          />
        }
      >
        <svg viewBox="0 0 14 14" className="size-3.5 -rotate-90" aria-hidden="true">
          <circle
            cx="7"
            cy="7"
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeOpacity="0.25"
            strokeWidth="2"
          />
          {percent === null ? null : (
            <circle
              cx="7"
              cy="7"
              r={radius}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={`${(circumference * percent) / 100} ${circumference}`}
            />
          )}
        </svg>
        {percent === null ? null : <span>{percent}%</span>}
      </TooltipTrigger>
      <TooltipPopup>
        <div className="flex flex-col gap-0.5 text-xs">
          {windows.map((window) => (
            <div key={window.id} className="flex justify-between gap-4">
              <span>{window.label}</span>
              <span className="tabular-nums text-muted-foreground">
                {window.amountText ??
                  (window.uncapped === true ? "" : `${Math.round(window.usedPercent)}%`)}
              </span>
            </div>
          ))}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
