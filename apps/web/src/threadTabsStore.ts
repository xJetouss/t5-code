// T5 Code: the threads open as tabs above the chat, and the one shown next to it in split view.
// Kept per browser profile; threads are stored by their scoped key.
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

const MAX_TABS = 16;

/** Tab keys for pages start with this, e.g. "page:/chats"; other keys are thread keys. */
export const PAGE_TAB_PREFIX = "page:";

export type SplitPanel = "terminal" | "right" | "details";
export type SplitZone = "left" | "right" | "top" | "bottom";

interface ThreadTabsState {
  readonly tabs: ReadonlyArray<string>;
  /** Tabs are on (Settings → General → Tabs). */
  readonly enabled: boolean;
  readonly setEnabled: (enabled: boolean) => void;
  /** The optional Training tab beside Threads, Workflows, Agents and Chats. */
  readonly showTraining: boolean;
  readonly setShowTraining: (shown: boolean) => void;
  /** The tab that shows what is on screen. */
  readonly activeTab: string | null;
  /** The next place shown opens in a new tab instead of the current one. */
  readonly newTabRequested: boolean;
  readonly requestNewTab: () => void;
  /** Shows a place: its own tab if it has one, else in the current tab, else in a new tab. */
  readonly show: (key: string) => void;
  /** Marks a tab as the current one before its place is navigated to. */
  readonly select: (key: string) => void;
  /** The thread shown in the right half, or null without split view. */
  readonly split: string | null;
  readonly open: (key: string) => void;
  readonly close: (key: string) => void;
  /** Keeps only this tab (and the split thread). */
  readonly closeOthers: (key: string) => void;
  /** Moves a tab before or after another one. */
  readonly move: (key: string, target: string, after: boolean) => void;
  readonly setSplit: (key: string | null) => void;
  /** The half the user clicked last in split view; opening a thread replaces that half. */
  readonly activePane: "left" | "right";
  readonly setActivePane: (pane: "left" | "right") => void;
  /** Share of the width the left thread takes in split view, 0.25 to 0.75. */
  readonly splitRatio: number;
  readonly setSplitRatio: (ratio: number) => void;
  /** Where a sidebar thread dragged over the chat would land; null when not over a split zone. */
  readonly splitDropHint: SplitZone | null;
  readonly setSplitDropHint: (zone: SplitZone | null) => void;
  /** Side by side (row) or one above the other (column). */
  readonly splitDirection: "row" | "column";
  readonly setSplitDirection: (direction: "row" | "column") => void;
  /** The thread shown in the main (left or top) half, kept by the chat layout. */
  readonly mainThreadKey: string | null;
  readonly setMainThreadKey: (key: string | null) => void;
  /**
   * A panel to open once this thread is the main one. The terminal, right panel and details card
   * belong to the main chat, so a split half's buttons swap the halves and open the panel there.
   */
  readonly pendingPanel: { readonly threadKey: string; readonly panel: SplitPanel } | null;
  readonly setPendingPanel: (
    pending: { readonly threadKey: string; readonly panel: SplitPanel } | null,
  ) => void;
}

export const useThreadTabsStore = create<ThreadTabsState>()(
  persist(
    (set) => ({
      tabs: [],
      enabled: true,
      setEnabled: (enabled) => set({ enabled }),
      showTraining: false,
      setShowTraining: (shown) => set({ showTraining: shown }),
      activeTab: null,
      newTabRequested: false,
      requestNewTab: () => set({ newTabRequested: true }),
      select: (key) => set({ activeTab: key }),
      show: (key) =>
        set((state) => {
          if (state.tabs.includes(key)) {
            return state.activeTab === key && !state.newTabRequested
              ? state
              : { activeTab: key, newTabRequested: false };
          }
          const at = state.activeTab === null ? -1 : state.tabs.indexOf(state.activeTab);
          if (at < 0 || state.newTabRequested) {
            return {
              tabs: [...state.tabs, key].slice(-MAX_TABS),
              activeTab: key,
              newTabRequested: false,
            };
          }
          const tabs = [...state.tabs];
          tabs[at] = key;
          return { tabs, activeTab: key };
        }),
      split: null,
      open: (key) =>
        set((state) =>
          state.tabs.includes(key) ? state : { tabs: [...state.tabs, key].slice(-MAX_TABS) },
        ),
      close: (key) =>
        set((state) => ({
          tabs: state.tabs.filter((tab) => tab !== key),
          split: state.split === key ? null : state.split,
          activeTab: state.activeTab === key ? null : state.activeTab,
        })),
      closeOthers: (key) =>
        set((state) => ({
          tabs: state.tabs.filter((tab) => tab === key || tab === state.split),
        })),
      move: (key, target, after) =>
        set((state) => {
          if (key === target || !state.tabs.includes(key)) return state;
          const rest = state.tabs.filter((tab) => tab !== key);
          const at = rest.indexOf(target);
          if (at < 0) return state;
          rest.splice(after ? at + 1 : at, 0, key);
          return { tabs: rest };
        }),
      setSplit: (key) => set({ split: key, activePane: key === null ? "left" : "right" }),
      activePane: "left",
      setActivePane: (pane) =>
        set((state) => (state.activePane === pane ? state : { activePane: pane })),
      splitRatio: 0.5,
      setSplitRatio: (ratio) => set({ splitRatio: Math.min(0.75, Math.max(0.25, ratio)) }),
      splitDropHint: null,
      splitDirection: "row",
      setSplitDirection: (direction) => set({ splitDirection: direction }),
      mainThreadKey: null,
      setMainThreadKey: (key) =>
        set((state) => (state.mainThreadKey === key ? state : { mainThreadKey: key })),
      pendingPanel: null,
      setPendingPanel: (pending) => set({ pendingPanel: pending }),
      setSplitDropHint: (zone) =>
        set((state) => (state.splitDropHint === zone ? state : { splitDropHint: zone })),
    }),
    {
      name: "t5:thread-tabs:v1",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        tabs: state.tabs,
        enabled: state.enabled,
        showTraining: state.showTraining,
        activeTab: state.activeTab,
        split: state.split,
        splitRatio: state.splitRatio,
        splitDirection: state.splitDirection,
      }),
    },
  ),
);
