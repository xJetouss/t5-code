import { describe, expect, it } from "vite-plus/test";

import { parseTooLarge, shrinkRequest } from "./requestShrink.ts";

const groqTpm =
  "Request too large for model `openai/gpt-oss-120b` in organization `org` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 13550, please reduce your message size and try again.";
const groqItpm =
  "Request too large for model `qwen/qwen3.8-27b` in organization `org` service tier `on_demand` on input tokens per minute (ITPM): Limit 7000, Requested 11923, please reduce your message size and try again.";

const request = (systemChars: number, maxTokens: number) =>
  Buffer.from(
    JSON.stringify({
      model: "m",
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: "x".repeat(systemChars) },
        { role: "user", content: "hi" },
      ],
      tools: ["read", "edit", "write", "shell", "grep", "glob", "task", "webfetch", "skill"].map(
        (name) => ({ type: "function", function: { name, description: "y".repeat(800) } }),
      ),
    }),
  );

const parse = (body: Buffer) => JSON.parse(body.toString("utf8")) as Record<string, any>;

describe("requestShrink", () => {
  it("reads Groq's TPM and ITPM errors", () => {
    expect(parseTooLarge(groqTpm)).toEqual({ limit: 8000, requested: 13550, inputOnly: false });
    expect(parseTooLarge(groqItpm)).toEqual({ limit: 7000, requested: 11923, inputOnly: true });
    expect(parseTooLarge("Rate limit reached, try again in 2s")).toBeNull();
  });

  it("first only lowers the room kept for the answer", () => {
    const tooLarge = { limit: 8000, requested: 5000 + 8192, inputOnly: false };
    const shrunk = shrinkRequest(request(20_000, 8192), tooLarge, 1);
    expect(shrunk?.step).toBe(1);
    expect(parse(shrunk!.body).max_tokens).toBe(7200 - 5000);
  });

  it("then shortens the system prompt and keeps only core tools", () => {
    const tooLarge = { limit: 7000, requested: 11_923, inputOnly: true };
    const shrunk = shrinkRequest(request(30_000, 8192), tooLarge, 1);
    expect(shrunk?.step).toBe(2);
    const body = parse(shrunk!.body);
    expect(body.messages[0].content.length).toBeLessThan(400);
    expect(body.messages.at(-1)).toEqual({ role: "user", content: "hi" });
    expect(body.tools.map((tool: any) => tool.function.name)).toEqual([
      "read",
      "edit",
      "write",
      "shell",
      "grep",
      "glob",
    ]);
  });

  it("gives up when even the short form cannot fit", () => {
    // Safety GPT OSS 20B on Groq's free tier: 2,000 tokens a minute.
    const tooLarge = { limit: 2000, requested: 20_000, inputOnly: true };
    expect(shrinkRequest(request(30_000, 8192), tooLarge, 2)).toBeNull();
  });
});
