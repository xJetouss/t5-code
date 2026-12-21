import { describe, expect, it } from "vite-plus/test";

import { cloudflareAccountIdLooksWrong } from "./customApiHarness.logic";

describe("cloudflareAccountIdLooksWrong", () => {
  it("flags an API token or anything but a 32-hex ID in the account segment", () => {
    expect(
      cloudflareAccountIdLooksWrong(
        "https://api.cloudflare.com/client/v4/accounts/cfut_5rHaMXwQiwb2fyKJQVfxdeYD/ai/run",
      ),
    ).toBe(true);
    expect(
      cloudflareAccountIdLooksWrong("https://api.cloudflare.com/client/v4/accounts/abc/ai/v1"),
    ).toBe(true);
  });

  it("accepts a real account ID and other providers", () => {
    expect(
      cloudflareAccountIdLooksWrong(
        "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789ABCDEF/ai/v1",
      ),
    ).toBe(false);
    expect(cloudflareAccountIdLooksWrong("https://api.groq.com/openai/v1")).toBe(false);
  });
});
