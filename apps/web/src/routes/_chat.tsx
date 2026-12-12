import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { T } from "gt-react";
import { useEffect } from "react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import { ThreadRouteView } from "../components/ThreadRouteView";
import { AppTabsBar } from "../components/AppTabsBar";
import { LocalProvidersAutoRegister } from "../components/settings/LocalModelsSettings";
import { SplitLayout, SplitThreadPane, useSplitThreadRef } from "../components/SplitThreadPane";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { useOpenThreadPage } from "../components/workflows/WorkflowThreadPane";
import { useThreadTabsStore } from "../threadTabsStore";

/** Shown while a sidebar thread is dragged over the chat: the half it would open in. */
function SplitDropHint() {
  const zone = useThreadTabsStore((state) => state.splitDropHint);
  if (zone === null) return null;
  // The chat area: everything right of the sidebar.
  const sidebar = document.querySelector(
    '[data-slot="sidebar-container"], [data-sidebar="sidebar"]',
  );
  const left = Math.max(0, sidebar?.getBoundingClientRect().right ?? 0) + 8;
  const width = window.innerWidth - left - 8;
  const height = window.innerHeight - 16;
  const box =
    zone === "left"
      ? { left, top: 8, width: width / 2, height }
      : zone === "right"
        ? { left: left + width / 2, top: 8, width: width / 2, height }
        : zone === "top"
          ? { left, top: 8, width, height: height / 2 }
          : { left, top: 8 + height / 2, width, height: height / 2 };
  return (
    <div
      aria-hidden
      className="pointer-events-none fixed z-50 grid place-items-center rounded-xl border-2 border-dashed border-primary/60 bg-primary/10 text-sm font-medium text-foreground"
      style={box}
    >
      <T>Drop to open in split view</T>
    </div>
  );
}

/** Tells the sidebar which thread is the main one, so a drop on the left or top can swap. */
function useTrackMainThread(key: string | null) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the routed thread into the split store for sidebar drops.
  useEffect(() => {
    useThreadTabsStore.getState().setMainThreadKey(key);
  }, [key]);
}

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  // T5 Code: a second thread on the right, opened from a thread's right-click menu.
  const currentRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const splitRef = useSplitThreadRef(currentRef);
  useTrackMainThread(currentRef ? scopedThreadKey(currentRef) : null);
  const openThreadPage = useOpenThreadPage();
  const tabsOn = useThreadTabsStore((state) => state.enabled);
  if (splitRef && shownTarget && !modalOpen) {
    return (
      <>
        {shownTarget.kind === "server" ? (
          <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
        ) : null}
        <div className="flex h-svh min-w-0 flex-1 flex-col md:h-dvh">
          <AppTabsBar current={currentRef} split={splitRef} />
          <SplitLayout
            split={
              <SplitThreadPane key={splitRef.threadId} threadRef={splitRef} mainRef={currentRef} />
            }
            onCloseLeft={() => {
              useThreadTabsStore.getState().setSplit(null);
              openThreadPage(splitRef);
            }}
          >
            <ThreadRouteView target={shownTarget} className="min-h-0 min-w-0 overflow-hidden" />
          </SplitLayout>
        </div>
        <GlobalVoiceInputIndicator hidden={false} />
        <SplitDropHint />
        <LocalProvidersAutoRegister />
      </>
    );
  }
  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {shownTarget && tabsOn && !modalOpen ? (
        // T5 Code: the tab bar sits above the chat; the chat takes the rest of the height.
        <div className="flex h-svh min-w-0 flex-1 flex-col md:h-dvh">
          <AppTabsBar current={currentRef} split={null} />
          <ThreadRouteView
            target={shownTarget}
            className="min-h-0 min-w-0 flex-1 overflow-hidden"
          />
        </div>
      ) : shownTarget ? (
        <ThreadRouteView target={shownTarget} background={modalOpen} />
      ) : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : tabsOn ? (
        <div className="flex h-svh min-w-0 flex-1 flex-col md:h-dvh">
          <AppTabsBar current={null} split={null} />
          <div className="flex min-h-0 flex-1 *:h-full! *:min-h-0">
            <Outlet />
          </div>
        </div>
      ) : (
        <Outlet />
      )}
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
      <SplitDropHint />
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
