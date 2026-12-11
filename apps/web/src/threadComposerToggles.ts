// T5 Code: Caveman and Graphify can differ per thread, so each window and each half of split view
// keeps its own. A thread without its own choice follows the global setting.
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { useClientSettings } from "./hooks/useSettings";

type Toggle = "caveman" | "graphify";

interface ThreadComposerTogglesState {
  readonly byThread: Readonly<Record<string, Partial<Record<Toggle, boolean>>>>;
  readonly set: (threadKey: string, toggle: Toggle, value: boolean) => void;
}

const MAX_THREADS = 300;

const useThreadComposerTogglesStore = create<ThreadComposerTogglesState>()(
  persist(
    (set) => ({
      byThread: {},
      set: (threadKey, toggle, value) =>
        set((state) => {
          const next = {
            ...state.byThread,
            [threadKey]: { ...state.byThread[threadKey], [toggle]: value },
          };
          const keys = Object.keys(next);
          // Oldest choices go first once many threads have one.
          for (const key of keys.slice(0, Math.max(0, keys.length - MAX_THREADS))) delete next[key];
          return { byThread: next };
        }),
    }),
    {
      name: "t5:thread-composer-toggles:v1",
      storage: createJSONStorage(() => localStorage),
    },
  ),
);

/** This thread's Caveman or Graphify choice, else the global setting. */
export function useThreadComposerToggle(threadKey: string | null, toggle: Toggle): boolean {
  const global = useClientSettings((settings) =>
    toggle === "caveman" ? settings.cavemanEnabled : settings.graphifyEnabled,
  );
  const own = useThreadComposerTogglesStore((state) =>
    threadKey === null ? undefined : state.byThread[threadKey]?.[toggle],
  );
  return own ?? global;
}

export function setThreadComposerToggle(threadKey: string, toggle: Toggle, value: boolean): void {
  useThreadComposerTogglesStore.getState().set(threadKey, toggle, value);
}
