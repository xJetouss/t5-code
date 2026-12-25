import { describe, expect, it } from "@effect/vitest";

import { planLaunch } from "./T5Engine.ts";

const GB = 1024 ** 3;
const HELP = "--device --no-host --no-repack --load-mode --mlock --ubatch-size";
const hardware = {
  gpuName: "GPU",
  vramGb: 12,
  ramGb: 32,
  freeRamGb: 22,
  freeDiskGb: 500,
  cpuName: "CPU",
  cpuCores: 16,
};
const model = (sizeGb: number) => ({
  id: "test-model",
  path: "/nonexistent/test-model.gguf",
  sizeBytes: sizeGb * GB,
  source: "T5",
});

describe("planLaunch", () => {
  it("runs on the CPU with mapped weights on integrated graphics", () => {
    const { args, gpuLayers } = planLaunch(model(26), { ...hardware, vramGb: 0.5 }, HELP);
    expect(gpuLayers).toBe(0);
    expect(args.join(" ")).toContain("--device none");
    expect(args.join(" ")).toContain("--no-host --no-repack --load-mode mmap");
    expect(args).not.toContain("--mlock");
  });

  it("maps the weights when the part outside VRAM barely fits in RAM", () => {
    const { args, gpuLayers } = planLaunch(model(40), hardware, HELP);
    expect(gpuLayers).toBeGreaterThan(0);
    expect(args).toContain("--no-host");
    expect(args).not.toContain("--device");
  });

  it("leaves the fast defaults alone when the model fits", () => {
    const { args, gpuLayers } = planLaunch(model(5), hardware, HELP);
    expect(gpuLayers).toBe(999);
    expect(args).not.toContain("--no-host");
    expect(args).not.toContain("--load-mode");
  });
});
