import { describe, expect, it } from "vite-plus/test";

import { customModelKey, sameModelSlug, upstreamCustomModelId } from "./customModelSlug.ts";

describe("custom model slugs", () => {
  it("sends the upstream API its own model id", () => {
    expect(upstreamCustomModelId("t5custom/nvidia/nemotron-3-ultra-550b-a55b:free")).toBe(
      "nvidia/nemotron-3-ultra-550b-a55b:free",
    );
    expect(upstreamCustomModelId("t3custom/command-a-plus-05-2026")).toBe("command-a-plus-05-2026");
    expect(upstreamCustomModelId("openai/gpt-5")).toBe("openai/gpt-5");
  });

  it("treats both harness prefixes as one model", () => {
    expect(customModelKey("t5custom/a/b")).toBe("t3custom/a/b");
    expect(sameModelSlug("t3custom/x", "t5custom/x")).toBe(true);
    expect(sameModelSlug("t3custom/x", "t5custom/y")).toBe(false);
    expect(sameModelSlug("x", "t3custom/x")).toBe(false);
  });
});
