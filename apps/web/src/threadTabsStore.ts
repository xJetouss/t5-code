// T5 Code: the workspace layout. The main area holds one to four panes in a layout tree of row and
// column splits (e.g. one pane left, two stacked right); each pane has its own tabs (threads, new threads and pages such as Chats). The focused pane is
// the one the router shows, with the full chat (terminal, right panel, details); the others show
// their active thread as an embedded chat. Kept per browser profile.
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

const MAX_TABS = 16;
export const MAX_PANES = 4;
const MIN_SIZE = 0.12;

/** Tab keys for pages start with this, e.g. "page:/chats". */
export const PAGE_TAB_PREFIX = "page:";
export const CHATS_TAB_KEY = `${PAGE_TAB_PREFIX}/chats`;
/** Tab keys for new threads not sent yet: "draft:<draftId>". */
export const DRAFT_TAB_PREFIX = "draft:";

export type SplitPanel = "terminal" | "right" | "details";
export type SplitZone = "left" | "right" | "top" | "bottom" | "center";
/**
 * Presets: side by side, stacked, or a grid (with three panes one fills the left, or with
 * "grid-right" the right, and the other two stack).
 */
export type SplitLayout = "row" | "column" | "grid" | "grid-right";

export interface WorkspacePane {
  readonly id: string;
  readonly tabs: ReadonlyArray<string>;
  readonly active: string | null;
}

const newPaneId = () => `pane-${Math.random().toString(36).slice(2, 9)}`;
const makePane = (tabs: ReadonlyArray<string>, active: string | null = tabs[0] ?? null) => ({
  id: newPaneId(),
  tabs,
  active,
});
const evenSizes = (count: number) => Array.from({ length: count }, () => 1 / count);

/** The layout: panes nested in row (side by side) and column (stacked) splits. */
export type LayoutNode =
  | { readonly kind: "pane"; readonly id: string }
  | {
      readonly kind: "split";
      readonly dir: "row" | "column";
      readonly children: ReadonlyArray<LayoutNode>;
      readonly sizes: ReadonlyArray<number>;
    };

const leaf = (id: string): LayoutNode => ({ kind: "pane", id });
const splitNode = (dir: "row" | "column", children: ReadonlyArray<LayoutNode>): LayoutNode =>
  children.length === 1
    ? children[0]!
    : { kind: "split", dir, children, sizes: evenSizes(children.length) };

export function treePaneIds(node: LayoutNode): ReadonlyArray<string> {
  return node.kind === "pane" ? [node.id] : node.children.flatMap(treePaneIds);
}

/** Drops leaves of missing panes, merges single-child and same-direction splits, adds new panes. */
export function syncTree(node: LayoutNode, panes: ReadonlyArray<WorkspacePane>): LayoutNode {
  const ids = new Set(panes.map((pane) => pane.id));
  const prune = (current: LayoutNode): LayoutNode | null => {
    if (current.kind === "pane") return ids.has(current.id) ? current : null;
    const kept: LayoutNode[] = [];
    const keptSizes: number[] = [];
    current.children.forEach((child, index) => {
      const next = prune(child);
      if (next === null) return;
      const size = current.sizes[index] ?? 1 / current.children.length;
      if (next.kind === "split" && next.dir === current.dir) {
        next.children.forEach((grand, at) => {
          kept.push(grand);
          keptSizes.push(size * (next.sizes[at] ?? 1 / next.children.length));
        });
      } else {
        kept.push(next);
        keptSizes.push(size);
      }
    });
    if (kept.length === 0) return null;
    if (kept.length === 1) return kept[0]!;
    const total = keptSizes.reduce((sum, size) => sum + size, 0) || 1;
    return { ...current, children: kept, sizes: keptSizes.map((size) => size / total) };
  };
  let tree = prune(node);
  const present = new Set(tree ? treePaneIds(tree) : []);
  for (const pane of panes) {
    if (present.has(pane.id)) continue;
    tree = tree === null ? leaf(pane.id) : insertBeside(tree, null, pane.id, "right");
  }
  return tree ?? leaf(panes[0]?.id ?? "");
}

