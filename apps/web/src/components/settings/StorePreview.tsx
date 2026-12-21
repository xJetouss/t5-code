// T5 Code: the preview image on top of each connector and skill card. A GitHub project shows its
// social preview image; anything else gets a banner in its category's colour with its logo.
import { useState, type ComponentType } from "react";

import { cn } from "~/lib/utils";
import { monogramLogo, skillLogo } from "./skillLogo";

type IconComponent = ComponentType<{ className?: string }>;

/** `owner/repo` from a GitHub URL, or null. */
export function githubRepoOf(url: string | undefined): string | null {
  if (!url) return null;
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)/i.exec(url);
  return match ? `${match[1]}/${match[2]?.replace(/\.git$/, "")}` : null;
}

const TONES = [
  "from-amber-500/20 to-orange-500/5",
  "from-emerald-600/20 to-lime-500/5",
  "from-sky-600/20 to-slate-500/5",
  "from-rose-500/20 to-orange-400/5",
  "from-stone-500/25 to-amber-500/5",
  "from-teal-600/20 to-emerald-500/5",
] as const;

function toneOf(key: string): string {
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return TONES[Math.abs(hash) % TONES.length] ?? TONES[0];
}

export function StorePreview(props: {
  /** Colours the generated banner; the category, so a category looks alike. */
  readonly toneKey: string;
  /** `owner/repo` on GitHub: its social preview image is used. */
  readonly repo?: string | null | undefined;
  readonly fallback: IconComponent;
  readonly className?: string;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const Fallback = props.fallback;
  if (props.repo && !imageFailed) {
    return (
      <div className={cn("aspect-[12/5] w-full overflow-hidden bg-muted", props.className)}>
        <img
          src={`https://opengraph.githubassets.com/t5/${props.repo}`}
          alt=""
          className="size-full object-cover object-top"
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setImageFailed(true)}
        />
      </div>
    );
  }
  return (
    <div
      aria-hidden
      className={cn(
        "relative aspect-[12/5] w-full overflow-hidden bg-linear-to-br",
        toneOf(props.toneKey),
        props.className,
      )}
    >
      <Fallback className="absolute -right-3 -bottom-4 size-24 text-foreground/10" />
    </div>
  );
}

/** An item's icon: `src`, else a brand icon from its name, else (or when an image fails) a monogram. */
function useStoreIcon(props: StoreIconProps) {
  const [failed, setFailed] = useState<string | null>(null);
  const preferred = props.src || skillLogo(props.name, props.description);
  const src = failed === preferred ? monogramLogo(props.name) : preferred;
  return {
    src,
    monogram: src.startsWith("data:"),
    onError: () => setFailed(preferred),
  };
}

interface StoreIconProps {
  readonly name: string;
  readonly description?: string | undefined;
  readonly src?: string | null | undefined;
}

/** The logo under a card's preview banner. */
export function StoreLogoTile(props: StoreIconProps) {
  const icon = useStoreIcon(props);
  return (
    <span
      className={cn(
        "mt-3 flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg",
        !icon.monogram && "bg-white p-1.5",
      )}
    >
      <img
        src={icon.src}
        alt=""
        className="size-full rounded-md"
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={icon.onError}
      />
    </span>
  );
}

/** A list row's icon, the same choice as a card's. */
export function StoreItemIcon(props: StoreIconProps) {
  const icon = useStoreIcon(props);
  return (
    <span
      className={cn(
        "flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg",
        !icon.monogram && "border bg-white p-1.5",
      )}
    >
      <img
        src={icon.src}
        alt=""
        className="size-full rounded-md"
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={icon.onError}
      />
    </span>
  );
}
