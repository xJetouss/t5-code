import { describe, expect, it } from "vite-plus/test";

import { lastUserText, nextAutoMember, rankAutoMembers } from "./autoMode.ts";
import { classifyTask } from "./taskClassifier.ts";

const groq = { instanceId: "groq", model: "t5custom/openai/gpt-oss-120b" };
const router = { instanceId: "openrouter", model: "t3custom/openai/gpt-oss-120b:free" };
const coder = { instanceId: "nvidia", model: "t5custom/qwen/qwen3-coder-480b" };
const small = { instanceId: "groq", model: "t5custom/llama-3.1-8b-instant" };

describe("rankAutoMembers", () => {
  it("puts coding models first for code and small ones first for quick questions", () => {
    const members = [small, groq, coder];
    expect(rankAutoMembers(members, classifyTask("implement a function"))[0]).toBe(coder);
    expect(rankAutoMembers(members, classifyTask("Wie spät ist es?"))[0]).toBe(small);
  });

  it("keeps the user's order between equal fits", () => {
    expect(rankAutoMembers([router, groq], "other")).toEqual([router, groq]);
  });
});

describe("nextAutoMember", () => {
  it("changes both provider and model after a failure when it can", () => {
    expect(nextAutoMember([groq, router, small, coder], [groq])).toBe(coder);
  });

  it("falls back to another provider, then to the same one, then to nothing", () => {
    expect(nextAutoMember([groq, router, small], [groq])).toBe(router);
    expect(nextAutoMember([groq, router, small], [groq, router])).toBe(small);
    expect(nextAutoMember([groq], [groq])).toBeUndefined();
  });

  it("tries members that failed lately last", () => {
    const cooling = (member: { instanceId: string }) => member.instanceId === "groq";
    expect(nextAutoMember([groq, coder], [], cooling)).toBe(coder);
    expect(nextAutoMember([groq], [], cooling)).toBe(groq);
  });
});

describe("lastUserText", () => {
  it("reads the newest user message, past tool results", () => {
    expect(
      lastUserText([
        { role: "user", content: "old" },
        { role: "user", content: [{ type: "text", text: "fix the bug" }] },
        { role: "assistant", content: "ok" },
        { role: "tool", content: "output" },
      ]),
    ).toBe("fix the bug");
  });
});
