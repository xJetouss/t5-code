// T5 Code: `.t5code` backups. Settings with every secret resolved to its value, plus the exporting
// device's preferences, sealed with a passphrase (scrypt key, AES-256-GCM).
// oxlint-disable-next-line effecttsgo/node-builtin-import -- scrypt and AES-GCM for the backup file.
import * as NodeCrypto from "node:crypto";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import * as Schema from "effect/Schema";

const SETTINGS_BACKUP_FORMAT = "t5code-backup";

const SCRYPT = { N: 1 << 16, r: 8, p: 1 } as const;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

export interface SettingsBackupPayload {
  readonly version: 1;
  readonly exportedAt: string;
  readonly settings: unknown;
  readonly clientState: Readonly<Record<string, string>>;
}

interface SealedFile {
  readonly format: typeof SETTINGS_BACKUP_FORMAT;
  readonly version: 1;
  readonly kdf: {
    readonly name: "scrypt";
    readonly N: number;
    readonly r: number;
    readonly p: number;
    readonly salt: string;
  };
  readonly cipher: "aes-256-gcm";
  readonly iv: string;
  readonly tag: string;
  readonly data: string;
}

/** Settings as JSON holds them; decoded ones carry values such as Duration that JSON loses. */
export const encodeBackupSettings = Schema.encodeEffect(ServerSettings);

/** Every secret reference in the settings tree, each object once. */
export function collectSecretReferences(value: unknown): ReadonlyArray<SecretReference> {
  const found: SecretReference[] = [];
  const visit = (node: unknown) => {
    if (isSecretReference(node)) {
      found.push(node);
      return;
    }
    if (Array.isArray(node)) node.forEach(visit);
    else if (node !== null && typeof node === "object") Object.values(node).forEach(visit);
  };
  visit(value);
  return found;
}

/** A copy of encoded settings with each reference replaced by its value; an unreadable one is left out. */
export function withResolvedSecrets(
  value: unknown,
  references: ReadonlyArray<SecretReference>,
  values: ReadonlyArray<string | undefined>,
): unknown {
  const byReference = new Map<unknown, string | undefined>(
    references.map((reference, index) => [reference, values[index]]),
  );
  const visit = (node: unknown): unknown => {
    if (isSecretReference(node)) return byReference.get(node);
    if (Array.isArray(node)) return node.map(visit);
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      // Environment variables encode a reference as `secret` beside an empty `value`.
      if ("secret" in node && "value" in node && isSecretReference(node.secret)) {
        const { secret, ...variable } = node;
        return { ...variable, value: byReference.get(secret) ?? "" };
      }
      for (const [key, child] of Object.entries(node)) {
        const next = visit(child);
        if (next !== undefined) out[key] = next;
      }
      return out;
    }
    return node;
  };
  return visit(value);
}

// Keys whose stored `null` means "never set", which a settings patch expresses by omission.
const UNSET_WHEN_NULL = new Set(["favorites", "providerModelPreferences"]);

/** Milliseconds of a Duration that older exports wrote as an object, in either JSON shape. */
function legacyDurationMillis(node: object): number | undefined {
  const inner = "value" in node && Object.keys(node).length === 1 ? node.value : node;
  if (inner === null || typeof inner !== "object") return undefined;
  if (inner === node && !("_id" in node && node._id === "Duration")) return undefined;
  return "_tag" in inner &&
    inner._tag === "Millis" &&
    "millis" in inner &&
    typeof inner.millis === "number"
    ? inner.millis
    : undefined;
}

/** Backup settings in the form a settings patch decodes, including files from older exports. */
export function settingsPatchInput(settings: unknown): unknown {
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (node === null || typeof node !== "object") return node;
    return (
      legacyDurationMillis(node) ??
      Object.fromEntries(Object.entries(node).map(([key, child]) => [key, visit(child)]))
    );
  };
  if (settings === null || typeof settings !== "object") return settings;
  return visit(
    Object.fromEntries(
      Object.entries(settings).filter(
        ([key, value]) => value !== null || !UNSET_WHEN_NULL.has(key),
      ),
    ),
  );
}

const decodePatchOption = Schema.decodeUnknownOption(ServerSettingsPatch);

/** Names of the settings that do not decode, never their values, which may be secrets. */
export function undecodableFields(patchInput: unknown): ReadonlyArray<string> {
  if (patchInput === null || typeof patchInput !== "object") return [];
  return Object.entries(patchInput)
    .filter(([key, value]) => decodePatchOption({ [key]: value })._tag === "None")
    .map(([key]) => key);
}

const deriveKey = (passphrase: string, salt: Buffer) =>
  NodeCrypto.scryptSync(passphrase.normalize("NFKC"), salt, 32, {
    ...SCRYPT,
    maxmem: SCRYPT_MAXMEM,
  });

export function sealSettingsBackup(payload: SettingsBackupPayload, passphrase: string): string {
  const salt = NodeCrypto.randomBytes(16);
  const iv = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
  // The header is authenticated too, so no field of it can be swapped unnoticed.
  cipher.setAAD(Buffer.from(SETTINGS_BACKUP_FORMAT));
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const sealed: SealedFile = {
    format: SETTINGS_BACKUP_FORMAT,
    version: 1,
    kdf: { name: "scrypt", ...SCRYPT, salt: salt.toString("base64") },
    cipher: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
  return `${JSON.stringify(sealed, null, 2)}\n`;
}

export type OpenedSettingsBackup =
  | { readonly ok: true; readonly payload: SettingsBackupPayload }
  | { readonly ok: false; readonly error: string };

export function openSettingsBackup(content: string, passphrase: string): OpenedSettingsBackup {
  let sealed: SealedFile;
  try {
    sealed = JSON.parse(content) as SealedFile;
  } catch {
    return { ok: false, error: "This is not a T5 Code backup file." };
  }
  if (sealed?.format !== SETTINGS_BACKUP_FORMAT || sealed.kdf?.name !== "scrypt") {
    return { ok: false, error: "This is not a T5 Code backup file." };
  }
  if (sealed.version !== 1) {
    return { ok: false, error: "This backup comes from a newer T5 Code. Update, then import it." };
  }
  // Bounds keep a crafted file from asking for unbounded memory or time.
  const { N, r, p } = sealed.kdf;
  if (
    ![N, r, p].every(Number.isInteger) ||
    N > 1 << 20 ||
    r > 16 ||
    p > 4 ||
    128 * N * r > SCRYPT_MAXMEM
  ) {
    return { ok: false, error: "This backup file is damaged." };
  }
  try {
    const key = NodeCrypto.scryptSync(
      passphrase.normalize("NFKC"),
      Buffer.from(sealed.kdf.salt, "base64"),
      32,
      {
        N,
        r,
        p,
        maxmem: SCRYPT_MAXMEM,
      },
    );
    const decipher = NodeCrypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(sealed.iv, "base64"),
    );
    decipher.setAAD(Buffer.from(SETTINGS_BACKUP_FORMAT));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    const text = Buffer.concat([
      decipher.update(Buffer.from(sealed.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
    const payload = JSON.parse(text) as SettingsBackupPayload;
    if (payload?.version !== 1 || typeof payload.settings !== "object") {
      return { ok: false, error: "This backup file is damaged." };
    }
    return { ok: true, payload };
  } catch {
    return { ok: false, error: "Wrong password, or the file is damaged." };
  }
}
