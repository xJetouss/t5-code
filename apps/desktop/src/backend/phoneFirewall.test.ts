import { describe, expect, it } from "@effect/vitest";

import { ufwAllows } from "./phoneFirewall.ts";

const target = { cidr: "192.168.178.145/24", port: 3773 };
const rule = (tuple: string) => `*filter\n### tuple ### ${tuple}\n-A ufw-user-input -j ACCEPT\n`;

describe("ufwAllows", () => {
  it("sees that unrelated rules leave the port closed", () => {
    expect(ufwAllows("", target)).toBe(false);
    expect(ufwAllows(rule("allow tcp 53317 0.0.0.0/0 any 0.0.0.0/0 in"), target)).toBe(false);
    expect(ufwAllows(rule("allow udp 3773 0.0.0.0/0 any 0.0.0.0/0 in"), target)).toBe(false);
    expect(ufwAllows(rule("allow tcp 3773 0.0.0.0/0 any 10.0.0.0/8 in"), target)).toBe(false);
  });

  it("accepts a rule for the network, everyone, a port range or any protocol", () => {
    for (const tuple of [
      "allow tcp 3773 0.0.0.0/0 any 192.168.178.0/24 in comment=5435",
      "allow tcp 3773 0.0.0.0/0 any 0.0.0.0/0 in",
      "allow tcp 3000:4000 0.0.0.0/0 any 192.168.0.0/16 in",
      "limit any any 0.0.0.0/0 any 192.168.178.0/24 in_wlp2s0",
    ]) {
      expect(ufwAllows(rule(tuple), target)).toBe(true);
    }
  });

  it("follows the first matching rule", () => {
    const deny = rule("deny tcp 3773 0.0.0.0/0 any 0.0.0.0/0 in");
    const allow = rule("allow tcp 3773 0.0.0.0/0 any 0.0.0.0/0 in");
    expect(ufwAllows(deny + allow, target)).toBe(false);
  });
});
