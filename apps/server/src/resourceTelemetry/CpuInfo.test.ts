// oxlint-disable effecttsgo/node-builtin-import -- Builds a fake sensor folder for the reader.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import {
  coresFromCpuinfo,
  parseWindowsCpu,
  readLinuxCpuTemperature,
  shortCpuName,
} from "./CpuInfo.ts";

it("counts physical cores, not threads", () => {
  const thread = (id: number, core: number, socket = 0) =>
    `processor\t: ${id}\nphysical id\t: ${socket}\ncore id\t\t: ${core}\n`;
  expect(coresFromCpuinfo([thread(0, 0), thread(1, 0), thread(2, 1)].join("\n"))).toBe(2);
  expect(coresFromCpuinfo([thread(0, 0), thread(1, 0, 1)].join("\n"))).toBe(2);
  expect(coresFromCpuinfo("processor\t: 0\nBogoMIPS\t: 108\n")).toBeNull();
});

it.each([
  ["AMD Ryzen 7 7730U with Radeon Graphics", "AMD Ryzen 7 7730U"],
  ["Intel(R) Core(TM) i7-9750H CPU @ 2.60GHz", "Intel Core i7-9750H"],
  ["AMD Ryzen 9 5950X 16-Core Processor", "AMD Ryzen 9 5950X"],
  ["Apple M3 Pro", "Apple M3 Pro"],
])("shortens %s", (model, short) => {
  expect(shortCpuName(model)).toBe(short);
});

it("reads the Windows answer, with or without a sensor", () => {
  expect(parseWindowsCpu("8\r\n3231\r\n")).toEqual({ coreCount: 8, temperatureC: 50 });
  expect(parseWindowsCpu("8\r\n\r\n")).toEqual({ coreCount: 8 });
  expect(parseWindowsCpu("")).toEqual({});
});

it("takes the processor's sensor and no other", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-hwmon-"));
  const sensor = (folder: string, name: string, value: string) => {
    NodeFS.mkdirSync(NodePath.join(root, folder));
    NodeFS.writeFileSync(NodePath.join(root, folder, "name"), `${name}\n`);
    NodeFS.writeFileSync(NodePath.join(root, folder, "temp1_input"), `${value}\n`);
  };
  sensor("hwmon0", "nvme", "38000");
  expect(readLinuxCpuTemperature(root)).toBeUndefined();
  sensor("hwmon1", "k10temp", "61500");
  expect(readLinuxCpuTemperature(root)).toBe(62);
  NodeFS.rmSync(root, { recursive: true });
});