/** Puts a new pane on one side of `targetId` (null: the whole layout), splitting it if needed. */
export function insertBeside(
  node: LayoutNode,
  targetId: string | null,
  newId: string,
  zone: Exclude<SplitZone, "center">,
): LayoutNode {
  const dir = zone === "left" || zone === "right" ? "row" : "column";
  const first = zone === "left" || zone === "top";
  const wrap = (current: LayoutNode): LayoutNode => {
    if (current.kind === "split" && current.dir === dir) {
      const children = first
        ? [leaf(newId), ...current.children]
        : [...current.children, leaf(newId)];
      const share = 1 / children.length;
      const scaled = current.sizes.map((size) => size * (1 - share));
      return { ...current, children, sizes: first ? [share, ...scaled] : [...scaled, share] };
    }
    return splitNode(dir, first ? [leaf(newId), current] : [current, leaf(newId)]);
  };
  if (targetId === null) return wrap(node);
  const visit = (current: LayoutNode): LayoutNode => {
    if (current.kind === "pane") return current.id === targetId ? wrap(current) : current;
    const at = current.children.findIndex(
      (child) => child.kind === "pane" && child.id === targetId,
    );
    if (at >= 0 && current.dir === dir) {
      // Same direction: a sibling that takes half of the target's share.
      const children = [...current.children];
      const sizes = [...current.sizes];
      const half = (sizes[at] ?? 1 / children.length) / 2;
      sizes[at] = half;
      children.splice(first ? at : at + 1, 0, leaf(newId));
      sizes.splice(first ? at : at + 1, 0, half);
      return { ...current, children, sizes };
    }
    return { ...current, children: current.children.map(visit) };
  };
  return visit(node);
}

function mapTreeIds(node: LayoutNode, map: (id: string) => string): LayoutNode {
  return node.kind === "pane"
    ? leaf(map(node.id))
    : { ...node, children: node.children.map((child) => mapTreeIds(child, map)) };
}

function evenTree(node: LayoutNode): LayoutNode {
  return node.kind === "pane"
    ? node
    : { ...node, sizes: evenSizes(node.children.length), children: node.children.map(evenTree) };
}

/** A preset: all side by side, all stacked, or one pane full height beside the others stacked. */
export function presetTree(layout: SplitLayout, ids: ReadonlyArray<string>): LayoutNode {
  const leaves = ids.map(leaf);
  if (layout === "row" || ids.length < 3)
    return splitNode(layout === "column" ? "column" : "row", leaves);
  if (layout === "column") return splitNode("column", leaves);
  if (ids.length === 3) {
    const [a, b, c] = leaves as [LayoutNode, LayoutNode, LayoutNode];
    return layout === "grid-right"
      ? splitNode("row", [splitNode("column", [a, b]), c])
      : splitNode("row", [a, splitNode("column", [b, c])]);
  }
  const [a, b, c, d] = leaves as [LayoutNode, LayoutNode, LayoutNode, LayoutNode];
  return splitNode("row", [splitNode("column", [a, c]), splitNode("column", [b, d])]);
}

/** Which preset a tree matches, for the layout menu; "custom" for a mixed layout of its own. */
export function treePreset(node: LayoutNode): SplitLayout | "custom" {
  if (node.kind === "pane") return "row";
  if (node.children.every((child) => child.kind === "pane")) return node.dir;
  const ids = treePaneIds(node);
  for (const layout of ["grid", "grid-right"] as const) {
    if (JSON.stringify(stripSizes(presetTree(layout, ids))) === JSON.stringify(stripSizes(node)))
      return layout;
  }
  return "custom";
}

function stripSizes(node: LayoutNode): unknown {
  return node.kind === "pane" ? node.id : [node.dir, node.children.map(stripSizes)];
}

export interface DropHint {
  readonly pane: number;
  readonly zone: SplitZone;
  /**
   * The dragged tab is its pane's only one: that pane moves above or below the target as a whole
   * (the two stack), instead of a new pane opening and the old one closing.
   */
  readonly restack?: { readonly fromPane: number };
}

/** The tab being dragged; drag-over events cannot read the drag's data, only its types. */
export interface TabDrag {
  readonly key: string;
  readonly pane: number;
}

