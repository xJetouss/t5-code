import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { DEFAULT_SERVER_SETTINGS, ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import {
  collectSecretReferences,
  encodeBackupSettings,
  openSettingsBackup,
  sealSettingsBackup,
  settingsPatchInput,
  undecodableFields,
  withResolvedSecrets,
} from "./settingsBackup.ts";

const payload = {
  version: 1 as const,
  exportedAt: "2026-12-20T12:00:00.000Z",
  settings: { providerInstances: { a: { config: { customProviderApiKey: "sk-test" } } } },
  clientState: { "t5:theme": "clay" },
};

const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("settings backup", () => {
  it("opens with the right password", () => {
    const file = sealSettingsBackup(payload, "correct horse");
    expect(file).not.toContain("sk-test");
    expect(openSettingsBackup(file, "correct horse")).toEqual({ ok: true, payload });
  });

  it("refuses a wrong password and a tampered file", () => {
    const file = sealSettingsBackup(payload, "correct horse");
    expect(openSettingsBackup(file, "wrong horse").ok).toBe(false);
    const sealed = JSON.parse(file) as { data: string };
    const tampered = JSON.stringify({
      ...sealed,
      data: `${sealed.data.startsWith("A") ? "B" : "A"}${sealed.data.slice(1)}`,
    });
    expect(openSettingsBackup(tampered, "correct horse").ok).toBe(false);
    expect(openSettingsBackup("not json", "correct horse").ok).toBe(false);
  });

  it("replaces secret references with their values", () => {
    const reference = { provider: "onepassword", reference: "op://vault/item/key" };
    const missing = { provider: "onepassword", reference: "op://vault/item/gone" };
    const settings = { a: { key: reference, other: 1, gone: missing }, b: [reference] };
    const references = collectSecretReferences(settings);
    expect(references).toHaveLength(3);
    const values = references.map((entry) => (entry === missing ? undefined : "sk-live"));
    expect(withResolvedSecrets(settings, references, values)).toEqual({
      a: { key: "sk-live", other: 1 },
      b: ["sk-live"],
    });
  });

  const throughFile = (settings: unknown) => {
    const opened = openSettingsBackup(sealSettingsBackup({ ...payload, settings }, "pw"), "pw");
    if (!opened.ok) throw new Error(opened.error);
    return settingsPatchInput(opened.payload.settings);
  };

  it.effect("imports what it exported, with secrets in environment variables resolved", () =>
    Effect.gen(function* () {
      const secret = {
        provider: SecretProviderId.make("onepassword"),
        reference: "op://vault/item/key",
      };
      const gone = {
        provider: SecretProviderId.make("onepassword"),
        reference: "op://vault/item/gone",
      };
      const id = ProviderInstanceId.make("codex");
      const encoded = yield* encodeBackupSettings({
        ...DEFAULT_SERVER_SETTINGS,
        automaticGitFetchInterval: Duration.seconds(45),
        providerInstances: {
          [id]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              { name: "API_KEY", value: secret, sensitive: true },
              { name: "GONE", value: gone, sensitive: true },
            ],
          },
        },
      });
      const references = collectSecretReferences(encoded);
      const values = references.map(({ reference }) =>
        reference === secret.reference ? "sk-live" : undefined,
      );
      const patch = decodePatch(throughFile(withResolvedSecrets(encoded, references, values)));
      expect(patch.automaticGitFetchInterval).toEqual(Duration.seconds(45));
      expect(patch.providerInstances?.[id]?.environment).toEqual([
        { name: "API_KEY", value: "sk-live", sensitive: true },
        { name: "GONE", value: "", sensitive: true },
      ]);
    }),
  );

  it("imports older files that hold decoded durations and unset preferences", () => {
    // Older exports ran the decoded settings through this copy, or straight through JSON.
    for (const settings of [
      withResolvedSecrets(DEFAULT_SERVER_SETTINGS, [], []),
      DEFAULT_SERVER_SETTINGS,
    ]) {
      const patch = decodePatch(throughFile(settings));
      expect(patch.automaticGitFetchInterval).toEqual(
        DEFAULT_SERVER_SETTINGS.automaticGitFetchInterval,
      );
      expect(patch).not.toHaveProperty("favorites");
    }
  });

  it("names the settings that do not fit", () => {
    expect(undecodableFields({ autoUpdateProviders: "sk-test", defaultAutoPull: true })).toEqual([
      "autoUpdateProviders",
    ]);
  });
});
