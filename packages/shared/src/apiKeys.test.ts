import { describe, expect, it } from "vite-plus/test";

import { apiKeyLabel, isApiKeyFailoverStatus, joinApiKeys, parseApiKeys } from "./apiKeys.ts";

describe("apiKeys", () => {
  it("reads a single saved key as a list of one and drops blanks and repeats", () => {
    expect(parseApiKeys("sk-one")).toEqual(["sk-one"]);
    expect(parseApiKeys(" sk-one \r\n\nsk-two\nsk-one")).toEqual(["sk-one", "sk-two"]);
    expect(joinApiKeys(["a", " ", "b"])).toBe("a\nb");
  });

  it("labels keys without revealing them", () => {
    expect(apiKeyLabel("sk-abcdefghijkl1234", 1)).toBe("Key 2 · sk-…1234");
    expect(apiKeyLabel("short", 0)).toBe("Key 1");
  });

  it("fails over on auth, quota, rate limit and server errors only", () => {
    expect([401, 402, 403, 429, 500, 503].every(isApiKeyFailoverStatus)).toBe(true);
    expect([400, 404, 413, 422].some(isApiKeyFailoverStatus)).toBe(false);
  });
});
