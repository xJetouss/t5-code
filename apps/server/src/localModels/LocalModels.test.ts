import { describe, expect, it } from "vite-plus/test";

import { planTiers } from "./LocalModels.ts";

const hardware = {
  gpuName: "GPU",
  vramGb: 12,
  ramGb: 32,
  freeRamGb: 16,
  freeDiskGb: 500,
  cpuName: "CPU",
  cpuCores: 16,
};

describe("planTiers", () => {
  it("keeps a small model in VRAM", () => {
    const plan = planTiers(5, hardware, "qwen3:8b");
    expect(plan).toMatchObject({ vramGb: 5, ramGb: 0, ssdGb: 0, slowest: "vram" });
    expect(plan.tokensPerSecond).toBeGreaterThan(50);
  });

  it("spills a large model over RAM and SSD and slows down", () => {
    const plan = planTiers(65, hardware, "llama:70b");
    expect(plan.vramGb).toBe(10.5);
    expect(plan.ramGb).toBeCloseTo(19.2);
    expect(plan.ssdGb).toBeGreaterThan(30);
    expect(plan.slowest).toBe("ssd");
    expect(plan.tokensPerSecond).toBeLessThan(1);
  });

  it("counts only the active experts of a mixture-of-experts model", () => {
    const dense = planTiers(19, hardware, "qwen3:32b");
    const moe = planTiers(19, hardware, "qwen3:30b-a3b");
    expect(moe.tokensPerSecond).toBeGreaterThan(dense.tokensPerSecond * 5);
  });
});
