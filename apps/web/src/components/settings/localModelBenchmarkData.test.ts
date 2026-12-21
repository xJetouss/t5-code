import { describe, expect, it } from "vite-plus/test";

import {
  BENCHMARK_MODELS,
  benchmarkFor,
  localFit,
  quantLevel,
  sourceTrust,
  t5Score,
} from "./localModelBenchmarkData";

const model = (id: string) => BENCHMARK_MODELS.find((entry) => entry.id === id)!;
const hardware = {
  gpuName: "GPU",
  vramGb: 16,
  ramGb: 64,
  freeRamGb: 20,
  freeDiskGb: 500,
  cpuName: "CPU",
  cpuCores: 8,
};

describe("t5Score", () => {
  it("ranks the best closed model above every open one", () => {
    const top = t5Score(model("claude-fable-5-2"));
    for (const entry of BENCHMARK_MODELS.filter((item) => item.openWeights)) {
      expect(t5Score(entry)).toBeLessThan(top);
    }
  });

  it("stays between 0 and 100", () => {
    for (const entry of BENCHMARK_MODELS) {
      expect(t5Score(entry)).toBeGreaterThanOrEqual(0);
      expect(t5Score(entry)).toBeLessThanOrEqual(100);
    }
  });
});

describe("benchmarkFor", () => {
  it("finds the model behind a GGUF build", () => {
    expect(
      benchmarkFor({ id: "x", name: "gpt-oss-20b GGUF", hfRepo: "unsloth/gpt-oss-20b-GGUF" })?.id,
    ).toBe("gpt-oss-20b");
    expect(benchmarkFor({ id: "gemma4:26b-a4b", name: "Gemma 4 26B A4B" })?.id).toBe(
      "gemma-4-26b-a4b",
    );
    expect(benchmarkFor({ id: "phi4:14b", name: "Phi 4" })).toBeNull();
  });
});

describe("filters", () => {
  it("reads quantization levels", () => {
    expect(quantLevel("Q4_K_M")).toBe("Q4");
    expect(quantLevel("IQ3_XS")).toBe("Q3");
    expect(quantLevel("BF16")).toBe("F16");
    expect(quantLevel("Q8_0")).toBe("Q8");
    expect(quantLevel(undefined)).toBeNull();
  });

  it("tells official, trusted and community publishers apart", () => {
    expect(sourceTrust({ hfRepo: "Qwen/Qwen3-8B-GGUF" })).toBe("official");
    expect(sourceTrust({ hfRepo: "bartowski/Qwen3-8B-GGUF" })).toBe("trusted");
    expect(sourceTrust({ hfRepo: "someone/Qwen3-8B-GGUF" })).toBe("community");
  });

  it("places a 4-bit build in VRAM, VRAM plus RAM, or nowhere", () => {
    expect(localFit(model("gpt-oss-20b"), hardware)).toBe("vram");
    expect(localFit(model("qwen3-next-80b"), hardware)).toBe("ram");
    expect(localFit(model("kimi-k3-1-pro"), hardware)).toBe("too-big");
    expect(localFit(model("gemini-4-neon"), hardware)).toBe("cloud");
  });
});
