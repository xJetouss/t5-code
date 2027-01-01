import type { DesktopThemeSnapshot } from "@t3tools/contracts/settings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { getThemeColorsForMode } from "@t3tools/shared/themeFile";

import { isElectron } from "../env";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { serverEnvironment, themeServerSettingsAtom } from "../state/server";
import {
  getThemeDefinition,
  resolveDesktopTheme,
  resolveThemeHalf,
  subscribeToCustomThemes,
  type ThemeAppearance,
} from "../themePalette";
import {
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "./useSettings";
import { getThemeSnapshot, subscribeRenderedAppearance } from "./useTheme";

const SHARE_DELAY_MS = 800;

/** The desktop's theme as colours; the stock theme sends none, since native apps ship it. */
function desktopThemeSnapshot(): DesktopThemeSnapshot {
  const snapshot = getThemeSnapshot();
  const { thinkingAnimation, thinkingWords } = getClientSettings();
  const shared: { -readonly [K in keyof DesktopThemeSnapshot]: DesktopThemeSnapshot[K] } = {
    appearance: resolveDesktopTheme(
      snapshot.theme,
      snapshot.followSystem,
      snapshot.appearanceMode,
      snapshot.themeHalves,
    ),
    thinkingAnimation,
    thinkingWords,
  };
  for (const appearance of ["light", "dark"] as const satisfies ReadonlyArray<ThemeAppearance>) {
    const definition = getThemeDefinition(
      resolveThemeHalf(snapshot.theme, snapshot.themeHalves, appearance),
    );
    if (definition === null) continue;
    shared.themeId ??= definition.id;
    const colors = getThemeColorsForMode(definition, appearance);
    if (colors !== null) shared[appearance] = { ...colors };
  }
  return shared;
}

function canonical(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
}

/** Key order differs after the server's round trip; comparing it raw would write forever. */
function sameSnapshot(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left ?? {})) === JSON.stringify(canonical(right ?? {}));
}

/**
 * The desktop app tells its own server which theme it shows, so the phone app can paint the same
 * colours. Only the desktop shares: browsers would fight over the one slot.
 */
export function startDesktopThemeSharing(): () => void {
  if (!isElectron) return () => {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sending = false;
  const share = () => {
    timer = null;
    const environmentId = appAtomRegistry.get(localEnvironmentIdAtom);
    if (environmentId === null || sending || !isClientSettingsHydrated()) return;
    const next = desktopThemeSnapshot();
    if (sameSnapshot(appAtomRegistry.get(themeServerSettingsAtom).desktopTheme, next)) return;
    sending = true;
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: { desktopTheme: next } } },
      { reportFailure: false },
    ).finally(() => {
      sending = false;
    });
  };
  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(share, SHARE_DELAY_MS);
  };
  const unsubscribes = [
    subscribeRenderedAppearance(schedule),
    subscribeToCustomThemes(schedule),
    subscribeClientSettings(schedule),
    subscribeClientSettingsHydration(schedule),
    appAtomRegistry.subscribe(localEnvironmentIdAtom, schedule),
    // A restarted server, or a backup import, may hold another snapshot.
    appAtomRegistry.subscribe(themeServerSettingsAtom, schedule),
  ];
  schedule();
  return () => {
    if (timer !== null) clearTimeout(timer);
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
