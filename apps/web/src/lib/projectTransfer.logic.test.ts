import { describe, expect, it } from "vite-plus/test";

import { transferStep } from "./projectTransfer.logic";

const state = (
  fingerprint: string,
  baseline: { own: string; peer: string } | null = null,
  clean = false,
) => ({ fingerprint, baseline, parts: [{ clean }] });

describe("transferStep", () => {
  const source = (fingerprint: string) => state(fingerprint, { own: "s1", peer: "t1" });
  const target = (fingerprint: string) => state(fingerprint, { own: "t1", peer: "s1" });

  it("follows the side with new work since the last copy", () => {
    expect(transferStep(source("s1"), target("t1"))).toBe("current");
    expect(transferStep(source("s2"), target("t1"))).toBe("update");
    expect(transferStep(source("s1"), target("t2"))).toBe("newer-there");
    expect(transferStep(source("s2"), target("t2"))).toBe("diverged");
  });

  it("needs only one side to remember the last copy", () => {
    expect(transferStep(state("s2"), target("t1"))).toBe("update");
    expect(transferStep(source("s1"), state("t2"))).toBe("newer-there");
  });

  it("only moves an untouched copy forward when the two never met", () => {
    expect(transferStep(state("same"), state("same"))).toBe("current");
    expect(transferStep(state("s"), state("t", null, true))).toBe("forward");
    expect(transferStep(state("s"), state("t"))).toBe("diverged");
  });
});
