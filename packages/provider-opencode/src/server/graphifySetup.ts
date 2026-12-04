// @effect-diagnostics globalDate:off nodeBuiltinImport:off
// T5 Code: every agent gets the graphify skill. On start-up T5 makes sure the graphify CLI is
// installed (with uv or pipx when it is missing) and runs `graphify install` for each agent
// platform once. Graphify answers code questions from a prebuilt graph, which saves tokens.
// Set T5_GRAPHIFY_SETUP=0 to turn this off.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const home = NodeOS.homedir();
const PLATFORMS = ["claude", "codex", "opencode", "agents"] as const;
const MARKER = NodePath.join(
  process.env.T3CODE_HOME?.trim() || NodePath.join(home, ".t3-fork"),
  "caches",
  "graphify-setup.json",
);

function run(file: string, args: ReadonlyArray<string>, timeoutMs = 180_000): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      NodeChildProcess.execFile(
        file,
        [...args],
        { timeout: timeoutMs, windowsHide: true },
        (error) => resolve(error === null),
      );
    } catch {
      resolve(false);
    }
  });
}

function onPath(name: string): string | undefined {
  const dirs = (process.env.PATH ?? "").split(NodePath.delimiter).filter(Boolean);
  for (const dir of [...dirs, NodePath.join(home, ".local", "bin")]) {
    for (const file of [`${name}.exe`, name]) {
      const candidate = NodePath.join(dir, file);
      if (NodeFS.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

async function ensureCli(): Promise<string | undefined> {
  const found = onPath("graphify");
  if (found) return found;
  // The PyPI package is `graphifyy`; it installs the `graphify` command.
  const uv = onPath("uv");
  if (uv && (await run(uv, ["tool", "install", "graphifyy"]))) return onPath("graphify");
  const pipx = onPath("pipx");
  if (pipx && (await run(pipx, ["install", "graphifyy"]))) return onPath("graphify");
  return undefined;
}

function readMarker(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(MARKER, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

let started = false;

/** Runs once per server start, in the background. */
export function ensureGraphifySetup(): void {
  if (started || process.env.T5_GRAPHIFY_SETUP === "0") return;
  started = true;
  void (async () => {
    const done = readMarker();
    if (PLATFORMS.every((platform) => done[platform])) return;
    const cli = await ensureCli();
    if (!cli) return;
    for (const platform of PLATFORMS) {
      if (done[platform]) continue;
      if (await run(cli, ["install", "--platform", platform], 60_000)) {
        done[platform] = new Date().toISOString();
      }
    }
    try {
      NodeFS.mkdirSync(NodePath.dirname(MARKER), { recursive: true });
      NodeFS.writeFileSync(MARKER, JSON.stringify(done, null, 2));
    } catch {
      // Tried again on the next start.
    }
  })();
}
