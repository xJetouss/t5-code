import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";

import { buildThreadRouteParams } from "../threadRoutes";
import { DRAFT_TAB_PREFIX, PAGE_TAB_PREFIX } from "../threadTabsStore";

/** Navigates to a tab key; null goes home. */
export function useOpenTabKey() {
  const navigate = useNavigate();
  return (key: string | null) => {
    if (key === null) {
      void navigate({ to: "/" });
      return;
    }
    if (key.startsWith(PAGE_TAB_PREFIX)) {
      void navigate({ to: key.slice(PAGE_TAB_PREFIX.length) });
      return;
    }
    if (key.startsWith(DRAFT_TAB_PREFIX)) {
      void navigate({
        to: "/draft/$draftId",
        params: { draftId: key.slice(DRAFT_TAB_PREFIX.length) },
      });
      return;
    }
    const ref = parseScopedThreadKey(key);
    if (ref) {
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    }
  };
}
