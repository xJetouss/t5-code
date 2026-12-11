// T5 Code: the look shared by the composer's on/off switches (Graphify, Short prompt): a small
// checkbox and an icon, highlighted while on.
import type { ComponentType } from "react";

import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function ComposerIconToggle(props: {
  readonly checked: boolean;
  readonly label: string;
  readonly tooltip: string;
  readonly icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  readonly onToggle: () => void;
}) {
  const Icon = props.icon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            role="checkbox"
            aria-checked={props.checked}
            aria-label={props.label}
            onClick={props.onToggle}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium transition-colors",
              props.checked
                ? "bg-primary/12 text-primary ring-1 ring-inset ring-primary/30"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          />
        }
      >
        <span
          aria-hidden
          className={cn(
            "grid size-3.5 place-items-center rounded-sm border",
            props.checked ? "border-primary bg-primary text-primary-foreground" : "border-border",
          )}
        >
          {props.checked ? (
            <svg
              viewBox="0 0 12 12"
              className="size-2.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M2.5 6.2 5 8.5l4.5-5" />
            </svg>
          ) : null}
        </span>
        <Icon className="size-3.5" aria-hidden />
      </TooltipTrigger>
      <TooltipPopup>{props.tooltip}</TooltipPopup>
    </Tooltip>
  );
}
