import { Outlet, createFileRoute, redirect, useLocation } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import { ThreadRouteView } from "../components/ThreadRouteView";
import { tabKeyForLocation } from "../components/AppTabsBar";
import { LocalProvidersAutoRegister } from "../components/settings/LocalModelsSettings";
import { Workspace } from "../components/SplitThreadPane";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { useThreadTabsStore } from "../threadTabsStore";

/** Tells the sidebar which thread is the main one. */
function useTrackMainThread(key: string | null) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the routed thread into the workspace store for sidebar drops.
  useEffect(() => {
    useThreadTabsStore.getState().setMainThreadKey(key);
  }, [key]);
}

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  const currentRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  useTrackMainThread(currentRef ? scopedThreadKey(currentRef) : null);
  const pathname = useLocation({ select: (location) => location.pathname });
  const tabsOn = useThreadTabsStore((state) => state.enabled);
  const paneCount = useThreadTabsStore((state) => state.panes.length);
  const currentKey = tabKeyForLocation(
    pathname,
    currentRef,
    shownTarget?.kind === "draft" ? shownTarget.draftId : null,
  );
  // Under Settings, Usage or Local models the panes keep the key they had, so the modal page
  // never becomes a tab and the split stays as it was.
  const [backgroundKey, setBackgroundKey] = useState(() =>
    modalOpen ? tabKeyForLocation("/", currentRef, null) : currentKey,
  );
  if (!modalOpen && backgroundKey !== currentKey) setBackgroundKey(currentKey);
  // T5 Code: tabs and split panes, unless tabs are off and there is one pane. The workspace stays
  // mounted (inert) under a modal page, so opening Settings neither closes nor rebuilds the split.
  const workspace = tabsOn || paneCount > 1;
  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {workspace ? (
        <Workspace
          currentKey={modalOpen ? backgroundKey : currentKey}
          showTabs={tabsOn}
          background={modalOpen}
          content={
            shownTarget ? (
              <ThreadRouteView
                target={shownTarget}
                background={modalOpen}
                className="min-h-0 min-w-0 flex-1 overflow-hidden"
              />
            ) : modalOpen ? (
              <div className="min-h-0 min-w-0 flex-1 bg-background" />
            ) : (
              <div className="flex min-h-0 min-w-0 flex-1 *:h-full! *:min-h-0">
                <Outlet />
              </div>
            )
          }
        />
      ) : shownTarget ? (
        <ThreadRouteView target={shownTarget} background={modalOpen} />
      ) : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <Outlet />
      )}
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
      <LocalProvidersAutoRegister />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
