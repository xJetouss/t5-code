// Fork feature: every provider instance can show its own logo. A configured logo (image URL or
// data:image URI) wins; otherwise the favicon of the service's website is used.
import { resolveOfficialAcpRegistryIconUrl, type ProviderInstanceConfig } from "@t3tools/contracts";

import { customProviderPresetForUrl } from "./customProviderPresets";

const DATA_IMAGE =
  /^data:image\/(png|jpe?g|gif|webp|svg\+xml|x-icon|vnd\.microsoft\.icon|avif);base64,[a-z0-9+/=\s]+$/i;

/** A logo the icon may load: an inline image or a plain http(s) URL without credentials. */
export function sanitizeProviderLogoUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("data:")) return DATA_IMAGE.test(trimmed) ? trimmed : null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username !== "" || url.password !== "") return null;
    return url.href;
  } catch {
    return null;
  }
}

/** The website's favicon. API hosts (`api.example.com`) point at the main site. */
export function faviconUrlForWebsite(
  website: string | null | undefined,
  options?: { readonly fromApiUrl?: boolean },
): string | null {
  const trimmed = website?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    let host = url.host;
    if (options?.fromApiUrl && /^api\./i.test(url.hostname) && url.hostname.split(".").length > 2) {
      host = host.replace(/^api\./i, "");
    }
    return `${url.protocol}//${host}/favicon.ico`;
  } catch {
    return null;
  }
}

/** Logo shown for an instance: its own logo, else a known service's bundled logo, else a favicon. */
export function resolveProviderInstanceLogo(
  instance: Pick<ProviderInstanceConfig, "logoUrl" | "websiteUrl" | "config">,
): string | null {
  const own = sanitizeProviderLogoUrl(instance.logoUrl);
  if (own) return own;
  const config =
    instance.config !== null && typeof instance.config === "object"
      ? (instance.config as Readonly<Record<string, unknown>>)
      : null;
  const apiUrl =
    typeof config?.customProviderBaseUrl === "string" ? config.customProviderBaseUrl : null;
  const preset = customProviderPresetForUrl(apiUrl);
  if (preset?.logo) return preset.logo;
  const fromWebsite = faviconUrlForWebsite(instance.websiteUrl);
  if (fromWebsite) return fromWebsite;
  if (preset?.websiteUrl) return faviconUrlForWebsite(preset.websiteUrl);
  return apiUrl ? faviconUrlForWebsite(apiUrl, { fromApiUrl: true }) : null;
}

/**
 * What to try, in order, when a favicon does not load: the site's touch icon, then the parent
 * site's favicon (`docs.example.com` → `example.com`), then the icon a search engine found for it.
 */
export function providerLogoCandidates(url: string): ReadonlyArray<string> {
  if (!/^https?:\/\//i.test(url) || !/\/favicon\.ico$/i.test(url)) return [url];
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    const labels = host.split(".");
    const parent = labels.length > 2 ? labels.slice(-2).join(".") : null;
    return [
      url,
      `${parsed.protocol}//${parsed.host}/apple-touch-icon.png`,
      ...(parent ? [`https://${parent}/favicon.ico`] : []),
      `https://www.google.com/s2/favicons?domain=${encodeURIComponent(parent ?? host)}&sz=64`,
    ];
  } catch {
    return [url];
  }
}

/** True for a logo set by the user rather than an official ACP registry icon. */
export function isCustomProviderLogo(url: string | null | undefined): url is string {
  return (
    typeof url === "string" &&
    resolveOfficialAcpRegistryIconUrl(url) === null &&
    sanitizeProviderLogoUrl(url) !== null
  );
}
