// T5 Code: the icons a routing model can have: Auto's own mark, plain symbols, the logos of the
// user's providers and those of the companies that make models.
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import { msg } from "gt-react";

import { AUTO_MODE_LOGO } from "./localRuntimeLogos";
import { MODEL_VENDOR_LOGOS } from "./modelFamilyLogos";
import { resolveProviderInstanceLogo, sanitizeProviderLogoUrl } from "./providerLogo";

export interface RoutingModelIcon {
  readonly name: string;
  readonly url: string;
}

const symbol = (paths: string, color: string) =>
  `data:image/svg+xml;base64,${btoa(
    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`,
  )}`;

/** Mid-tone colours, so each reads on light and dark. */
export const ROUTING_SYMBOL_ICONS: ReadonlyArray<RoutingModelIcon> = [
  { name: msg("Auto"), url: AUTO_MODE_LOGO },
  {
    name: msg("Lightning"),
    url: symbol('<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>', "#e0a020"),
  },
  {
    name: msg("Brain"),
    url: symbol(
      '<path d="M12 5a3 3 0 1 0-6 .1A4 4 0 0 0 3.5 11 4 4 0 0 0 5 17a3.5 3.5 0 0 0 7 1z"/><path d="M12 5a3 3 0 1 1 6 .1A4 4 0 0 1 20.5 11 4 4 0 0 1 19 17a3.5 3.5 0 0 1-7 1z"/>',
      "#c96fb0",
    ),
  },
  {
    name: msg("Code"),
    url: symbol('<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>', "#4a90d9"),
  },
  {
    name: msg("Pen"),
    url: symbol('<path d="M12 20h9M16.5 3.500a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>', "#5fa36a"),
  },
  {
    name: msg("Star"),
    url: symbol(
      '<path d="m12 2.5 2.9 6 6.6.9-4.8 4.6 1.2 6.500L12 17.400l-5.9 3.1 1.2-6.500L2.5 9.400l6.6-.900z"/>',
      "#d98a3d",
    ),
  },
  {
    name: msg("Leaf"),
    url: symbol(
      '<path d="M11 20A7 7 0 0 1 9.8 6.100C15.5 5 17 4.5 19 2c1 2 2 4.2 2 8 0 5.5-4.8 10-10 10z"/><path d="M2 21c0-3 1.9-5.4 5.1-6"/>',
      "#4f9f7a",
    ),
  },
  {
    name: msg("Compass"),
    url: symbol(
      '<circle cx="12" cy="12" r="10"/><path d="m16.2 7.8-2.1 6.3-6.3 2.1 2.1-6.300z"/>',
      "#8a7bd0",
    ),
  },
];

export const ROUTING_VENDOR_ICONS: ReadonlyArray<RoutingModelIcon> = MODEL_VENDOR_LOGOS;

/** The logos of the providers set up here, each once. */
export function routingProviderIcons(
  instances: ReadonlyArray<{ readonly name: string; readonly instance: ProviderInstanceConfig }>,
): ReadonlyArray<RoutingModelIcon> {
  const seen = new Set<string>();
  return instances.flatMap(({ name, instance }) => {
    const url = resolveProviderInstanceLogo(instance);
    if (!url || seen.has(url)) return [];
    seen.add(url);
    return [{ name, url }];
  });
}

const MAX_EMBEDDED_ICON_BYTES = 200_000;

/** A web icon copied into the settings, so it also shows offline and on the phone. */
export async function embedRoutingIcon(url: string): Promise<string> {
  if (!/^https?:/i.test(url)) return url;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(4_000) });
    const blob = await response.blob();
    if (!response.ok || blob.size > MAX_EMBEDDED_ICON_BYTES) return url;
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener("load", () => resolve(String(reader.result)));
      reader.addEventListener("error", () => reject(new Error("The icon could not be read.")));
      reader.readAsDataURL(blob);
    });
    return sanitizeProviderLogoUrl(dataUrl) ?? url;
  } catch {
    return url;
  }
}
