// T5 Code: a custom API instance runs on OpenCode, Pi or Oh My Pi (Pi with the `omp` binary), and
// can move between them in place. The server copies a saved key to the new driver's secret slot.
import {
  type ProviderInstanceConfig,
  ProviderDriverKind,
  type ProviderInstanceId,
  defaultInstanceIdForDriver,
} from "@t3tools/contracts/providerInstance";

export const CUSTOM_API_HARNESSES = ["opencode", "pi", "omp"] as const;
export type CustomApiHarness = (typeof CUSTOM_API_HARNESSES)[number];

const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const PI_DRIVER = ProviderDriverKind.make("pi");
const MODEL_PREFIX = { opencode: "t3custom/", pi: "t5custom/" } as const;

const isOhMyPiBinary = (binaryPath: unknown): boolean =>
  typeof binaryPath === "string" && /(?:^|[\\/])omp(?:\.exe|\.cmd)?$/i.test(binaryPath.trim());

const configRecord = (instance: ProviderInstanceConfig): Readonly<Record<string, unknown>> =>
  instance.config !== null && typeof instance.config === "object" && !Array.isArray(instance.config)
    ? (instance.config as Record<string, unknown>)
    : {};

/** The harness of a custom API instance, or null for any other instance. */
export function customApiHarness(
  instanceId: ProviderInstanceId,
  instance: ProviderInstanceConfig,
): CustomApiHarness | null {
  const config = configRecord(instance);
  if (typeof config.customProviderBaseUrl !== "string" || !config.customProviderBaseUrl.trim()) {
    return null;
  }
  // A default instance id belongs to its driver's slot.
  if (instanceId === defaultInstanceIdForDriver(instance.driver)) return null;
  if (instance.driver === OPENCODE_DRIVER) return "opencode";
  if (instance.driver === PI_DRIVER) return isOhMyPiBinary(config.binaryPath) ? "omp" : "pi";
  return null;
}

const renamedCustomModels = (models: unknown, from: string, to: string): unknown =>
  Array.isArray(models)
    ? models.map((model) =>
        typeof model === "string"
          ? model.startsWith(from)
            ? `${to}${model.slice(from.length)}`
            : model
          : model !== null &&
              typeof model === "object" &&
              typeof (model as { slug?: unknown }).slug === "string" &&
              (model as { slug: string }).slug.startsWith(from)
            ? { ...model, slug: `${to}${(model as { slug: string }).slug.slice(from.length)}` }
            : model,
      )
    : models;

/** The instance moved to `target`, keeping its API, key, models, name and logo. */
export function switchCustomApiHarness(
  instance: ProviderInstanceConfig,
  target: CustomApiHarness,
): ProviderInstanceConfig {
  const config = configRecord(instance);
  const fromOpenCode = instance.driver === OPENCODE_DRIVER;
  const toOpenCode = target === "opencode";
  const [fromPrefix, toPrefix] = fromOpenCode
    ? [MODEL_PREFIX.opencode, MODEL_PREFIX.pi]
    : [MODEL_PREFIX.pi, MODEL_PREFIX.opencode];
  const key = config.customProviderApiKey;
  const nextConfig: Record<string, unknown> = {
    customProviderBaseUrl: config.customProviderBaseUrl,
    // The redacted marker or a reference; the server keeps the saved key behind it.
    ...(key !== undefined && key !== "" ? { customProviderApiKey: key } : {}),
    ...(typeof config.freeModelsOnly === "boolean"
      ? { freeModelsOnly: config.freeModelsOnly }
      : {}),
    ...(config.customModels !== undefined
      ? {
          customModels:
            fromOpenCode === toOpenCode
              ? config.customModels
              : renamedCustomModels(config.customModels, fromPrefix, toPrefix),
        }
      : {}),
    ...(toOpenCode && typeof config.onlyUsableModels === "boolean"
      ? { onlyUsableModels: config.onlyUsableModels }
      : {}),
    ...(!toOpenCode && !fromOpenCode && typeof config.launchArgs === "string"
      ? { launchArgs: config.launchArgs }
      : {}),
    ...(target === "omp" ? { binaryPath: "omp" } : {}),
  };
  return {
    ...instance,
    driver: toOpenCode ? OPENCODE_DRIVER : PI_DRIVER,
    config: nextConfig,
  };
}

/**
 * A Cloudflare Workers AI URL whose account segment is not a 32-hex account ID, such as an API
 * token (`cfut_…`) pasted in its place; Cloudflare then answers 404 "Could not route".
 */
export function cloudflareAccountIdLooksWrong(baseUrl: string): boolean {
  const match = /^https?:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/([^/?#]*)/i.exec(
    baseUrl.trim(),
  );
  if (!match) return false;
  const account = match[1] ?? "";
  return /^cfut_/i.test(account) || !/^[0-9a-f]{32}$/i.test(account);
}
