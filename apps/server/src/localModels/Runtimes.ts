// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- Local model runtimes are plain Node: files, processes, HTTP and timers outside Effect.
// T5 Code: one-click installs of the other local runtimes. T5 picks the right build for this PC
// from each project's GitHub release: Strata, Magnitude, Ollama and Jan through their own Windows
// installers (which show their own setup), Basalt as a folder next to T5 Engine, only on the
// NVIDIA Blackwell GPUs it supports.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { LocalHardware } from "@t3tools/contracts";

import { ensureLocalService } from "@t3tools/provider-opencode/server/localServices";

import { type DownloadProgress, downloadFile, t5Root } from "./T5Engine.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Windows installers only run on Windows.
const IS_WINDOWS = NodeOS.platform() === "win32";

interface Asset {
  readonly name: string;
  readonly browser_download_url: string;
}

async function newestAsset(repo: string, pattern: RegExp): Promise<Asset> {
  const releases = (await (
    await fetch(`https://api.github.com/repos/${repo}/releases?per_page=10`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "t5-code" },
    })
  ).json()) as unknown;
  const list = Array.isArray(releases)
    ? (releases as ReadonlyArray<{ draft?: boolean; assets?: ReadonlyArray<Asset> }>)
    : [];
  for (const release of list) {
    if (release.draft) continue;
    const asset = (release.assets ?? []).find((candidate) => pattern.test(candidate.name));
    if (asset) return asset;
  }
  throw new Error(`No Windows build was found in ${repo}'s recent releases.`);
}

const INSTALLERS: Record<string, { readonly repo: string; readonly asset: RegExp }> = {
  strata: { repo: "Niko1221/Strata", asset: /^Strata-[\d.]+-windows-x64-setup\.exe$/i },
  magnitude: { repo: "magnitudedev/magnitude", asset: /^magnitude-desktop-windows-x64-.*\.exe$/i },
  ollama: { repo: "ollama/ollama", asset: /^OllamaSetup\.exe$/i },
  jan: { repo: "janhq/jan", asset: /x64.*\.exe$|\.exe$/i },
};

/** Whether {@link installRuntime} can install this runtime here. */
export function canInstallRuntime(id: string): boolean {
  return IS_WINDOWS && (id === "basalt" || Object.hasOwn(INSTALLERS, id));
}

/** Basalt runs only on NVIDIA Blackwell (RTX 50 series, RTX PRO Blackwell, GB10). */
function isBlackwell(gpuName: string | null): boolean {
  return /rtx\s*50\d0|rtx\s*pro\s*\d{4}\s*blackwell|blackwell|gb10|b200|b100/i.test(gpuName ?? "");
}

export const basaltDir = () => NodePath.join(t5Root(), "basalt");

export async function installRuntime(
  id: string,
  hardware: LocalHardware,
  progress: DownloadProgress,
): Promise<void> {
  if (!IS_WINDOWS) throw new Error("Install it with its own installer for your system.");
  const downloads = NodePath.join(t5Root(), "downloads");
  if (id === "basalt") {
    if (!isBlackwell(hardware.gpuName)) {
      throw new Error(
        `Basalt needs an NVIDIA Blackwell GPU (RTX 50 series); this PC has ${hardware.gpuName ?? "no NVIDIA GPU"}. T5 Engine brings Basalt's speed-ups (drafting, 8-bit KV cache, experts in RAM) to this PC instead.`,
      );
    }
    progress(0, "Finding the newest Basalt release…");
    const asset = await newestAsset("jesdga95/basalt", /^basalt-v[\d.]+-windows-x64\.zip$/i);
    const zip = NodePath.join(downloads, asset.name);
    await downloadFile(asset.browser_download_url, zip, progress, asset.name);
    progress(99, "Unpacking Basalt…");
    NodeFS.mkdirSync(basaltDir(), { recursive: true });
    const systemTar = NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    const unpack = NodeChildProcess.spawnSync(systemTar, ["-xf", zip, "-C", basaltDir()], {
      windowsHide: true,
      encoding: "utf8",
    });
    if (unpack.status !== 0) throw new Error(`Unpacking failed: ${unpack.stderr}`);
    NodeFS.rmSync(zip, { force: true });
    // Basalt's server is Python; uv makes its environment from the pinned lock file.
    const folder = NodeFS.readdirSync(basaltDir()).find((name) => name.startsWith("basalt-v"));
    if (folder) {
      progress(99, "Setting up Basalt's Python environment…");
      NodeChildProcess.spawnSync("uv", ["sync"], {
        cwd: NodePath.join(basaltDir(), folder),
        windowsHide: true,
        encoding: "utf8",
      });
    }
    return;
  }
  const spec = INSTALLERS[id];
  if (!spec) throw new Error("T5 cannot install this runtime; use its website.");
  progress(0, "Finding the right build for this PC…");
  const asset = await newestAsset(spec.repo, spec.asset);
  const file = NodePath.join(downloads, asset.name);
  await downloadFile(asset.browser_download_url, file, progress, asset.name);
  progress(100, `Opening the ${asset.name} installer…`);
  // The installer shows its own window; T5 picks the runtime up once it runs.
  NodeChildProcess.spawn(file, [], { detached: true, stdio: "ignore", windowsHide: false }).unref();
}

