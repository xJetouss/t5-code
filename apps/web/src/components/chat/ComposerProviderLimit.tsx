// T5 Code: the selected provider's fullest usage limit, small on the right of the composer bar.
// Hovering it lists every limit the provider reports.
import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function ComposerProviderLimit({
  usageLimits,
}: {
  readonly usageLimits: ServerProviderUsageLimits | undefined;
}) {
  const gt = useGT();
  const visible = useClientSettings((settings) => settings.showProviderLimit);
  const windows = usageLimits?.windows ?? [];
  const capped = windows.filter((window) => window.uncapped !== true);
  if (!visible || windows.length === 0) return null;
  const fullest = capped.toSorted((left, right) => right.usedPercent - left.usedPercent)[0];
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
            aria-label={gt("Usage limit of the selected provider")}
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
