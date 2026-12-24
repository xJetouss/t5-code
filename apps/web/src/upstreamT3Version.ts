// T5 Code: which T3 Code release this build is based on, and whether a newer stable one exists.

/** The newest T3 Code release merged into this build. The build reads it from Git's tags. */
export const T3_BASE_VERSION: string = import.meta.env.T3_BASE_VERSION || "0.1.17";

const LATEST_RELEASE_URL = "https://api.github.com/repos/pingdotgg/t3code/releases/latest";

export interface UpstreamT3Release {
  readonly version: string;
  readonly url: string;
}

function parts(version: string): number[] {
  return version
    .replace(/^v/i, "")
    .split(/[-+]/)[0]!
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
}

/** True when `candidate` is a higher x.y.z than `base`. Pre-release suffixes are ignored. */
export function isNewerVersion(candidate: string, base: string): boolean {
  const a = parts(candidate);
  const b = parts(base);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

/** Latest stable T3 Code release on GitHub, or null when it can't be reached. */
export async function fetchLatestT3Release(): Promise<UpstreamT3Release | null> {
  try {
    const response = await fetch(LATEST_RELEASE_URL, {
      headers: { accept: "application/vnd.github+json" },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { tag_name?: unknown; html_url?: unknown };
    if (typeof body.tag_name !== "string") return null;
    return {
      version: body.tag_name.replace(/^v/i, ""),
      url:
        typeof body.html_url === "string"
          ? body.html_url
          : "https://github.com/pingdotgg/t3code/releases",
    };
  } catch {
    return null;
  }
}
