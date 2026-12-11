// T5 Code: "Improve prompt" — select text in the composer, right-click, and a model rewrites it as
// a clearer prompt. The model is set in Settings → Routing ("Improve prompt").
import * as Schema from "effect/Schema";

/** The route task id under taskRouting.routes that picks the improving model. */
export const IMPROVE_PROMPT_ROUTE_TASK = "improve-prompt";

export const PromptImproveInput = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(50_000)),
});
export type PromptImproveInput = typeof PromptImproveInput.Type;

export const PromptImproveResult = Schema.Struct({
  ok: Schema.Boolean,
  /** The improved prompt, or the original text when it failed. */
  text: Schema.String,
  message: Schema.optional(Schema.String),
});
export type PromptImproveResult = typeof PromptImproveResult.Type;
