import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";

import { ThreadRouteView } from "../components/ThreadRouteView";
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

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  // T5 Code: a second thread on the right, opened from a thread's right-click menu.
  const currentRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const splitRef = useSplitThreadRef(currentRef);
  const openThreadPage = useOpenThreadPage();
  if (splitRef && shownTarget && !modalOpen) {
    return (
      <>
        {shownTarget.kind === "server" ? (
          <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
        ) : null}
        <div className="flex h-svh min-w-0 flex-1 flex-col md:h-dvh">
          <SplitLayout
            split={<SplitThreadPane key={splitRef.threadId} threadRef={splitRef} />}
            onCloseLeft={() => {
              useThreadTabsStore.getState().setSplit(null);
              openThreadPage(splitRef);
            }}
          >
            <ThreadRouteView target={shownTarget} className="min-h-0 min-w-0 overflow-hidden" />
          </SplitLayout>
        </div>
        <GlobalVoiceInputIndicator hidden={false} />
      </>
    );
  }
  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {shownTarget ? (
        <ThreadRouteView target={shownTarget} background={modalOpen} />
      ) : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <Outlet />
      )}
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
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