interface ThreadTabsState {
  /** Tabs are on (Settings → Labs → Tabs). */
  readonly enabled: boolean;
  readonly setEnabled: (enabled: boolean) => void;

  readonly panes: ReadonlyArray<WorkspacePane>;
  /** The pane the router shows. */
  readonly focused: number;
  /**
   * The pane last clicked when it is not the focused one (null: the focused pane). It carries the
   * focus ring and the sidebar's mode, and the next place the router shows opens in it.
   */
  readonly activePaneId: string | null;
  readonly activatePane: (index: number) => void;
  /** How the panes are arranged; its leaves are the panes' ids. */
  readonly tree: LayoutNode;
  readonly setLayout: (layout: SplitLayout) => void;
  /** Moves a pane one place earlier (-1) or later (1), with its size. */
  readonly movePane: (index: number, delta: -1 | 1) => void;

  /** The next place shown opens in a new tab of the focused pane. */
  readonly newTabRequested: boolean;
  readonly requestNewTab: () => void;
  /** The router now shows this place: it becomes the focused pane's active tab. */
  readonly show: (key: string) => void;
  /** Adds a tab without switching to it, like a middle click on a browser link. */
  readonly openInBackground: (key: string) => void;
  /**
   * The Threads/Chats switch: only the active pane's active tab changes, to Chats or back to the
   * tab Chats replaced. Returns the key the router should show (null: the start page).
   */
  readonly switchMode: (mode: "chats" | "code") => string | null;
  /** Per pane id: the tab Chats replaced, so Threads brings it back. */
  readonly modeReturn: Readonly<Record<string, string>>;
  /** Replaces a tab key in every pane (a new thread that was sent becomes a thread). */
  readonly renameTab: (from: string, to: string) => void;
  /** Makes a pane the focused one; the caller navigates to its active tab. */
  readonly focusPane: (index: number, activeKey?: string) => void;
  /** Opens a key in a new pane beside a pane (left/right/top/bottom) or in it (center). */
  readonly splitWith: (key: string, zone: SplitZone, paneIndex?: number) => void;
  readonly closePane: (index: number) => void;
  /** Keeps only this pane. */
  readonly maximizePane: (index: number) => void;
  readonly closeTab: (paneIndex: number, key: string) => void;
  readonly closeOtherTabs: (paneIndex: number, key: string) => void;
  /** Moves a tab within or between panes, before or after another tab (or to the end). */
  readonly moveTab: (
    key: string,
    fromPane: number,
    toPane: number,
    target: string | null,
    after: boolean,
  ) => void;
  /**
   * Drags the divider before child `index` of the split at `path` (child indexes from the root)
   * to `fraction` of that split's width or height.
   */
  readonly setDivider: (path: ReadonlyArray<number>, index: number, fraction: number) => void;
  readonly resetSizes: () => void;

  /** Where something dragged over the main area would land. */
  readonly splitDropHint: DropHint | null;
  readonly setSplitDropHint: (hint: DropHint | null) => void;
  readonly tabDrag: TabDrag | null;
  readonly setTabDrag: (drag: TabDrag | null) => void;
  /** Moves a whole pane above, below or beside another one, keeping its tabs and id. */
  readonly restackPane: (
    fromPane: number,
    toPane: number,
    zone: Exclude<SplitZone, "center">,
  ) => void;
  /** The thread the router shows, kept by the chat layout. */
  readonly mainThreadKey: string | null;
  readonly setMainThreadKey: (key: string | null) => void;
  /** A panel to open once this thread is the focused one. */
  readonly pendingPanel: { readonly threadKey: string; readonly panel: SplitPanel } | null;
  readonly setPendingPanel: (
    pending: { readonly threadKey: string; readonly panel: SplitPanel } | null,
  ) => void;
}

/** Drops empty panes (one pane always stays) and keeps the focus on the same pane. */
function normalize(panes: ReadonlyArray<WorkspacePane>, focusedId: string | undefined) {
  const kept = panes.filter((entry) => entry.tabs.length > 0);
  const list = kept.length > 0 ? kept : [makePane([])];
  const focused = Math.max(
    0,
    list.findIndex((entry) => entry.id === focusedId),
  );
  return { panes: list, focused };
}

