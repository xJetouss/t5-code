// oxlint-disable effecttsgo/node-builtin-import -- Reads the kernel's sensor files outside Effect, like AmdGpu.ts.
// T5 Code: what os.cpus() leaves out: the physical cores, a short name and the temperature.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface CpuInfo {
  readonly coreCount?: number;
  readonly model?: string;
  readonly temperatureC?: number;
}

/** Drivers whose first sensor is the processor itself, not a disk, a board or a graphics card. */
const CPU_SENSORS: ReadonlySet<string> = new Set([
  "k10temp",
  "zenpower",
  "coretemp",
  "cpu_thermal",
  "cpu-thermal",
]);
const WINDOWS_REFRESH_MS = 30_000;

/** Physical cores in `/proc/cpuinfo`; null where it does not name them, as on many ARM boards. */
export function coresFromCpuinfo(text: string): number | null {
  const cores = new Set<string>();
  for (const block of text.split("\n\n")) {
    const core = /^core id\s*:\s*(\d+)$/m.exec(block)?.[1];
    if (core === undefined) continue;
    cores.add(`${/^physical id\s*:\s*(\d+)$/m.exec(block)?.[1] ?? 0}:${core}`);
  }
  return cores.size > 0 ? cores.size : null;
}

/** `AMD Ryzen 7 7730U with Radeon Graphics` → `AMD Ryzen 7 7730U`. */
export function shortCpuName(model: string): string {
  return model
    .replace(/\((?:R|TM|C)\)/gi, "")
    .replace(/\s+(?:with\s.*|@\s.*|(?:\d+|\w+)-Core Processor.*|CPU|Processor)\s*$/i, "")
    .replace(/\s+CPU(?=\s|$)/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The two lines the PowerShell command below prints: cores, then tenths of a kelvin. */
export function parseWindowsCpu(output: string): CpuInfo {
  const [cores, tenthsKelvin] = output.split(/\r?\n/).map((line) => Number(line.trim()));
  const celsius = Math.round((tenthsKelvin ?? 0) / 10 - 273.15);
  return {
    ...(cores && cores > 0 ? { coreCount: cores } : {}),
    // Boards without a real sensor report a fixed value near freezing or none.
    ...(celsius > 10 && celsius < 130 ? { temperatureC: celsius } : {}),
  };
}

function readText(path: string): string {
  try {
    return NodeFS.readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

export function readLinuxCpuTemperature(root = "/sys/class/hwmon"): number | undefined {
  let sensors: string[];
  try {
    sensors = NodeFS.readdirSync(root);
  } catch {
    return undefined;
  }
  for (const sensor of sensors) {
    const path = NodePath.join(root, sensor);
    if (!CPU_SENSORS.has(readText(NodePath.join(path, "name")))) continue;
    const milliC = readText(NodePath.join(path, "temp1_input"));
    if (/^\d+$/.test(milliC)) return Math.round(Number(milliC) / 1000);
  }
  return undefined;
}

/** Asks for the CPU without making a sample wait: a slow PowerShell start shows from the next one on. */
export function makeCpuInfoReader(
  platform: NodeJS.Platform,
  windowsPowerShell: string,
): () => CpuInfo {
  const model = shortCpuName(NodeOS.cpus()[0]?.model ?? "");
  let fixed: CpuInfo = model ? { model } : {};
  if (platform === "linux") {
    const coreCount = coresFromCpuinfo(readText("/proc/cpuinfo"));
    if (coreCount !== null) fixed = { ...fixed, coreCount };
    return () => {
      const temperatureC = readLinuxCpuTemperature();
      return temperatureC === undefined ? fixed : { ...fixed, temperatureC };
    };
  }
  if (platform === "darwin") {
    NodeChildProcess.execFile(
      "/usr/sbin/sysctl",
      ["-n", "hw.physicalcpu"],
      { timeout: 2000 },
      (error, stdout) => {
        const coreCount = Number(stdout.trim());
        if (!error && coreCount > 0) fixed = { ...fixed, coreCount };
      },
    ).on("error", () => {});
    return () => fixed;
  }
  if (platform !== "win32") return () => fixed;
  let latest = fixed;
  let nextAt = 0;
  return () => {
    const now = process.uptime() * 1000;
    if (now >= nextAt) {
      nextAt = now + WINDOWS_REFRESH_MS;
      NodeChildProcess.execFile(
        windowsPowerShell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-CimInstance Win32_Processor | Measure-Object NumberOfCores -Sum).Sum; (Get-CimInstance Win32_PerfFormattedData_Counters_ThermalZoneInformation -ErrorAction SilentlyContinue | Measure-Object HighPrecisionTemperature -Maximum).Maximum",
        ],
        { timeout: 20_000, windowsHide: true },
        (error, stdout) => {
          if (error) return;
          latest = { ...fixed, ...parseWindowsCpu(stdout) };
          // A PC without a readable sensor keeps its answer; asking again would only cost time.
          if (latest.temperatureC === undefined && latest.coreCount !== undefined)
            nextAt = Infinity;
        },
      ).on("error", () => {});
    }
    return latest;
  };
}
