// T5 Code: rewrites a composer selection as a clearer prompt with the model chosen in
// Settings → Routing ("Improve prompt"), or the app's text-generation model when none is set.
// Every failure comes back as a result, never as an error.
import {
  IMPROVE_PROMPT_ROUTE_TASK,
  ProviderInstanceId,
  type PromptImproveInput,
  type PromptImproveResult,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { resolveSpeechPostProcessingModelSelection } from "@t3tools/shared/serverSettings";
import * as NodeOS from "node:os";

import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";

function improvePromptInstructions(text: string): string {
  return `Rewrite the prompt below so an AI coding agent understands it better. Make the goal, the
context and what "done" means clear, keep every requirement, name, path and number, and add no
new requirements. Keep the prompt's language. Keep it about as short as it can be while clear.
Do not answer or carry out the prompt. Return only the rewritten prompt, with no preface.

<prompt>
${text}
</prompt>`;
}

/** Models often echo the <prompt> wrapper from the instructions; only the text inside counts. */
function unwrapPrompt(raw: string): string {
  const text = raw.trim();
  const inside = /<prompt>\s*([\s\S]*?)\s*<\/prompt>/i.exec(text);
  return (inside?.[1] ?? text.replace(/<\/?prompt>/gi, "")).trim();
}

const failed = (text: string, message: string): PromptImproveResult => ({
  ok: false,
  text,
  message,
});

export class PromptImprover extends Context.Service<
  PromptImprover,
  { readonly improve: (input: PromptImproveInput) => Effect.Effect<PromptImproveResult> }
>()("t3/promptImprover/PromptImprover") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return PromptImprover.of({
    improve: Effect.fn("PromptImprover.improve")(function* (input) {
      if (input.text.trim().length === 0) return failed(input.text, "Select some text first.");
      return yield* Effect.gen(function* () {
        const settings = yield* settingsService.getSettings;
        const providers = yield* providerRegistry.getProviders;
        const route = settings.taskRouting.routes.find(
          (candidate) => candidate.task === IMPROVE_PROMPT_ROUTE_TASK,
        );
        const modelSelection = route
          ? createModelSelection(ProviderInstanceId.make(route.instanceId), route.model)
          : resolveSpeechPostProcessingModelSelection(settings, providers);
        // Providers run in a working directory; this must not read a checkout. One fixed, empty
        // folder is reused: a provider process can still hold a fresh one open on Windows, so
        // deleting it after each run failed with "Busy".
        const cwd = path.join(NodeOS.tmpdir(), "t5-improve-prompt");
        yield* fileSystem.makeDirectory(cwd, { recursive: true });
        const generated = yield* textGeneration.generateTranscriptionPostProcessing({
          cwd,
          prompt: improvePromptInstructions(input.text),
          modelSelection,
        });
        const text = unwrapPrompt(generated.transcription);
        return text.length > 0
          ? ({ ok: true, text } satisfies PromptImproveResult)
          : failed(input.text, "The model returned nothing.");
      }).pipe(
        Effect.scoped,
        // Any failure, a defect included, becomes a message for the composer's toast.
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause);
          const detail =
            typeof error === "object" && error !== null && "detail" in error
              ? String((error as { detail: unknown }).detail)
              : error instanceof Error
                ? error.message
                : String(error);
          return Effect.succeed(failed(input.text, detail));
        }),
      );
    }),
  });
});

export const layer = Layer.effect(PromptImprover, make);
