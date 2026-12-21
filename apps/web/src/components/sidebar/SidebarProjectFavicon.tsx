import { FolderIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ProjectFavicon } from "../ProjectFavicon";

/** T5 Code: a project's icon in the sidebar; a plain folder when folder icons are on. */
export function SidebarProjectFavicon(props: ComponentProps<typeof ProjectFavicon>) {
  const folderIcons = useClientSettings((settings) => settings.sidebarFolderIcons);
  if (!folderIcons) return <ProjectFavicon {...props} />;
  return (
    <FolderIcon
      className={cn("size-4 shrink-0 text-muted-foreground", props.className)}
      aria-hidden
    />
  );
}
