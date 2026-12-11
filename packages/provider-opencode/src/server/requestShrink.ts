// @effect-diagnostics nodeBuiltinImport:off
// T5 Code: when an API refuses a chat request as too large for its per-minute token limit
// ("Request too large ... Limit 8000, Requested 13550", Groq's free tier), the relay sends it
// again in a smaller form instead of failing:
//   1. less room reserved for the answer (Groq counts `max_tokens` against the limit), then
//   2. a short system prompt and only the core tools, as the "Short" composer toggle does.
// The conversation itself is never cut. Each limit an API names is remembered per model, so a
// model too small even for the short form is hidden from the picker.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const LIMITS_FILE = NodePath.join(
  process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3-fork"),
  "caches",
  "model-token-limits.json",
);

/** About one request in the short form (short prompt, core tools, a short chat). */
export const SHORT_REQUEST_TOKENS = 3_000;

const limitKey = (baseUrl: string, model: string) =>
  `${baseUrl.trim().replace(/\/+$/, "").toLowerCase()}|${model}`;

let limits: Record<string, number> | undefined;

function readLimits(): Record<string, number> {
  if (limits) return limits;
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(LIMITS_FILE, "utf8"));
    limits = parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    limits = {};
  }
  return limits;
}

/** Remembers the per-minute token limit an API named for a model. */
export function rememberTokenLimit(baseUrl: string, model: string, limit: number): void {
  const all = readLimits();
  const key = limitKey(baseUrl, model);
  if (all[key] === limit) return;
  all[key] = limit;
  try {
    NodeFS.mkdirSync(NodePath.dirname(LIMITS_FILE), { recursive: true });
    NodeFS.writeFileSync(LIMITS_FILE, JSON.stringify(all, null, 1));
  } catch {
    // Only a hint for the picker.
  }
}

/** The per-minute token limit an API named for this model, if it ever did. */
export function learnedTokenLimit(baseUrl: string, model: string): number | undefined {
  return readLimits()[limitKey(baseUrl, model)];
}

/** Limit and requested tokens from a "Request too large" error, and whether the limit counts
 * input tokens only (ITPM) or input plus the reserved answer (TPM). */
export interface TooLarge {
  readonly limit: number;
  readonly requested: number;
  readonly inputOnly: boolean;
}

export function parseTooLarge(body: string): TooLarge | null {
  if (!/request too large|reduce your message size/i.test(body)) return null;
  const match = /Limit\s+(\d+),\s*Requested\s+(\d+)/i.exec(body);
  if (!match) return null;
  return {
    limit: Number(match[1]),
    requested: Number(match[2]),
    inputOnly: /\(ITPM\)|input tokens per minute/i.test(body),
  };
}

const SHORT_SYSTEM_PROMPT = [
  "You are a coding agent working in the user's project. Be brief.",
  "Use the tools to read, search, edit and run code; never guess file contents.",
  "Make the smallest change that does the job, then check it.",
  "Answer in the user's language.",
].join("\n");

/** Tools an agent needs for most work; everything else is dropped in the small form. */
const CORE_TOOLS = new Set([
  "bash",
  "shell",
  "read",
  "edit",
  "write",
  "grep",
  "glob",
  "multiedit",
  "apply_patch",
]);

/** Leave this much under the limit: our token estimate is rough. */
const MARGIN = 0.1;
/** The smallest answer worth asking for. */
const MIN_ANSWER = 256;

type Json = Record<string, unknown>;

function answerKey(body: Json): "max_tokens" | "max_completion_tokens" {
  return typeof body.max_completion_tokens === "number" ? "max_completion_tokens" : "max_tokens";
}

/**
 * The same request made small enough for `tooLarge.limit`, or null when it cannot be (the
 * conversation alone is too long). `step` 1 only lowers the answer room; step 2 also shortens
 * the system prompt and tool list.
 */
export function shrinkRequest(
  original: Buffer,
  tooLarge: TooLarge,
  step: 1 | 2,
): { readonly body: Buffer; readonly step: 1 | 2 } | null {
  let body: Json;
  try {
    const parsed: unknown = JSON.parse(original.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    body = parsed as Json;
  } catch {
    return null;
  }
  const key = answerKey(body);
  const reserved = typeof body[key] === "number" ? (body[key] as number) : 0;
  const input = tooLarge.inputOnly ? tooLarge.requested : tooLarge.requested - reserved;
  const budget = Math.floor(tooLarge.limit * (1 - MARGIN));

  if (step === 1 && !tooLarge.inputOnly && input + MIN_ANSWER <= budget) {
    return {
      body: Buffer.from(JSON.stringify({ ...body, [key]: budget - input }), "utf8"),
      step: 1,
    };
  }

  // Step 2: short system prompt, core tools only; the new input is estimated by its length.
  const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
  const shortMessages = [
    { role: "system", content: SHORT_SYSTEM_PROMPT },
    ...messages.filter((message) => message.role !== "system"),
  ];
  const tools = Array.isArray(body.tools) ? (body.tools as Json[]) : undefined;
  const coreTools = tools?.filter((tool) => {
    const fn = tool.function;
    const name =
      fn && typeof fn === "object" ? (fn as Json).name : (tool as { name?: unknown }).name;
    return typeof name === "string" && CORE_TOOLS.has(name.toLowerCase());
  });
  const small: Json = {
    ...body,
    messages: shortMessages,
    ...(tools ? { tools: coreTools } : {}),
  };
  const before = JSON.stringify({ messages, tools }).length;
  const after = JSON.stringify({ messages: shortMessages, tools: coreTools }).length;
  const smallInput = Math.ceil(input * (after / Math.max(1, before)));
  if (smallInput + MIN_ANSWER > budget) return null;
  if (!tooLarge.inputOnly) small[key] = Math.min(reserved || budget, budget - smallInput);
  return { body: Buffer.from(JSON.stringify(small), "utf8"), step: 2 };
}
