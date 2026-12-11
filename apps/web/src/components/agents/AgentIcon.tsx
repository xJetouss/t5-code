// T5 Code: an agent's icon, a Lucide icon in the colour the user picked (as for project icons).
import type { CustomAgent, ProjectIconColor } from "@t3tools/contracts";
import { BotIcon } from "lucide-react";
import { createElement } from "react";

import { cn } from "~/lib/utils";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { projectIconColorClassName } from "../../projectIconColors";

export function AgentIcon(props: {
  readonly agent: Pick<CustomAgent, "icon" | "color">;
  readonly className?: string;
  /** Draw the icon on a tinted square, as on agent cards. */
  readonly tile?: boolean;
}) {
  const icon = (props.agent.icon && lucideIconByName(props.agent.icon)) || BotIcon;
  const color: ProjectIconColor = props.agent.color ?? "gray";
  const glyph = createElement(icon, {
    "aria-hidden": true,
    className: cn("shrink-0", props.tile ? "size-4" : (props.className ?? "size-3.5")),
  });
  if (!props.tile) {
    return <span className={cn("inline-flex", projectIconColorClassName(color))}>{glyph}</span>;
  }
  return (
    <span
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-lg bg-current/10",
        projectIconColorClassName(color),
        props.className,
      )}
    >
      {glyph}
    </span>
  );
}
