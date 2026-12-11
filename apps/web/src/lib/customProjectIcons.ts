// T5 Code: icons that Lucide does not have, drawn in its style so they take the same colours:
// a lizard, and the T5 Code app icon (the one the .exe uses).
import { createLucideIcon, type LucideIcon } from "lucide-react";

const LizardIcon = createLucideIcon("Lizard", [
  ["ellipse", { cx: "12", cy: "4.5", rx: "2", ry: "2.5", key: "head" }],
  ["path", { d: "M12 7v7.5c0 3-1.5 5-4.5 6.3c-1.8.8-3.2-.2-2.3-1.6", key: "body" }],
  ["path", { d: "M12 9.5 8.5 8 7 9", key: "front-left" }],
  ["path", { d: "M12 9.5 15.5 8 17 9", key: "front-right" }],
  ["path", { d: "M12 14 8.8 15.6 8.5 17.5", key: "back-left" }],
  ["path", { d: "M12 14l3.2 1.6.3 1.9", key: "back-right" }],
]);

const T5AppIcon = createLucideIcon("T5App", [
  ["rect", { x: "2", y: "2", width: "20", height: "20", rx: "5", key: "tile" }],
  ["path", { d: "M6.5 8h6M9.5 8v8.5", key: "t" }],
  ["path", { d: "M17.5 8h-3.2l-.4 3.6c.6-.4 1.3-.6 2-.6a2.75 2.75 0 1 1-2.3 4.3", key: "five" }],
]);

/** Saved under these names in a project's (or agent's) icon override. */
export const CUSTOM_PROJECT_ICONS: Readonly<Record<string, LucideIcon>> = {
  lizard: LizardIcon,
  "t5-app": T5AppIcon,
};
