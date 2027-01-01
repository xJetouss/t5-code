import { describe, expect, it } from "@effect/vitest";

import { modelParts, needsOpenset, pickCompanions } from "./EngineFiles.ts";
import { companionFiles } from "./HuggingFace.ts";
import { toApiMessage } from "./LocalModels.ts";
import { buildPercent } from "./Runtimes.ts";
import { hasImage } from "./T5Engine.ts";

describe("modelParts", () => {
  it("lists every part of a split model", () => {
    expect(modelParts("/m/A-00001-of-00002.gguf")).toEqual([
      "/m/A-00001-of-00002.gguf",
      "/m/A-00002-of-00002.gguf",
    ]);
    expect(modelParts("/m/A.gguf")).toEqual(["/m/A.gguf"]);
  });
});

describe("pickCompanions", () => {
  it("pairs the image part and the drafter with the only model in the folder", () => {
    const names = [
      "Muse-Glimmer-1.5-30B-IQ2_XXS.gguf",
      "mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf",
      "mmproj-Muse-Glimmer-1.5-30B-BF16.gguf",
      "dflash-Muse-Glimmer-1.5-30B-Q8_0.gguf",
      "dflash-Muse-Glimmer-1.5-30B-Q4_K.gguf",
      "aicore.json",
    ];
    expect(pickCompanions(names[0]!, names)).toEqual({
      mmproj: "mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf",
      draft: "dflash-Muse-Glimmer-1.5-30B-Q4_K.gguf",
    });
  });

  it("counts parts and quantizations of one model as one", () => {
    const names = ["A-7B-Q4_K_M.gguf", "A-7B-Q8_0-00001-of-00002.gguf", "mmproj-F16.gguf"];
    expect(pickCompanions(names[0]!, names).mmproj).toBe("mmproj-F16.gguf");
  });

  it("needs the model's name when a folder holds several models", () => {
    const names = ["A-7B-Q4_0.gguf", "B-7B-Q4_0.gguf", "mmproj-F16.gguf", "mmproj-B-7B-f16.gguf"];
    expect(pickCompanions("A-7B-Q4_0.gguf", names).mmproj).toBeNull();
    expect(pickCompanions("B-7B-Q4_0.gguf", names).mmproj).toBe("mmproj-B-7B-f16.gguf");
  });
});

describe("companionFiles", () => {
  const paths = ["Q4/A-7B-Q4_0.gguf", "mmproj-A-7B-F16.gguf", "draft/dflash-A-7B-Q4_K.gguf"];

  it("downloads the image part, and the drafter only for processors", () => {
    expect(companionFiles(paths[0]!, paths, false)).toEqual([paths[1]]);
    expect(companionFiles(paths[0]!, paths, true)).toEqual([paths[1], paths[2]]);
  });
});

describe("images in chats", () => {
  it("recognizes them in the OpenAI and Anthropic formats", () => {
    const wrap = (part: object) => ({ messages: [{ role: "user", content: [part] }] });
    expect(hasImage(wrap({ type: "image_url", image_url: { url: "data:" } }))).toBe(true);
    expect(hasImage(wrap({ type: "tool_result", content: [{ type: "image" }] }))).toBe(true);
    expect(hasImage({ input: [{ role: "user", content: [{ type: "input_image" }] }] })).toBe(true);
    expect(hasImage(wrap({ type: "text", text: '"type":"image_url"' }))).toBe(false);
    expect(hasImage({ messages: [{ role: "user", content: "hello" }] })).toBe(false);
  });

  it("sends plain text unchanged and images as content parts", () => {
    expect(toApiMessage({ role: "user", content: "hi" })).toEqual({ role: "user", content: "hi" });
    expect(toApiMessage({ role: "user", content: "hi", images: ["data:x"] })).toEqual({
      role: "user",
      content: [
        { type: "image_url", image_url: { url: "data:x" } },
        { type: "text", text: "hi" },
      ],
    });
  });
});

describe("engines for processors", () => {
  it("knows Bonsai's storage type and reads a build's progress", () => {
    expect(needsOpenset("Bonsai-8B-PTQ1_0.gguf")).toBe(true);
    expect(needsOpenset("Qwen3-8B-Q4_0.gguf")).toBe(false);
    expect(buildPercent("[ 45%] Building CXX object")).toBe(45);
    expect(buildPercent("-- Configuring done")).toBeNull();
  });
});
