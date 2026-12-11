// Parity test for direct endpoints and host classification: Node's resolveBoundEndpoints and
// hostClassification against t5_shell::network on random hosts and interface maps.
// Run after `cargo build --release -p t5-shell`:
// `node native/contract-test/endpoints-parity.ts [--seed 1] [--count 3000]`
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const source = (file: string) => import(NodeURL.pathToFileURL(NodePath.join(repo, file)).href);
const Hosts = await source("packages/shared/src/hostClassification.ts");
const { isPrivateNetworkAddress } = await source("apps/server/src/startupAccess.ts");
const { resolveBoundEndpoints } = await source("apps/server/src/environment/DirectEndpoints.ts");

const option = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const SEED = option("--seed", 1);
const COUNT = option("--count", 3000);
let state = SEED * 2654435761;
const random = () => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return state / 2147483648;
};
const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
const chance = (p: number) => random() < p;

const HOSTS = [
  "192.168.1.5",
  "10.0.0.1",
  "172.16.4.4",
  "172.32.0.1",
  "100.64.1.2",
  "8.8.8.8",
  "169.254.3.4",
  "127.0.0.1",
  "127.9.9.9",
  "0.0.0.0",
  "::",
  "[::]",
  "::1",
  "[::1]",
  "fd7a:115c:a1e0::1",
  "fd7a:115c:a1e1::1",
  "FD7A:115C:A1E0:AB12::9",
  "fe80::1",
  "fe80::1%eth0",
  "fc00::1",
  "2001:db8::1",
  "::ffff:192.168.1.1",
  "::FFFF:10.1.1.1",
  "::ffff:c0a8:0101",
  "box.ts.net",
  "box.ts.net.",
  "printer.local",
  "home.arpa",
  "a.home.arpa",
  "intranet",
  "x.localhost",
  "example.com",
  "localhost",
  "LOCALHOST.",
  "",
  "1.2.3",
  "01.2.3.4",
  "1..2.3",
  "0x7f.0.0.1",
  " 10.0.0.1",
  "1e1.0.0.1",
  "192.168.1.1.",
  "198.18.0.1",
  "1:2:3:4:5:6:7:8",
  "1::2::3",
  "1:2:3:4:5:6:7::",
  "::1.2.3.4",
  "g::1",
  "12345::1",
  "[fe80::1]",
  "Infinity.0.0.1",
];
const ADDRESSES = HOSTS.filter((host) => NodeNet.isIP(host.replace(/%.*/, "")) !== 0);
const NAMES = [
  "Ethernet",
  "Wi-Fi",
  "eth0",
  "wlan0",
  "en0",
  "docker0",
  "br-abc",
  "veth1",
  "vEthernet (WSL)",
  "bridge100",
  "bridge10",
  "bridge1000",
  "ve-box",
  "vb-x",
  "tailscale0",
  "Tailscale",
  "utun4",
  "lo",
  "0",
  "10",
  "007",
  "br0",
  "vmbr0",
  "kube-ipvs0",
  "TAILSCALE",
];
const entry = () => ({
  address: pick(ADDRESSES),
  family: chance(0.9) ? (NodeNet.isIPv6(pick(ADDRESSES)) ? "IPv6" : "IPv4") : "IPv6",
  internal: chance(0.1),
  mac: pick(["00:11:22:33:44:55", "0a:00:27:00:00:01", "00:50:56:C0:00:08", "00:50:56:c1:00:01"]),
  netmask: "255.255.255.0",
  cidr: null,
});
const fixFamily = (item: ReturnType<typeof entry>) => ({
  ...item,
  family: chance(0.9) ? (NodeNet.isIPv6(item.address) ? "IPv6" : "IPv4") : item.family,
});
const cases = Array.from({ length: COUNT }, () => {
  if (chance(0.4)) return { op: "classify", host: pick(HOSTS) };
  const interfaces: Record<string, unknown[]> = {};
  for (let index = 0; index < Math.floor(random() * 5); index++)
    interfaces[pick(NAMES)] = Array.from({ length: Math.floor(random() * 3) }, () =>
      fixFamily(entry()),
    );
  return {
    op: "endpoints",
    platform: pick(["win32", "linux", "darwin"]),
    host: chance(0.1) ? undefined : pick(HOSTS),
    port: pick([3773, 80, 65535]),
    interfaces,
    onCloudVm: chance(0.2),
    isolated: chance(0.2) ? [pick(NAMES)] : [],
  };
});
const nodeAnswer = (input: any) =>
  input.op === "classify"
    ? {
        privateHost: Hosts.isPrivateNetworkHost(input.host),
        tailnet: Hosts.isTailnetHost(input.host),
        loopback: Hosts.isLocalLoopbackHost(input.host),
        privateAddress: isPrivateNetworkAddress(input.host),
        ipv4: NodeNet.isIPv4(input.host),
        ipv6: NodeNet.isIPv6(input.host),
      }
    : resolveBoundEndpoints({
        platform: input.platform,
        host: input.host,
        port: input.port,
        interfaces: input.interfaces,
        onCloudVm: input.onCloudVm,
        isolatedBridges: new Set(input.isolated),
      });

const exe = NodePath.join(
  repo,
  "native/target/release",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
  process.platform === "win32" ? "t5-shell-check.exe" : "t5-shell-check",
);
const rust = NodeChildProcess.spawnSync(exe, [], {
  input: cases.map((input) => JSON.stringify(input)).join("\n") + "\n",
  encoding: "utf8",
});
const answers = rust.stdout.trim().split("\n");
let same = 0;
let advertised = 0;
const failures: string[] = [];
for (const [index, input] of cases.entries()) {
  const answer = nodeAnswer(input);
  if (Array.isArray(answer) && answer.length > 0) advertised++;
  const expected = JSON.stringify(answer);
  if (expected === answers[index]) same++;
  else if (failures.length < 5)
    failures.push(
      `${JSON.stringify(input).slice(0, 600)}\n  node: ${expected}\n  rust: ${answers[index]}`,
    );
}
console.log(`endpoints: ${same}/${COUNT} same (${advertised} advertised something)`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
