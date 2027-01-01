import { describe, expect, it } from "vite-plus/test";

import {
  machineLoadItems,
  machineLoadOrder,
  machineReports,
  moveMachineLoadItem,
  setMachineLoadItem,
} from "./machineLoadItems";

const settings = (
  machineLoadItems: Record<string, boolean> = {},
  machineLoadOrder: ReadonlyArray<string> = [],
) => ({ machineLoadItems, machineLoadOrder });

describe("machine load items", () => {
  it("shows CPU, memory and disk until something is added", () => {
    const visible = (value: ReturnType<typeof settings>) =>
      machineLoadItems(value).flatMap((item) => (item.visible ? [item.id] : []));
    expect(visible(settings())).toEqual(["cpu", "memory", "disk", "diskIo"]);
    expect(visible(settings({ gpu: true, memory: false, retired: true }))).toEqual([
      "cpu",
      "gpu",
      "disk",
      "diskIo",
    ]);
  });

  it("stores only what differs from the default", () => {
    expect(setMachineLoadItem(settings(), "gpu", true)).toEqual({ gpu: true });
    expect(setMachineLoadItem(settings({ gpu: true }), "gpu", false)).toEqual({});
  });

  it("moves an item to the place it is dropped on", () => {
    const moved = moveMachineLoadItem(settings(), "disk", "cpu");
    expect(moved.slice(0, 3)).toEqual(["disk", "cpu", "cpuTemperature"]);
    expect(moveMachineLoadItem(settings({}, moved), "disk", "gpuMemory")).toEqual([]);
    expect(machineLoadOrder(settings({}, ["disk", "gone"]))).toHaveLength(8);
  });

  it("knows what a machine cannot report", () => {
    const snapshot = {
      sampledAt: 0,
      cpuUtilization: 0,
      cpuCount: 16,
      availableMemoryBytes: 1,
      totalMemoryBytes: 2,
      gpus: [{ name: "GPU", utilization: 0, memoryUsedBytes: 0, memoryTotalBytes: 1 }],
    };
    expect(machineReports(snapshot, "gpu")).toBe(true);
    expect(machineReports(snapshot, "gpuTemperature")).toBe(false);
    expect(machineReports(snapshot, "cpuTemperature")).toBe(false);
  });
});
