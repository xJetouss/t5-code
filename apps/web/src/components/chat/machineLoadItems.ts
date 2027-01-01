// T5 Code: the rows of the machine load section, which Settings shows, hides and reorders.
import type { ClientSettings } from "@t3tools/contracts/settings";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { arrayMove } from "@dnd-kit/sortable";
import { msg } from "gt-react";

// Ids are stored in client settings, so never rename one.
export const MACHINE_LOAD_ITEMS = [
  {
    id: "cpu",
    label: msg({ context: "machine load row label" })`CPU`,
    defaultVisible: true,
  },
  { id: "cpuTemperature", label: msg("CPU temperature"), defaultVisible: false },
  {
    id: "memory",
    label: msg({ context: "machine load row label" })`Memory`,
    defaultVisible: true,
  },
  { id: "gpu", label: msg("Graphics card load"), defaultVisible: false },
  { id: "gpuTemperature", label: msg("Graphics card temperature"), defaultVisible: false },
  { id: "gpuMemory", label: msg("Graphics card memory"), defaultVisible: false },
  { id: "disk", label: msg({ context: "machine load row label" })`Disk`, defaultVisible: true },
  { id: "diskIo", label: msg("Disk wait time, when it is high"), defaultVisible: true },
] as const;

type MachineLoadItem = (typeof MACHINE_LOAD_ITEMS)[number];
export type MachineLoadItemId = MachineLoadItem["id"];
type MachineLoadSettings = Pick<ClientSettings, "machineLoadItems" | "machineLoadOrder">;

const DEFAULT_ORDER = MACHINE_LOAD_ITEMS.map((item) => item.id);

/** Saved order first; an item it never mentions, such as one added later, keeps its neighbor. */
export function machineLoadOrder(
  settings: Pick<ClientSettings, "machineLoadOrder">,
): ReadonlyArray<MachineLoadItemId> {
  const order = [
    ...new Set(
      settings.machineLoadOrder.filter((id): id is MachineLoadItemId =>
        DEFAULT_ORDER.includes(id as MachineLoadItemId),
      ),
    ),
  ];
  DEFAULT_ORDER.forEach((id, index) => {
    if (order.includes(id)) return;
    const previous = DEFAULT_ORDER[index - 1];
    order.splice(previous === undefined ? 0 : order.indexOf(previous) + 1, 0, id);
  });
  return order;
}

export function machineLoadItemVisible(settings: MachineLoadSettings, item: MachineLoadItem) {
  return settings.machineLoadItems[item.id] ?? item.defaultVisible;
}

/** The items in their order, each with whether it is on. */
export function machineLoadItems(settings: MachineLoadSettings) {
  return machineLoadOrder(settings).map((id) => {
    const item = MACHINE_LOAD_ITEMS.find((entry) => entry.id === id)!;
    return { ...item, visible: machineLoadItemVisible(settings, item) };
  });
}

/** Stores only choices that differ from the default, so a later default change reaches everyone else. */
export function setMachineLoadItem(
  settings: MachineLoadSettings,
  id: MachineLoadItemId,
  visible: boolean,
): ClientSettings["machineLoadItems"] {
  const { [id]: _previous, ...rest } = settings.machineLoadItems;
  const item = MACHINE_LOAD_ITEMS.find((entry) => entry.id === id)!;
  return visible === item.defaultVisible ? rest : { ...rest, [id]: visible };
}

/** Puts an item in the place of another one, as a drop on it does. */
export function moveMachineLoadItem(
  settings: Pick<ClientSettings, "machineLoadOrder">,
  id: MachineLoadItemId,
  target: MachineLoadItemId,
): ClientSettings["machineLoadOrder"] {
  const order = machineLoadOrder(settings);
  const next = arrayMove([...order], order.indexOf(id), order.indexOf(target));
  return next.join() === DEFAULT_ORDER.join() ? [] : next;
}

export const RESET_MACHINE_LOAD_ITEMS = {
  machineLoadItems: {},
  machineLoadOrder: [],
} satisfies Partial<ClientSettings>;

/** Whether a machine reports the value at all: not every one has a sensor or a readable GPU. */
export function machineReports(snapshot: HostResourcesSnapshot, id: MachineLoadItemId): boolean {
  switch (id) {
    case "cpuTemperature":
      return snapshot.cpuTemperatureC !== undefined;
    case "gpu":
    case "gpuMemory":
      return (snapshot.gpus?.length ?? 0) > 0;
    case "gpuTemperature":
      return snapshot.gpus?.some((gpu) => gpu.temperatureC !== undefined) ?? false;
    default:
      return true;
  }
}
