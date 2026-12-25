// T5 Code: "Connect phone" may first have to restart the app with network access on. This note
// outlives that restart, so the pairing QR opens by itself afterwards.
const STORAGE_KEY = "t5:connect-phone-pairing-after-restart";
const MAX_AGE_MS = 5 * 60_000;

export function requestConnectPhoneAfterRestart(now = Date.now()) {
  localStorage.setItem(STORAGE_KEY, String(now));
}

export function clearConnectPhoneAfterRestart() {
  localStorage.removeItem(STORAGE_KEY);
}

/** Old notes do not count: a restart that never came must not pair a phone days later. */
export function isConnectPhoneAfterRestartRequested(now = Date.now()): boolean {
  const requestedAt = Number(localStorage.getItem(STORAGE_KEY) ?? Number.NaN);
  return requestedAt <= now && now - requestedAt < MAX_AGE_MS;
}

/** Lets phones on this network through the PC's firewall; "blocked" when the user declined. */
export async function openPhoneFirewall(): Promise<"open" | "blocked"> {
  const firewall = (window as { t5PhoneFirewall?: { open: () => Promise<"open" | "blocked"> } })
    .t5PhoneFirewall;
  // An older app, a browser or a failed check: the link is still worth showing.
  return (await firewall?.open().catch(() => "open" as const)) ?? "open";
}
