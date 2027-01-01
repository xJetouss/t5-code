// Shared with the client settings form; keep schema code browser-safe.
import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { CustomModelSetting } from "@t3tools/contracts/model";
import {
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  secretSetting,
} from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OpenCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("opencode").pipe(
      Schema.annotateKey({
        title: "Command",
        description: "Program to run, as a name or a full path.",
        providerSettingsForm: {
          placeholder: "opencode",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server URL",
        description: "Leave empty and T5 Code starts one.",
        providerSettingsForm: {
          placeholder: "http://127.0.0.1:4096",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverPassword: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server password",
        description: "Only if that server asks for one.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    // Fork: serve one OpenAI-compatible API (FreeLLMAPI, OpenRouter, Cohere, ...) through OpenCode.
    customProviderBaseUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Custom provider API URL",
        description:
          "OpenAI-compatible base URL. When set, this instance offers only that API's models, with OpenCode tools and skills.",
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
        description: "Stored in the secret store, never in the OpenCode config.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional for local services",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    onlyUsableModels: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({
        title: "Only usable models",
        description:
          "Hide models this key cannot use now: paid models on free accounts, used-up limits, missing upstream keys, non-chat models.",
        providerSettingsForm: { control: "switch" },
      }),
    ),
    freeModelsOnly: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({
        title: "Free models only",
        description:
          "Show only the models this provider lists as free. Providers that list no free models show all of them.",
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
      "onlyUsableModels",
      "freeModelsOnly",
      "binaryPath",
      "serverUrl",
      "serverPassword",
    ],
  },
);
export type OpenCodeSettings = typeof OpenCodeSettings.Type;
