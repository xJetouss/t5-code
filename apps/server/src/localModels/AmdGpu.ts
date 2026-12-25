// oxlint-disable effecttsgo/node-builtin-import -- Reads the kernel's GPU files outside Effect, like the local model code it serves.
// T5 Code: AMD has no nvidia-smi; on Linux the amdgpu driver publishes the same numbers in sysfs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface AmdGpu {
  readonly name: string;
  readonly utilization: number | null;
  readonly memoryUsedBytes: number;
  readonly memoryTotalBytes: number;
  readonly temperatureC?: number;
}

const DRM = "/sys/class/drm";
const nameCache = new Map<string, string>();

function readText(path: string): string {
  try {
    return NodeFS.readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/** The device column of `lspci -mm`, e.g. `Navi 31 [Radeon RX 7900 XTX]`: the bracketed name. */
export function amdNameFromLspci(output: string): string | null {
  const device = [...output.matchAll(/"([^"]*)"/g)][2]?.[1]?.trim();
  if (!device) return null;
  const name = /\[([^\]]+)\]/.exec(device)?.[1] ?? device;
  return /radeon/i.test(name) ? `AMD ${name}` : `AMD Radeon (${name})`;
}

function gpuName(device: string): string {
  const cached = nameCache.get(device);
  if (cached) return cached;
  let name = readText(NodePath.join(device, "product_name"));
  if (!name) {
    try {
      const slot = NodePath.basename(NodeFS.realpathSync(device));
      const out = NodeChildProcess.execFileSync("lspci", ["-mm", "-s", slot], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      name = amdNameFromLspci(out) ?? "";
    } catch {}
  }
  name ||= "AMD Radeon Graphics";
  nameCache.set(device, name);
  return name;
}

/** AMD graphics cards, the one with the most memory first; empty without the amdgpu driver. */
export function readAmdGpus(drm = DRM): ReadonlyArray<AmdGpu> {
  let cards: string[];
  try {
    cards = NodeFS.readdirSync(drm).filter((name) => /^card\d+$/.test(name));
  } catch {
    return [];
  }
  const gpus = cards.flatMap((card): AmdGpu[] => {
    const device = NodePath.join(drm, card, "device");
    const total = Number(readText(NodePath.join(device, "mem_info_vram_total")));
    if (!(total > 0)) return [];
    const busy = readText(NodePath.join(device, "gpu_busy_percent"));
    let milliC = "";
    try {
      const hwmon = NodePath.join(device, "hwmon");
      const [sensor] = NodeFS.readdirSync(hwmon);
      if (sensor) milliC = readText(NodePath.join(hwmon, sensor, "temp1_input"));
    } catch {}
    return [
      {
        name: gpuName(device),
        utilization: /^\d+$/.test(busy) ? Math.min(1, Number(busy) / 100) : null,
        memoryUsedBytes: Number(readText(NodePath.join(device, "mem_info_vram_used"))) || 0,
        memoryTotalBytes: total,
        ...(/^\d+$/.test(milliC) ? { temperatureC: Math.round(Number(milliC) / 1000) } : {}),
      },
    ];
  });
  return gpus.toSorted((a, b) => b.memoryTotalBytes - a.memoryTotalBytes);
}
