import { ClientSettingsSchema } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { decodeClientSettingsJson } from "./clientSettingsFile.ts";

const encodeClientSettings = Schema.encodeEffect(ClientSettingsSchema);

describe("usage limits shown as used", () => {
  it.effect("switches older files once and then keeps the choice", () =>
    Effect.gen(function* () {
      for (const old of [
        { usageLimitsShowUsed: false },
        { settings: { usageLimitsShowUsed: false } },
      ]) {
        const migrated = yield* decodeClientSettingsJson(JSON.stringify(old));
        expect(migrated.usageLimitsShowUsed).toBe(true);
        const chosen = yield* encodeClientSettings({ ...migrated, usageLimitsShowUsed: false });
        const reread = yield* decodeClientSettingsJson(JSON.stringify(chosen));
        expect(reread.usageLimitsShowUsed).toBe(false);
      }
    }),
  );
});
