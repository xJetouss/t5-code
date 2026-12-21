// Shared with the client settings form; keep schema code browser-safe.
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  secretSetting,
  SettingsSecretValue,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const PiSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("pi").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Pi coding agent binary.",
        providerSettingsForm: { placeholder: "pi", clearWhenEmpty: "omit" },
      }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed to pi --mode rpc on session start.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    // T5 Code: run one OpenAI-compatible API through Pi or Oh My Pi in an agent dir of its own.
    customProviderBaseUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Custom provider API URL",
        description:
          "OpenAI-compatible base URL. When set, this instance offers only that API's models, in an agent directory T5 Code keeps for it.",
        providerSettingsForm: {
          placeholder: "https://openrouter.ai/api/v1",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customProviderApiKey: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Custom provider API key",
        description: "Stored in the secret store and passed to Pi as an environment variable.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional for local services",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    freeModelsOnly: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({
        title: "Free models only",
        description:
          "Offer only the models the custom API lists as free. APIs that list no free models offer all of them.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: [
      "customProviderBaseUrl",
      "customProviderApiKey",
      "freeModelsOnly",
      "binaryPath",
      "launchArgs",
    ],
  },
);
export type PiSettings = typeof PiSettings.Type;
