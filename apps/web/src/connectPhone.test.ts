import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clearConnectPhoneAfterRestart,
  isConnectPhoneAfterRestartRequested,
  requestConnectPhoneAfterRestart,
} from "./connectPhone";

describe("connect phone after restart", () => {
  beforeEach(() => {
    const items = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
    });
  });

  it("holds for one restart and expires", () => {
    expect(isConnectPhoneAfterRestartRequested(1_000)).toBe(false);
    requestConnectPhoneAfterRestart(1_000);
    expect(isConnectPhoneAfterRestartRequested(60_000)).toBe(true);
    expect(isConnectPhoneAfterRestartRequested(1_000 + 5 * 60_000)).toBe(false);
    clearConnectPhoneAfterRestart();
    expect(isConnectPhoneAfterRestartRequested(60_000)).toBe(false);
  });
});
