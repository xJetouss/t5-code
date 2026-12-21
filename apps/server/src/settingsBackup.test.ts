import { describe, expect, it } from "vite-plus/test";

import {
  collectSecretReferences,
  openSettingsBackup,
  sealSettingsBackup,
  withResolvedSecrets,
} from "./settingsBackup.ts";

const payload = {
  version: 1 as const,
  exportedAt: "2026-12-20T12:00:00.000Z",
  settings: { providerInstances: { a: { config: { customProviderApiKey: "sk-test" } } } },
  clientState: { "t5:theme": "clay" },
};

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
});
