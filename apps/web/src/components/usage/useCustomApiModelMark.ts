import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { upstreamCustomModelId } from "@t3tools/shared/customModelSlug";

import { usePrimarySettings } from "../../hooks/useSettings";
import { resolveProviderInstanceLogo } from "../../providerLogo";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";

const HARNESS_DRIVERS = new Set(["opencode", "pi"]);

const OPENAI_COMPATIBLE_DRIVER = ProviderDriverKind.make("openaiCompatible");

export interface CustomApiModelMark {
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly logo: string | undefined;
}

/** T5 Code: a model a harness ran for a custom API shows that API's mark, not the harness's. */
export function useCustomApiModelMark(provider: string, model: string): CustomApiModelMark | null {
  const environmentId = usePrimaryEnvironmentId();
  const providers = useEnvironmentProviders();
  const instances = usePrimarySettings((settings) => settings.providerInstances);
  if (!HARNESS_DRIVERS.has(provider) || environmentId === null) return null;
  const wanted = upstreamCustomModelId(model);
  for (const snapshot of providers.get(environmentId) ?? []) {
    const instance = instances?.[snapshot.instanceId];
    if (!instance || instance.driver !== provider) continue;
    const config = instance.config as Readonly<Record<string, unknown>> | undefined;
    if (typeof config?.customProviderBaseUrl !== "string" || !config.customProviderBaseUrl) {
      continue;
    }
    if (!snapshot.models.some((entry) => upstreamCustomModelId(entry.slug) === wanted)) continue;
    return {
      driverKind: OPENAI_COMPATIBLE_DRIVER,
      displayName: instance.displayName ?? snapshot.instanceId,
      logo: resolveProviderInstanceLogo(instance) ?? undefined,
    };
  }
  return null;
}
