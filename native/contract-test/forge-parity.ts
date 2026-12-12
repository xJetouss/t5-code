// Parity test for git remote parsing and the source control host registry: the shared TS helpers
// and t5-forge get the same random remote URLs. Run after
// `cargo build --release -p t5-forge --example forge-probe`:
// `node native/contract-test/forge-parity.ts [--seed 1] [--count 4000]`
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const source = (file: string) => import(NodeURL.pathToFileURL(NodePath.join(repo, file)).href);
const Git = await source("packages/shared/src/git.ts");
const CloneUrl = await source("packages/shared/src/cloneUrl.ts");
const SourceControl = await source("packages/shared/src/sourceControl.ts");
const Definition = await source("packages/source-control-core/src/shared/definition.ts");
const Provider = await source("packages/source-control-core/src/server/SourceControlProvider.ts");
const { builtInSourceControlDefinitions: registry } = await source(
  "packages/source-control-definitions/src/registry.ts",
);

const option = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const SEED = option("--seed", 1);
const COUNT = option("--count", 4000);
let state = SEED * 2654435761;
const random = () => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return state / 2147483648;
};
const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
const chance = (p: number) => random() < p;

const HOSTS = [
  "github.com",
  "GitHub.com",
  "gitlab.com",
  "altssh.gitlab.com",
  "bitbucket.org",
  "ssh.bitbucket.org",
  "altssh.bitbucket.org",
  "codeberg.org",
  "git.cafe",
  "staging.git.cafe",
  "source.tanstack.com",
  "origin.cursor.com",
  "dev.azure.com",
  "ssh.dev.azure.com",
  "org.visualstudio.com",
  "vs-ssh.visualstudio.com",
  "acme.ghe.com",
  "github.acme.io",
  "gitea.example.org",
  "forgejo.x",
  "gitlab.corp.net",
  "bitbucket.corp",
  "example.org",
  "h",
  "host.local:8443",
  "[::1]",
  "127.0.0.1",
  "xn--bcher-kva.example",
  "bücher.example",
  "github",
];
const SEGMENTS = [
  "Owner",
  "repo",
  "Repo.git",
  "a b",
  "a%20(b)",
  "%C3%84x",
  "%zz",
  "@TanStack",
  "%40org",
  "v3",
  "_git",
  "DefaultCollection",
  "proj",
  "x.git",
  "-dash",
  "ü",
  "a:b",
  "",
  "..",
  ".",
  "name.GIT",
];
const USERS = ["", "git@", "user@", "me:secret@", "tok@", "a@b@", "-x@"];

const path = () =>
  Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(SEGMENTS)).join(
    chance(0.1) ? "//" : "/",
  );
const remote = (): string => {
  const host = pick(HOSTS);
  const tail = `${path()}${chance(0.2) ? "/" : ""}${chance(0.1) ? pick(["?x=1", "#f", "?a#b"]) : ""}`;
  const form = pick([
    () =>
      `${pick(["https", "http", "HTTPS", "ssh", "git", "git+ssh", "ssh+git", "file", "foo"])}://${pick(USERS)}${host}/${tail}`,
    () => `${pick(USERS.filter(Boolean))}${host}:${chance(0.2) ? "/" : ""}${tail}`,
    () => `${host}:${tail}`,
    () => `${host}::${tail}`,
    () => `${pick(["git", "ext", "persistent-https"])}::https://${pick(USERS)}${host}/${tail}`,
    () => pick(["C:\\repo\\x", "c:/r/x", "../other", "/abs/path", "file:///x/y", ".", ""]),
    () =>
      `${pick([" ", "\t", "\u00a0", ""])}https://${host}/${tail}${pick([" ", "\n", "", "\ufeff"])}`,
    () => pick(SEGMENTS) + pick([":", "/", "@", ""]) + pick(SEGMENTS),
  ]);
  return form();
};

const nodeAnswer = (input: string) => {
  const host = Definition.parseGitRemoteHost(input);
  return {
    canonicalPath: Git.canonicalRepositoryPath(input),
    repository: Git.parseGitRemoteRepository(input),
    repositoryKeepGit: Git.parseGitRemoteRepository(input, { keepGitSuffix: true }),
    normalized: Git.normalizeGitRemoteUrl(input),
    withoutCredentials: CloneUrl.withoutRemoteUrlCredentials(input),
    userlessScpHost: SourceControl.userlessScpRemoteHost(input),
    isSsh: SourceControl.isSshRemoteUrl(input),
    host:
      host === null
        ? null
        : { remoteUrl: host.remoteUrl, host: host.host, hostname: host.hostname },
    repositoryPath: Provider.repositoryPathFromRemoteUrl(input),
    recognized: registry.recognizeRemote(input)?.kind ?? null,
    key: registry.repositoryKeyFromRemote(input),
    publicHost: registry.findByPublicHost(input)?.kind ?? null,
  };
};

const inputs = Array.from({ length: COUNT }, remote).concat(HOSTS);
const probe = NodePath.join(repo, "native/target/release/examples/forge-probe.exe");
const output = NodeChildProcess.execFileSync(probe, {
  input: inputs.map((input) => JSON.stringify(input)).join("\n") + "\n",
  maxBuffer: 1 << 28,
}).toString();
const rust = output
  .trimEnd()
  .split("\n")
  .map((line) => JSON.parse(line));

let same = 0;
const fields = new Map<string, number>();
inputs.forEach((input, index) => {
  let node: unknown;
  try {
    node = nodeAnswer(input);
  } catch (error) {
    node = { threw: String(error) };
  }
  const left = node as Record<string, unknown>;
  const right = rust[index] as Record<string, unknown>;
  const differing = Object.keys(left).filter(
    (key) => JSON.stringify(left[key]) !== JSON.stringify(right?.[key]),
  );
  if (differing.length === 0) {
    same += 1;
    return;
  }
  for (const key of differing) {
    const seen = fields.get(key) ?? 0;
    fields.set(key, seen + 1);
    if (seen < 3) {
      console.log(
        `${JSON.stringify(input)} ${key}:\n  node ${JSON.stringify(left[key])}\n  rust ${JSON.stringify(right?.[key])}`,
      );
    }
  }
});
console.log(
  `${same} of ${inputs.length} remotes match${fields.size ? `; differing: ${[...fields].map(([k, n]) => `${k} ${n}`).join(", ")}` : ""}`,
);
if (same !== inputs.length) process.exitCode = 1;
