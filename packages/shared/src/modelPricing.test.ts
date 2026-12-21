import { describe, expect, it } from "vite-plus/test";

import { modelIsFree } from "./modelPricing.ts";

describe("modelIsFree", () => {
  it("trusts explicit free markers in ids and names", () => {
    expect(modelIsFree("deepseek/deepseek-v4:free", {})).toBe(true);
    expect(modelIsFree("z-ai/glm-5.3-flash-free", {})).toBe(true);
    expect(modelIsFree("free/claude-opus-4.6", {})).toBe(true);
    expect(modelIsFree("x", { name: "Model (free)" })).toBe(true);
  });

  it("does not read free into other ids", () => {
    expect(modelIsFree("freedom-7b", {})).toBeUndefined();
    expect(modelIsFree("acme/free.model.v2", {})).toBeUndefined();
    expect(modelIsFree("vendor/free-tier-preview", {})).toBeUndefined();
  });

  it("treats zero prices as free and unknown prices as unknown", () => {
    expect(modelIsFree("a", { pricing: { prompt: "0", completion: "0" } })).toBe(true);
    expect(modelIsFree("a", { pricing: { prompt: "0", completion: "0.000002" } })).toBe(false);
    expect(modelIsFree("a", { pricing: { prompt: null, completion: null } })).toBeUndefined();
    expect(modelIsFree("a", { price: null })).toBeUndefined();
    expect(modelIsFree("a", {})).toBeUndefined();
  });
});
