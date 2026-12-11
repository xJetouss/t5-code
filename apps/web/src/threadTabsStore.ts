// T5 Code: the threads open as tabs above the chat, and the one shown next to it in split view.
// Kept per browser profile; threads are stored by their scoped key.
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

const MAX_TABS = 12;

interface ThreadTabsState {
  readonly tabs: ReadonlyArray<string>;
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
}

export const useThreadTabsStore = create<ThreadTabsState>()(
  persist(
    (set) => ({
      tabs: [],
      split: null,
      open: (key) =>
        set((state) =>
          state.tabs.includes(key) ? state : { tabs: [...state.tabs, key].slice(-MAX_TABS) },
        ),
      close: (key) =>
        set((state) => ({
          tabs: state.tabs.filter((tab) => tab !== key),
          split: state.split === key ? null : state.split,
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
    }),
    {
      name: "t5:thread-tabs:v1",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        tabs: state.tabs,
        split: state.split,
        splitRatio: state.splitRatio,
      }),
    },
  ),
);
