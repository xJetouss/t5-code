// oxlint-disable effecttsgo/node-builtin-import -- plain promise helper: reads ufw's files and asks polkit once.
// T5 Code: Windows asks on first listen whether others may connect; Linux with ufw (Omarchy, Ubuntu)
// silently drops the phone instead, which then waits until its timeout. "Connect phone" checks for
// that and asks, through the system's password dialog, to let the local network reach T5's port.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";

export type PhoneFirewallResult = "open" | "blocked";

export interface PhoneAddress {
  /** This PC's address with its prefix length, e.g. `192.168.1.5/24`. */
  readonly cidr: string;
  readonly port: number;
}

function coversPort(spec: string, port: number): boolean {
  return spec.split(",").some((part) => {
    if (part === "any") return true;
    const [from, to = from] = part.split(":").map(Number);
    return from !== undefined && to !== undefined && from <= port && port <= to;
  });
}

function coversAddress(spec: string, address: string): boolean {
  const [network, prefix = "32"] = spec.split("/");
  if (!network || !NodeNet.isIPv4(network)) return false;
  const list = new NodeNet.BlockList();
  list.addSubnet(network, Number(prefix), "ipv4");
  return list.check(address, "ipv4");
}

/** Whether ufw's saved rules (`/etc/ufw/user.rules`) let the local network reach the port. */
export function ufwAllows(rules: string, target: PhoneAddress): boolean {
  const own = target.cidr.split("/")[0] ?? "";
  for (const line of rules.split("\n")) {
    // A "### tuple ###" line: <action> <protocol> <port> <to> <source port> <from> <direction> [comment=…]
    const [action, protocol, port, to, , from, direction] =
      /^### tuple ### (.*)$/.exec(line)?.[1]?.split(" ") ?? [];
    if (!action || !protocol || !port || !to || !from || !direction?.startsWith("in")) continue;
    if (protocol !== "tcp" && protocol !== "any") continue;
    if (!coversPort(port, target.port) || !coversAddress(to, own)) continue;
    if (!coversAddress(from, own)) continue;
    // ufw applies the first rule that matches.
    return action === "allow" || action === "limit";
  }
  return false;
}

const read = (path: string) => NodeFSP.readFile(path, "utf8").catch(() => null);

async function isBlocked(target: PhoneAddress): Promise<boolean> {
  const [config, defaults, rules] = await Promise.all([
    read("/etc/ufw/ufw.conf"),
    read("/etc/default/ufw"),
    read("/etc/ufw/user.rules"),
  ]);
  if (!config || !/^ENABLED=yes/m.test(config)) return false;
  if (defaults && /^DEFAULT_INPUT_POLICY="?ACCEPT/m.test(defaults)) return false;
  // Unreadable rules tell nothing: do not ask for a password on every click.
  return rules !== null && !ufwAllows(rules, target);
}

/** Opens the port to the local network when ufw blocks it; asks for the password only then. */
export async function openFirewallForPhone(target: PhoneAddress): Promise<PhoneFirewallResult> {
  if (!(await isBlocked(target))) return "open";
  const rule = ["allow", "from", target.cidr, "to", "any", "port", String(target.port)];
  await new Promise<void>((resolve) => {
    NodeChildProcess.execFile(
      "pkexec",
      ["ufw", ...rule, "proto", "tcp", "comment", "T5 Code phone"],
      { timeout: 120_000 },
      () => resolve(),
    );
  });
  return (await isBlocked(target)) ? "blocked" : "open";
}
