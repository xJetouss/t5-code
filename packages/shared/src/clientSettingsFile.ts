import { ClientSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { fromLenientJson } from "./schemaJson.ts";

/** The desktop app keeps its client settings in this file in its state directory. */
export const CLIENT_SETTINGS_FILE_NAME = "client-settings.json";

const decodeClientSettingsDocument = Schema.decodeEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeClientSettingsValue = Schema.decodeUnknownEffect(ClientSettingsSchema);

/**
 * T5 Code: older files hold every default, so their `usageLimitsShowUsed: false` was rarely a
 * choice. Drop it once; files written since carry the marker and keep what the user picked.
 */
function withUsedLimitsDefault(settings: unknown): unknown {
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return settings;
  if (Object.hasOwn(settings, "usageLimitsShowUsedMigrated")) return settings;
  return { ...settings, usageLimitsShowUsed: true };
}

/** Decodes the file's `{ settings: {...} }` document or its flat legacy shape. */
export const decodeClientSettingsJson = Effect.fnUntraced(function* (raw: string) {
  const document = yield* decodeClientSettingsDocument(raw);
  // Select the shape before validation so invalid legacy settings cannot become defaults.
  const settings = Object.hasOwn(document, "settings") ? document.settings : document;
  return yield* decodeClientSettingsValue(withUsedLimitsDefault(settings));
});