function withoutKey(entry: WorkspacePane, key: string): WorkspacePane {
  if (!entry.tabs.includes(key)) return entry;
  const at = entry.tabs.indexOf(key);
  const tabs = entry.tabs.filter((tab) => tab !== key);
  return {
    ...entry,
    tabs,
    active: entry.active === key ? (tabs[Math.min(at, tabs.length - 1)] ?? null) : entry.active,
  };
}

export const useThreadTabsStore = create<ThreadTabsState>()(
  persist(
    (rawSet, get) => {
      // Every change to the panes keeps the layout tree's leaves in step with them.
      const set = (
        update: (state: ThreadTabsState) => Partial<ThreadTabsState> | ThreadTabsState,
      ) =>
        rawSet((state) => {
          const next = update(state);
          if (next === state || !next.panes || next.tree) return next;
          return { ...next, tree: syncTree(state.tree, next.panes) };
        });
      const firstPane = makePane([]);
      return {
        enabled: true,
        setEnabled: (enabled) => set(() => ({ enabled })),

        panes: [firstPane],
        tree: leaf(firstPane.id),
        focused: 0,
        activePaneId: null,
        activatePane: (index) =>
          set((state) => {
            const id = index === state.focused ? null : (state.panes[index]?.id ?? null);
            return state.activePaneId === id ? state : { activePaneId: id };
          }),
        setLayout: (layout) =>
          set((state) => ({
            tree: presetTree(
              layout,
              state.panes.map((pane) => pane.id),
            ),
          })),
        movePane: (index, delta) =>
          set((state) => {
            const other = index + delta;
            const a = state.panes[index];
            const b = state.panes[other];
            if (!a || !b) return state;
            const panes = [...state.panes];
            [panes[index], panes[other]] = [b, a];
            const focusedId = state.panes[state.focused]?.id;
            return {
              panes,
              // The two panes trade places in the layout too.
              tree: mapTreeIds(state.tree, (id) => (id === a.id ? b.id : id === b.id ? a.id : id)),
              focused: Math.max(
                0,
                panes.findIndex((p) => p.id === focusedId),
              ),
            };
          }),

        newTabRequested: false,
        requestNewTab: () => set(() => ({ newTabRequested: true })),
        openInBackground: (key) =>
          set((state) => {
            if (state.panes.some((entry) => entry.tabs.includes(key))) return state;
            if (state.panes.length === 0) return { panes: [makePane([key], key)] };
            return {
              panes: state.panes.map((entry, index) =>
                index === state.focused
                  ? { ...entry, tabs: [...entry.tabs, key].slice(-MAX_TABS) }
                  : entry,
              ),
            };
          }),
        modeReturn: {},
        switchMode: (mode) => {
          const state = get();
          const target = activePaneIndex(state);
          const pane = state.panes[target];
          if (!pane) return mode === "chats" ? CHATS_TAB_KEY : null;
          const onChats = pane.active === CHATS_TAB_KEY;
          if (mode === "chats") {
            if (!onChats) {
              const tabs = pane.tabs.filter((tab) => tab !== CHATS_TAB_KEY);
              const at = pane.active === null ? -1 : tabs.indexOf(pane.active);
              if (at < 0) tabs.push(CHATS_TAB_KEY);
              else tabs[at] = CHATS_TAB_KEY;
              const modeReturn = { ...state.modeReturn };
              if (pane.active !== null) modeReturn[pane.id] = pane.active;
              else delete modeReturn[pane.id];
              set(() => ({
                panes: state.panes.map((entry, index) =>
                  index === target ? { ...entry, tabs, active: CHATS_TAB_KEY } : entry,
                ),
                focused: target,
                activePaneId: null,
                modeReturn,
              }));
            } else if (target !== state.focused) {
              set(() => ({ focused: target, activePaneId: null }));
            }
            return CHATS_TAB_KEY;
          }
          if (!onChats) {
            if (target !== state.focused) set(() => ({ focused: target, activePaneId: null }));
            return pane.active;
          }
          // Back to the tab Chats replaced, unless another pane shows it by now.
          const back = state.modeReturn[pane.id];
          const usable =
            back !== undefined &&
            !state.panes.some((entry, index) => index !== target && entry.tabs.includes(back));
          const tabs = pane.tabs.flatMap((tab) =>
            tab === CHATS_TAB_KEY ? (usable && !pane.tabs.includes(back) ? [back] : []) : [tab],
          );
          const at = pane.tabs.indexOf(CHATS_TAB_KEY);
          const active = usable ? back : (tabs[Math.min(at, tabs.length - 1)] ?? null);
          const { [pane.id]: _dropped, ...modeReturn } = state.modeReturn;
          set(() => ({
            panes: state.panes.map((entry, index) =>
              index === target ? { ...entry, tabs, active } : entry,
            ),
            focused: target,
            activePaneId: null,
            modeReturn,
          }));
          return active;
        },
        show: (key) =>
          set((state) => {
            // The pane last clicked takes what the router shows, and with it the focus. A draft in
            // the focused pane keeps it: its thread, once sent, replaces the draft there.
            const target = state.panes[state.focused]?.active?.startsWith(DRAFT_TAB_PREFIX)
              ? state.focused
              : activePaneIndex(state);
            // The active tab of another pane: that pane takes the focus.
            const elsewhere = state.panes.findIndex(
              (entry, index) => index !== target && entry.active === key,
            );
            if (elsewhere >= 0 && !state.newTabRequested) {
              return { focused: elsewhere, activePaneId: null };
            }
            const current = state.panes[target] ?? makePane([]);
            let tabs = [...current.tabs];
            if (!tabs.includes(key)) {
              const at = current.active === null ? -1 : tabs.indexOf(current.active);
              if (at < 0 || state.newTabRequested) tabs = [...tabs, key].slice(-MAX_TABS);
              else tabs[at] = key;
            }
            if (current.active === key && tabs.length === current.tabs.length) {
              if (target !== state.focused) {
                return { focused: target, activePaneId: null, newTabRequested: false };
              }
              return state.newTabRequested ? { newTabRequested: false } : state;
            }
            const panes =
              state.panes.length === 0
                ? [makePane(tabs, key)]
                : state.panes.map((entry, index) =>
                    index === target ? { ...entry, tabs, active: key } : entry,
                  );
            return {
              panes,
              focused: state.panes.length === 0 ? 0 : target,
              activePaneId: null,
              newTabRequested: false,
            };
          }),
        renameTab: (from, to) =>
          set((state) => {
            if (!state.panes.some((entry) => entry.tabs.includes(from))) return state;
            return {
              panes: state.panes.map((entry) =>
                entry.tabs.includes(from)
                  ? {
                      ...entry,
                      tabs: entry.tabs
                        .filter((tab) => tab !== to)
                        .map((tab) => (tab === from ? to : tab)),
                      active: entry.active === from ? to : entry.active,
                    }
                  : entry,
              ),
            };
          }),
        focusPane: (index, activeKey) =>
          set((state) => {
            if (!state.panes[index]) return state;
            const panes =
              activeKey === undefined
                ? state.panes
                : state.panes.map((entry, at) =>
                    at === index ? { ...entry, active: activeKey } : entry,
                  );
            return { panes, focused: index, activePaneId: null };
          }),
        splitWith: (key, zone, paneIndex) =>
          set((state) => {
            const target = paneIndex ?? state.focused;
            const focusedId = state.panes[state.focused]?.id;
            const targetId = state.panes[target]?.id;
            // A thread shows in one pane only.
            const cleaned = state.panes.map((entry) => withoutKey(entry, key));
            if (zone === "center") {
              const panes = cleaned.map((entry) =>
                entry.id === targetId
                  ? { ...entry, tabs: [...entry.tabs, key], active: key }
                  : entry,
              );
              return normalize(panes, focusedId);
            }
            const live = cleaned.filter((entry) => entry.tabs.length > 0 || entry.id === targetId);
            if (live.length >= MAX_PANES) return state;
            const at = Math.max(
              0,
              live.findIndex((entry) => entry.id === targetId),
            );
            const panes = [...live];
            const added = makePane([key]);
            panes.splice(zone === "left" || zone === "top" ? at : at + 1, 0, added);
            const next = normalize(panes, focusedId);
            // Only the target pane splits, so mixed layouts (one left, two stacked right) form.
            const tree = insertBeside(state.tree, targetId ?? null, added.id, zone);
            return { ...next, tree: syncTree(tree, next.panes) };
          }),
        closePane: (index) =>
          set((state) => {
            if (state.panes.length <= 1) return state;
            const closedId = state.panes[index]?.id;
            const panes = state.panes.filter((_, at) => at !== index);
            const focusedId =
              state.panes[state.focused]?.id === closedId
                ? panes[Math.min(index, panes.length - 1)]?.id
                : state.panes[state.focused]?.id;
            return normalize(panes, focusedId);
          }),
        maximizePane: (index) =>
          set((state) => {
            const kept = state.panes[index];
            return kept
              ? { panes: [kept], focused: 0, activePaneId: null, tree: leaf(kept.id) }
              : state;
          }),
        closeTab: (paneIndex, key) =>
          set((state) => {
            const entry = state.panes[paneIndex];
            if (!entry) return state;
            const focusedId = state.panes[state.focused]?.id;
            const panes = state.panes.map((current, index) =>
              index === paneIndex ? withoutKey(current, key) : current,
            );
            const emptied = panes[paneIndex]?.tabs.length === 0 && panes.length > 1;
            return normalize(
              panes,
              emptied && focusedId === entry.id
                ? panes[paneIndex === 0 ? 1 : paneIndex - 1]?.id
                : focusedId,
            );
          }),
        closeOtherTabs: (paneIndex, key) =>
          set((state) => ({
            panes: state.panes.map((entry, index) =>
              index === paneIndex ? { ...entry, tabs: [key], active: key } : entry,
            ),
          })),
        moveTab: (key, fromPane, toPane, target, after) =>
          set((state) => {
            const from = state.panes[fromPane];
            const to = state.panes[toPane];
            if (!from || !to) return state;
            const focusedId = state.panes[state.focused]?.id;
            const panes = state.panes.map((entry, index) => {
              if (index === toPane) {
                const tabs = entry.tabs.filter((tab) => tab !== key);
                const at = target === null ? -1 : tabs.indexOf(target);
                if (at < 0) tabs.push(key);
                else tabs.splice(after ? at + 1 : at, 0, key);
                return { ...entry, tabs, active: fromPane === toPane ? entry.active : key };
              }
              return index === fromPane ? withoutKey(entry, key) : entry;
            });
            const emptied = panes[fromPane]?.tabs.length === 0;
            return normalize(panes, emptied && focusedId === from.id ? to.id : focusedId);
          }),
        setDivider: (path, index, fraction) =>
          set((state) => {
            const resize = (node: LayoutNode, depth: number): LayoutNode => {
              if (node.kind === "pane") return node;
              if (depth < path.length) {
                const at = path[depth]!;
                return {
                  ...node,
                  children: node.children.map((child, i) =>
                    i === at ? resize(child, depth + 1) : child,
                  ),
                };
              }
              const sizes = [...node.sizes];
              const left = index - 1;
              if (left < 0 || index >= sizes.length) return node;
              const before = sizes.slice(0, left).reduce((sum, size) => sum + size, 0);
              const pair = (sizes[left] ?? 0) + (sizes[index] ?? 0);
              const first = Math.min(pair - MIN_SIZE, Math.max(MIN_SIZE, fraction - before));
              sizes[left] = first;
              sizes[index] = pair - first;
              return { ...node, sizes };
            };
            return { tree: resize(state.tree, 0) };
          }),
        resetSizes: () => set((state) => ({ tree: evenTree(state.tree) })),

        tabDrag: null,
        setTabDrag: (drag) => rawSet({ tabDrag: drag }),
        restackPane: (fromPane, toPane, zone) =>
          set((state) => {
            const from = state.panes[fromPane];
            const to = state.panes[toPane];
            if (!from || !to || from.id === to.id) return state;
            const others = state.panes.filter((entry) => entry.id !== from.id);
            const pruned = syncTree(state.tree, others);
            const tree = insertBeside(pruned, to.id, from.id, zone);
            // Pane order follows the layout, so indexes keep matching what is on screen.
            const order = treePaneIds(tree);
            const panes = [...state.panes].sort(
              (a, b) => order.indexOf(a.id) - order.indexOf(b.id),
            );
            const focusedId = state.panes[state.focused]?.id;
            return {
              panes,
              tree,
              focused: Math.max(
                0,
                panes.findIndex((entry) => entry.id === focusedId),
              ),
              activePaneId: state.activePaneId,
            };
          }),
        splitDropHint: null,
        setSplitDropHint: (hint) =>
          rawSet((state) =>
            state.splitDropHint?.pane === hint?.pane &&
            state.splitDropHint?.zone === hint?.zone &&
            state.splitDropHint?.restack?.fromPane === hint?.restack?.fromPane
              ? state
              : { splitDropHint: hint },
          ),
        mainThreadKey: null,
        setMainThreadKey: (key) =>
          rawSet((state) => (state.mainThreadKey === key ? state : { mainThreadKey: key })),
        pendingPanel: null,
        setPendingPanel: (pending) => rawSet({ pendingPanel: pending }),
      };
    },
    {
      name: "t5:workspace-panes:v2",
      version: 1,
      // Version 0 kept a flat list with sizes and a direction; its panes start in a row.
      migrate: (persisted) => persisted as ThreadTabsState,
      merge: (persisted, current) => {
        const next = { ...current, ...(persisted as Partial<ThreadTabsState>) };
        return { ...next, tree: syncTree(next.tree ?? leaf(""), next.panes) };
      },
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        enabled: state.enabled,
        panes: state.panes,
        focused: state.focused,
        tree: state.tree,
      }),
    },
  ),
);

