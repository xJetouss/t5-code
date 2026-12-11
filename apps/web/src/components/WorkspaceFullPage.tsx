// T5 Code: a page that fills the workspace next to the sidebar (not a popup), with a title bar
// row that drags the window in Electron. Used by the Workflows and Agents tabs.
import type { ReactNode } from "react";

import { isElectron } from "../env";
import { SidebarInset } from "./ui/sidebar";
import { ScrollArea } from "./ui/scroll-area";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

export function WorkspaceFullPage(props: {
  readonly icon: ReactNode;
  readonly title: string;
  /** Buttons at the end of the header. */
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <span className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium">
            {props.icon}
            <span className="truncate">{props.title}</span>
          </span>
          {props.actions ? (
            <span className="flex items-center gap-1.5 [-webkit-app-region:no-drag]">
              {props.actions}
            </span>
          ) : null}
        </WorkspacePageHeader>
        <ScrollArea className="min-h-0 flex-1" observeContent>
          <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-6">
            {props.children}
          </div>
        </ScrollArea>
      </div>
    </SidebarInset>
  );
}
