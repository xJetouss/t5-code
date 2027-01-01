import { describe, expect, it } from "vite-plus/test";

import { nearestLevel, readThinking, withThinking } from "./ThinkingLevels.ts";

// The lines of the real chat templates that decide about thinking.
const INKLING = `{%- set levels = {"none": 0.0, "minimal": 0.1, "low": 0.3, "medium": 0.6, "high": 0.9, "xhigh": 0.95, "max": 1.0} %}
{%- set effort = levels[reasoning_effort] if reasoning_effort is defined else 0.9 %}`;
const QWEN_SMALL = `{%- if enable_thinking is defined and enable_thinking is true %}<think>{%- endif %}`;
const QWEN = `{%- if enable_thinking is defined and enable_thinking is false %}<think></think>{%- endif %}`;
const GPT_OSS = `{%- if reasoning_effort is not defined %}{%- set reasoning_effort = "medium" %}{%- endif %}{{- "Reasoning: " + reasoning_effort }}`;

describe("a local model's thinking levels", () => {
  it("reads named levels and the default from the template", () => {
    expect(readThinking(INKLING)).toMatchObject({
      levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      default: "high",
      toggle: false,
    });
    expect(readThinking(GPT_OSS)).toMatchObject({
      levels: ["low", "medium", "high"],
      default: "medium",
    });
  });

  it("knows a plain switch, and which way it stands", () => {
    expect(readThinking(QWEN_SMALL)).toMatchObject({ levels: ["off", "on"], default: "off" });
    expect(readThinking(QWEN)).toMatchObject({ levels: ["off", "on"], default: "on" });
  });

  it("finds nothing to choose in a template without either", () => {
    expect(readThinking("{{ messages }}")).toBeNull();
    expect(readThinking(null)).toBeNull();
  });

  it("asks in the template's own words", () => {
    const inkling = readThinking(INKLING);
    expect(withThinking({ model: "m", reasoning_effort: "off" }, inkling)).toEqual({
      model: "m",
      chat_template_kwargs: { reasoning_effort: "none" },
    });
    expect(withThinking({}, inkling)).toEqual({
      chat_template_kwargs: { reasoning_effort: "high" },
    });
    expect(withThinking({ reasoning_effort: "on" }, readThinking(QWEN_SMALL))).toEqual({
      chat_template_kwargs: { enable_thinking: true },
    });
    expect(withThinking({ reasoning_effort: "low" }, null)).toEqual({});
  });

  it("keeps what a client set for the template itself", () => {
    const request = { chat_template_kwargs: { enable_thinking: false } };
    expect(withThinking(request, readThinking(QWEN))).toEqual(request);
  });

  it("takes the closest level a model has", () => {
    const levels = ["off", "low", "high", "xhigh"] as const;
    expect(nearestLevel({ levels, default: "high" }, "medium")).toBe("high");
    expect(nearestLevel({ levels, default: "high" }, "max")).toBe("xhigh");
    expect(nearestLevel({ levels: ["off", "on"], default: "off" }, "medium")).toBe("on");
  });
});