/** The pane with the focus ring: the one last clicked, else the focused one. */
export function activePaneIndex(
  state: Pick<ThreadTabsState, "panes" | "focused" | "activePaneId">,
): number {
  if (state.activePaneId === null) return state.focused;
  const at = state.panes.findIndex((entry) => entry.id === state.activePaneId);
  return at >= 0 ? at : state.focused;
}

/** "Open in split view": a new pane right of the focused one. */
export function openInSplit(key: string): void {
  useThreadTabsStore.getState().splitWith(key, "right");
}

/**
 * The pane under a point and where in it a drop lands: near an edge opens a new pane on that
 * side, the middle adds a tab to that pane. Panes carry `data-workspace-pane`.
 */
export function dropHintAt(point: { readonly x: number; readonly y: number }): DropHint | null {
  for (const element of document.elementsFromPoint(point.x, point.y)) {
    const host = (element as HTMLElement).closest?.("[data-workspace-pane]");
    if (!(host instanceof HTMLElement)) continue;
    const pane = Number(host.dataset.workspacePane);
    const box = host.getBoundingClientRect();
    const x = (point.x - box.left) / Math.max(1, box.width);
    const y = (point.y - box.top) / Math.max(1, box.height);
    const drag = useThreadTabsStore.getState().tabDrag;
    const source = drag ? useThreadTabsStore.getState().panes[drag.pane] : undefined;
    // The dragged tab is the only one of another pane: that pane itself moves. Its upper or lower
    // half stacks the two, with a thin middle band left for adding it as a tab.
    const movesPane = source !== undefined && source.tabs.length === 1 && drag!.pane !== pane;
    const band = movesPane ? 0.05 : 0.1;
    // The left and right quarters split side by side; above or below the middle band stacks
    // on that half; the middle band adds a tab to the pane.
    const zone: SplitZone =
      x < 0.25
        ? "left"
        : x > 0.75
          ? "right"
          : y < 0.5 - band
            ? "top"
            : y > 0.5 + band
              ? "bottom"
              : "center";
    return movesPane && zone !== "center"
      ? { pane, zone, restack: { fromPane: drag!.pane } }
      : { pane, zone };
  }
  return null;
}
