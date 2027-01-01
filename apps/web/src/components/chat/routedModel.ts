import { sameModelSlug, upstreamCustomModelId } from "@t3tools/shared/customModelSlug";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { getTriggerDisplayModelName } from "./providerIconUtils";

/** "Model · Provider": what a routing model runs on, shown small beside its own name. */
export function routedModelLabel(
  entries: Iterable<
    Pick<ProviderInstanceEntry, "instanceId" | "displayName" | "driverKind" | "models">
  >,
  selection: { readonly instanceId: string; readonly model?: string | undefined },
): string {
  const entry = [...entries].find((candidate) => candidate.instanceId === selection.instanceId);
  const slug = selection.model?.trim();
  const model = slug
    ? entry?.models.find((candidate) => sameModelSlug(candidate.slug, slug))
    : undefined;
  const name = model
    ? getTriggerDisplayModelName(model, entry?.driverKind)
    : slug && upstreamCustomModelId(slug);
  return [name, entry?.displayName ?? selection.instanceId].filter(Boolean).join(" · ");
}
