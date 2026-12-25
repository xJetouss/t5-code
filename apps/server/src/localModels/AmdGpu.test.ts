// oxlint-disable effecttsgo/node-builtin-import -- Builds a throwaway sysfs tree.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";

import { amdNameFromLspci, readAmdGpus } from "./AmdGpu.ts";

describe("readAmdGpus", () => {
  it("reads memory, load and temperature from sysfs and skips other cards", () => {
    const drm = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-drm-"));
    try {
      const device = NodePath.join(drm, "card1", "device");
      NodeFS.mkdirSync(NodePath.join(device, "hwmon", "hwmon4"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(drm, "card0", "device"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(drm, "card1-HDMI-A-1"));
      const files = {
        product_name: "Radeon Test",
        mem_info_vram_total: "1000",
        mem_info_vram_used: "250",
        gpu_busy_percent: "40",
        "hwmon/hwmon4/temp1_input": "51600",
      };
      for (const [name, text] of Object.entries(files)) {
        NodeFS.writeFileSync(NodePath.join(device, name), `${text}\n`);
      }
      expect(readAmdGpus(drm)).toEqual([
        {
          name: "Radeon Test",
          utilization: 0.4,
          memoryUsedBytes: 250,
          memoryTotalBytes: 1000,
          temperatureC: 52,
        },
      ]);
    } finally {
      NodeFS.rmSync(drm, { recursive: true, force: true });
    }
  });

  it("is empty without the driver", () => {
    expect(readAmdGpus("/nonexistent/drm")).toEqual([]);
  });

  it("names cards from lspci", () => {
    expect(
      amdNameFromLspci('03:00.0 "VGA" "AMD" "Navi 31 [Radeon RX 7900 XTX]" -rc8 "Sapphire" "X"'),
    ).toBe("AMD Radeon RX 7900 XTX");
    expect(amdNameFromLspci('04:00.0 "VGA" "AMD" "Barcelo" -rc4 "Acer" "X"')).toBe(
      "AMD Radeon (Barcelo)",
    );
  });
});
