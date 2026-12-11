// @effect-diagnostics globalDate:off
import { describe, expect, it } from "vite-plus/test";

import { customProviderConfigContent, customProviderUsageLimits } from "./customProvider.ts";
import {
  classifyGoogleProbe,
  googleApiBase,
  googleModelFromPath,
  googleUsageWindows,
  isGoogleAiStudio,
  nextPacificMidnight,
  parseGoogleModels,
  parseGoogleQuotaError,
} from "./googleAiStudio.ts";

const QUOTA_429 = JSON.stringify({
  error: {
    code: 429,
    status: "RESOURCE_EXHAUSTED",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [
          {
            quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
            quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
            quotaDimensions: { location: "global", model: "gemini-2.5-flash" },
            quotaValue: "250",
          },
          {
            quotaMetric:
              "generativelanguage.googleapis.com/generate_content_free_tier_input_token_count",
            quotaId: "GenerateContentInputTokensPerModelPerMinute-FreeTier",
            quotaDimensions: { location: "global", model: "gemini-2.5-flash" },
            quotaValue: "250000",
          },
        ],
      },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "39s" },
    ],
  },
});

describe("Google AI Studio", () => {
  it("recognises the API and uses its native root, also for the OpenAI-compatible URL", () => {
    expect(isGoogleAiStudio("https://generativelanguage.googleapis.com/v1beta")).toBe(true);
    expect(isGoogleAiStudio("https://api.groq.com/openai/v1")).toBe(false);
    expect(googleApiBase("https://generativelanguage.googleapis.com/v1beta/openai/")).toBe(
      "https://generativelanguage.googleapis.com/v1beta",
    );
    expect(googleApiBase("https://generativelanguage.googleapis.com")).toBe(
      "https://generativelanguage.googleapis.com/v1beta",
    );
  });

  it("lists chat models with their limits and leaves out embeddings and media models", () => {
    const models = parseGoogleModels({
      models: [
        {
          name: "models/gemini-2.5-flash",
          displayName: "Gemini 2.5 Flash",
          inputTokenLimit: 1_048_576,
          outputTokenLimit: 65_536,
          supportedGenerationMethods: ["generateContent", "countTokens"],
          thinking: true,
        },
        {
          name: "models/gemini-embedding-001",
          supportedGenerationMethods: ["embedContent"],
        },
        {
          name: "models/imagen-4.0-generate-001",
          supportedGenerationMethods: ["predict"],
        },
      ],
    });
    expect(models[0]).toEqual({
      id: "gemini-2.5-flash",
      name: "Gemini 2.5 Flash",
      state: "ready",
      contextLength: 1_048_576,
      maxOutput: 65_536,
      reasoning: true,
    });
    expect(models.slice(1).map((model) => model.state)).toEqual(["notChat", "notChat"]);
  });

  it("learns limits and the retry time from a 429", () => {
    const seenAt = new Date("2026-12-05T10:00:00.000Z");
    const parsed = parseGoogleQuotaError(QUOTA_429, seenAt);
    expect(parsed?.retryAt).toBe("2026-12-05T10:00:39.000Z");
    expect(parsed?.quotas.map((quota) => [quota.kind, quota.value, quota.model])).toEqual([
      ["requestsPerDay", 250, "gemini-2.5-flash"],
      ["tokensPerMinute", 250_000, "gemini-2.5-flash"],
    ]);
    expect(parseGoogleQuotaError("not json", seenAt)).toBeNull();
  });

  it("treats a 429 without a quota value as a model outside the plan", () => {
    const zero = JSON.stringify({
      error: {
        code: 429,
        details: [
          {
            violations: [
              {
                quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
                quotaDimensions: { model: "gemini-pro-latest" },
              },
            ],
          },
        ],
      },
    });
    const seenAt = new Date("2026-12-05T10:00:00.000Z");
    expect(parseGoogleQuotaError(zero, seenAt)?.quotas.map((quota) => quota.value)).toEqual([0]);
    expect(classifyGoogleProbe(429, zero)).toBe("paid");
    expect(classifyGoogleProbe(429, QUOTA_429)).toBe("exhausted");
    expect(classifyGoogleProbe(404, "{}")).toBe("unavailable");
    expect(classifyGoogleProbe(503, "{}")).toBe("ready");
    expect(classifyGoogleProbe(200, "{}")).toBe("ready");
    const [today] = googleUsageWindows(
      {
        model: "gemini-pro-latest",
        requestsToday: 0,
        requestsLastMinute: 0,
        tokensLastMinute: 0,
        quotas: parseGoogleQuotaError(zero, seenAt)?.quotas ?? [],
      },
      seenAt,
    );
    expect(today?.amountText).toContain("Not in your plan");
    expect(today?.usedPercent).toBe(100);
  });

  it("reads the model from native call paths", () => {
    expect(googleModelFromPath("/v1beta/models/gemini-2.5-pro:streamGenerateContent")).toBe(
      "gemini-2.5-pro",
    );
    expect(googleModelFromPath("/v1beta/models")).toBeUndefined();
  });

  it("resets the day at midnight Pacific time", () => {
    // 10:00 UTC on 5 December is 02:00 PST; the next Pacific midnight is 08:00 UTC on 6 December.
    expect(nextPacificMidnight(new Date("2026-12-05T10:00:00.000Z"))).toBe(
      "2026-12-06T08:00:00.000Z",
    );
  });

  it("shows counts against learned limits, and counts alone before Google names one", () => {
    const now = new Date("2026-12-05T10:00:00.000Z");
    const quotas = parseGoogleQuotaError(QUOTA_429, now)?.quotas ?? [];
    const windows = googleUsageWindows(
      {
        model: "gemini-2.5-flash",
        requestsToday: 100,
        requestsLastMinute: 3,
        tokensLastMinute: 50_000,
        quotas,
      },
      now,
    );
    expect(windows.map((window) => [window.label, window.amountText, window.usedPercent])).toEqual([
      ["Requests today · gemini-2.5-flash", "100 of 250 requests", 40],
      ["Requests per minute · gemini-2.5-flash", "3 requests", 0],
      ["Tokens per minute · gemini-2.5-flash", "50,000 of 250,000 tokens", 20],
    ]);
    const other = googleUsageWindows(
      {
        model: "gemini-2.5-pro",
        requestsToday: 1,
        requestsLastMinute: 1,
        tokensLastMinute: 0,
        quotas,
      },
      now,
    );
    expect(other[0]?.uncapped).toBe(true);
    // Nothing used and no limit known: no row at all, so the usage page leaves Google out.
    expect(
      googleUsageWindows(
        { requestsToday: 0, requestsLastMinute: 0, tokensLastMinute: 0, quotas: [] },
        now,
      ),
    ).toEqual([]);
  });

  it("writes Gemini's own provider into the OpenCode config and limits into the usage bar", () => {
    const config = JSON.parse(
      customProviderConfigContent({
        name: "Google AI Studio",
        baseUrl: "http://127.0.0.1:9/gemini",
        models: [{ id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", state: "ready" }],
        google: true,
      }),
    );
    expect(config.provider.t3custom.npm).toBe("@ai-sdk/google");
    expect(config.provider.t3custom.options.apiKey).toBe("{env:T3_CUSTOM_PROVIDER_API_KEY}");
    const limits = customProviderUsageLimits(
      {
        checkedAt: "2026-12-05T10:00:00.000Z",
        models: [],
        freeOnly: false,
        credits: null,
        usage: null,
      },
      undefined,
      "https://generativelanguage.googleapis.com/v1beta",
      { requestsToday: 2, requestsLastMinute: 0, tokensLastMinute: 0, quotas: [] },
    );
    expect(limits.windows[0]?.amountText).toBe("2 requests");
  });
});
