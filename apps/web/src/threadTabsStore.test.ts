import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

// The unit environment has no localStorage, and the store reads it when it loads.
vi.hoisted(() => {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  });
});

import { CHATS_TAB_KEY, useThreadTabsStore } from "./threadTabsStore";

const reset = () => {
  const store = useThreadTabsStore.getState();
  store.maximizePane(0);
  store.show("a");
  store.closeOtherTabs(0, "a");
};

describe("restackPane", () => {
  beforeEach(reset);

  it("stacks two side-by-side panes, the moved one below", () => {
    useThreadTabsStore.getState().splitWith("b", "right");
    const [left, right] = useThreadTabsStore.getState().panes;
    useThreadTabsStore.getState().restackPane(0, 1, "bottom");
    const state = useThreadTabsStore.getState();
    expect(state.tree).toMatchObject({
      kind: "split",
      dir: "column",
      children: [
        { kind: "pane", id: right!.id },
        { kind: "pane", id: left!.id },
      ],
    });
    // Panes keep their tabs and ids; their order follows the layout.
    expect(state.panes.map((pane) => pane.tabs)).toEqual([["b"], ["a"]]);
  });

  it("switches only the active pane between Threads and Chats", () => {
    useThreadTabsStore.getState().splitWith("b", "right");
    const store = useThreadTabsStore.getState;
    store().focusPane(1);
    expect(store().switchMode("chats")).toBe(CHATS_TAB_KEY);
    expect(store().panes.map((pane) => pane.active)).toEqual(["a", CHATS_TAB_KEY]);
    expect(store().switchMode("code")).toBe("b");
    expect(store().panes.map((pane) => pane.tabs)).toEqual([["a"], ["b"]]);
  });

  it("puts the moved pane above for the upper half", () => {
    useThreadTabsStore.getState().splitWith("b", "right");
    const [left, right] = useThreadTabsStore.getState().panes;
    useThreadTabsStore.getState().restackPane(1, 0, "top");
    expect(useThreadTabsStore.getState().tree).toMatchObject({
      dir: "column",
      children: [{ id: right!.id }, { id: left!.id }],
    });
  });
});
