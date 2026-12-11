import { describe, expect, it } from "vite-plus/test";

import {
  creditsFreeOnly,
  customProviderConfigContent,
  customProviderUsageLimits,
  parseCredits,
  parseModels,
  usableModels,
} from "./customProvider.ts";

describe("custom provider", () => {
  const listing = {
    data: [
      { id: "meta/llama:free", pricing: { prompt: "0", completion: "0" } },
      { id: "openai/gpt-5", pricing: { prompt: "0.000001", completion: "0.000002" } },
      { id: "text-embedding-3-small" },
      { id: "img", architecture: { output_modalities: ["image"] } },
      { id: "x", execution_status: "needsKey" },
      { id: "y", execution_status: "exhausted" },
      { id: "z", execution_status: "ready" },
    ],
  };

  it("keeps only usable models (image models too, for image generation), and only free ones on free accounts", () => {
    const ids = (freeOnly: boolean) =>
      usableModels(
        {
          checkedAt: "2026-12-03T10:00:00.000Z",
          models: parseModels(listing, freeOnly),
          freeOnly,
          credits: null,
          usage: null,
        },
        true,
      ).map((model) => model.id);
    expect(ids(true)).toEqual(["meta/llama:free", "img", "z"]);
    expect(ids(false)).toEqual(["meta/llama:free", "openai/gpt-5", "img", "z"]);
  });

  it("reads OpenRouter credits", () => {
    expect(creditsFreeOnly(parseCredits({ data: { is_free_tier: true } }))).toBe(true);
    expect(creditsFreeOnly(parseCredits({ data: { limit: 10, limit_remaining: 0 } }))).toBe(true);
    expect(creditsFreeOnly(parseCredits({ data: { limit: null, usage: 3 } }))).toBe(false);
  });

  it("keeps the key out of the generated OpenCode config", () => {
    const content = JSON.parse(
      customProviderConfigContent({
        name: "FreeLLM",
        baseUrl: "http://127.0.0.1:31415/v1/",
        models: [{ id: "a", name: "A", state: "ready" }],
      }),
    );
    expect(content.enabled_providers).toEqual(["t3custom"]);
    expect(content.provider.t3custom.options).toEqual({
      baseURL: "http://127.0.0.1:31415/v1",
      apiKey: "{env:T3_CUSTOM_PROVIDER_API_KEY}",
    });
    expect(content.model).toBe("t3custom/a");
  });

  it("turns FreeLLMAPI usage and OpenRouter credits into limit bars", () => {
    const limits = customProviderUsageLimits({
      checkedAt: "2026-12-03T10:00:00.000Z",
      models: [],
      freeOnly: false,
      credits: { freeTier: false, limit: 10, remaining: 7.5, usage: 2.5, limitReset: "monthly" },
      usage: {
        object: "usage",
        resetsAt: "2027-01-01T00:00:00Z",
        byKey: [{ label: "groq", requests: 50, requestCap: 100, tokens: 10, tokenCap: 1000 }],
      },
    });
    expect(
      limits.windows.map((window) => [window.label, window.amountText, window.usedPercent]),
    ).toEqual([
      ["Credit", "$2.50 of $10.00 used", 25],
      ["Groq this month", "50 of 100 requests · 10 of 1k tokens", 50],
    ]);
    expect(limits.windows[0]?.resetsAt).toBe("2027-01-01T00:00:00.000Z");
  });

  it("shows rate-limit headers and relay counts as bars", () => {
    const check = {
      checkedAt: "2026-12-04T12:00:00.000Z",
      models: [],
      freeOnly: false,
      credits: null,
      usage: null,
      limitHeaders: { "x-endpoint-monthly-call-limit": "1000" },
    };
    const relay = {
      requestsToday: 3,
      tokensToday: 1200,
      requestsMonth: 250,
      tokensMonth: 9000,
      headersAt: "2026-12-04T11:59:00.000Z",
      headers: {
        "x-ratelimit-limit-requests": "1000",
        "x-ratelimit-remaining-requests": "900",
        "x-ratelimit-reset-requests": "2m30s",
      },
    };
    const labels = customProviderUsageLimits(
      check,
      relay,
      "https://api.groq.com/openai/v1",
    ).windows.map((window) => [
      window.label,
      window.amountText,
      window.usedPercent,
      window.resetsAt,
    ]);
    expect(labels).toEqual([
      ["Requests per day", "100 of 1,000 used", 10, "2026-12-04T12:01:30.000Z"],
      ["Requests this month", "250 of 1,000 used", 25, "2027-01-01T00:00:00.000Z"],
    ]);
    // Anthropic counts its request headers per minute.
    const anthropic = customProviderUsageLimits(
      { ...check, limitHeaders: {} },
      {
        ...relay,
        headers: {
          "anthropic-ratelimit-requests-limit": "50",
          "anthropic-ratelimit-requests-remaining": "49",
        },
      },
    ).windows.map((window) => [window.label, window.amountText]);
    // Seen a minute ago with no reset header: the minute is over, so the bar is empty again.
    expect(anthropic).toEqual([["Requests per minute", "0 of 50 used"]]);
  });

  it("marks the effort picker only for reasoning models and hides guard models", () => {
    const models = parseModels(
      {
        data: [
          { id: "openai/gpt-oss-120b" },
          { id: "allam-2-7b" },
          { id: "meta-llama/llama-prompt-guard-2-22m" },
          { id: "x/y", supported_parameters: ["tools", "reasoning"] },
        ],
      },
      false,
    );
    expect(models.map((model) => [model.id, model.state, model.reasoning])).toEqual([
      ["openai/gpt-oss-120b", "ready", true],
      ["allam-2-7b", "ready", false],
      ["meta-llama/llama-prompt-guard-2-22m", "notChat", false],
      ["x/y", "ready", true],
    ]);
  });
});