// ── Starting a runtime when a chat needs it ──────────────────────────────────────────────────

async function answers(origin: string): Promise<boolean> {
  try {
    const reply = await fetch(`${origin}/v1/models`, { signal: AbortSignal.timeout(1500) });
    return reply.status < 500;
  } catch {
    return false;
  }
}

/** The runtime's own program in its install folders (two levels deep), by name. */
function findProgram(paths: ReadonlyArray<string>, pattern: RegExp): string | undefined {
  const look = (dir: string, depth: number): string | undefined => {
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (entry.isFile() && pattern.test(entry.name)) return NodePath.join(dir, entry.name);
    }
    if (depth === 0) return undefined;
    for (const entry of entries) {
      if (!entry.isDirectory() || /^(node_modules|resources|locales)$/i.test(entry.name)) continue;
      const found = look(NodePath.join(dir, entry.name), depth - 1);
      if (found) return found;
    }
    return undefined;
  };
  for (const path of paths) {
    if (NodeFS.statSync(path, { throwIfNoEntry: false })?.isFile() && pattern.test(path))
      return path;
    const found = look(path, 2);
    if (found) return found;
  }
  return undefined;
}

const PROGRAMS: Readonly<Record<string, RegExp>> = {
  jan: /^jan\.exe$/i,
  strata: /^strata(-server)?\.exe$/i,
  magnitude: /^magnitude\.exe$/i,
};

/**
 * Strata's own launcher writes a run-<model>.bat per installed model; the newest one is the
 * model last set up. T5 runs the command inside it directly: hidden, without opening a browser.
 */
function strataRunScript(
  installPaths: ReadonlyArray<string>,
):
  | { readonly program: string; readonly args: ReadonlyArray<string>; readonly cwd: string }
  | undefined {
  const scripts = installPaths.flatMap((dir) => {
    try {
      return NodeFS.readdirSync(dir)
        .filter((name) => /^run-.*\.bat$/i.test(name))
        .map((name) => NodePath.join(dir, name));
    } catch {
      return [];
    }
  });
  const newest = scripts
    .map((path) => ({ path, time: NodeFS.statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .toSorted((a, b) => b.time - a.time)[0];
  if (!newest) return undefined;
  const lines = NodeFS.readFileSync(newest.path, "utf8").split(/\r?\n/);
  const cwd = lines
    .map((line) => /^\s*cd\s+\/d\s+"([^"]+)"/i.exec(line)?.[1])
    .find((dir) => dir !== undefined);
  const command = lines.find((line) => /^\s*"[^"]+\.exe"/i.test(line));
  if (!command) return undefined;
  const parts = [...command.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? "");
  const [program, ...args] = parts;
  if (!program || !NodeFS.existsSync(program)) return undefined;
  return {
    program,
    args: args.filter((arg) => arg !== "--open"),
    cwd: cwd ?? NodePath.dirname(program),
  };
}

/** Model names Strata has set up, from the configs its launcher keeps next to the run scripts. */
export function strataModelNames(installPaths: ReadonlyArray<string>): ReadonlyArray<string> {
  return installPaths.flatMap((dir) => {
    try {
      return NodeFS.readdirSync(dir)
        .filter((name) => /^strata-.*\.json$/i.test(name))
        .flatMap((name) => {
          try {
            const config = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8")) as {
              model_name?: unknown;
            };
            return typeof config.model_name === "string" ? [config.model_name] : [];
          } catch {
            return [];
          }
        });
    } catch {
      return [];
    }
  });
}

const launching = new Map<string, Promise<boolean>>();
/** When each runtime last answered: within 30 s it is not asked again. */
const answeredAt = new Map<string, number>();

/**
 * Makes sure the runtime behind T5 Engine answers: Ollama and LM Studio start in the background
 * as for their providers; Jan, Strata and Magnitude start their own program, hidden, and T5 waits
 * up to a minute for their server. True when it answers.
 */
export function launchRuntime(
  id: string,
  origin: string,
  installPaths: ReadonlyArray<string>,
): Promise<boolean> {
  if (Date.now() - (answeredAt.get(origin) ?? 0) < 30_000) return Promise.resolve(true);
  const pending = launching.get(id);
  if (pending) return pending;
  const run = (async () => {
    if (await answers(origin)) return true;
    if (id === "ollama" || id === "lmstudio" || id === "bionic")
      return ensureLocalService(`${origin}/v1`);
    const pattern = PROGRAMS[id];
    const script = id === "strata" ? strataRunScript(installPaths) : undefined;
    const program = script?.program ?? (pattern ? findProgram(installPaths, pattern) : undefined);
    if (!program) return false;
    try {
      const child = NodeChildProcess.spawn(program, script?.args ?? [], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        cwd: script?.cwd ?? NodePath.dirname(program),
      });
      child.on("error", () => undefined);
      child.unref();
    } catch {
      return false;
    }
    // Strata streams its experts in for a minute or more before its server answers.
    const patience = id === "strata" ? 240_000 : 60_000;
    for (let waited = 0; waited < patience; waited += 1000) {
      if (await answers(origin)) return true;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return false;
  })()
    .then((up) => {
      if (up) answeredAt.set(origin, Date.now());
      return up;
    })
    .finally(() => launching.delete(id));
  launching.set(id, run);
  return run;
}
