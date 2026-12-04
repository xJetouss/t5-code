// @effect-diagnostics globalDate:off globalTimers:off nodeBuiltinImport:off
// T5 Code: local model servers (FreeLLMAPI, Ollama, LM Studio / Bionic) start on their own when a
// custom provider needs them, so nobody has to open them first. Only these known programs, from
// their usual install folders, are ever started.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

interface Launcher {
  readonly name: string;
  readonly port: number;
  /** Candidate commands, first existing one wins. */
  readonly commands: () => ReadonlyArray<{ readonly file: string; readonly args: string[] }>;
}

const home = NodeOS.homedir();
const localAppData = process.env.LOCALAPPDATA ?? NodePath.join(home, "AppData", "Local");
const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";

function freeLlmPort(): number {
  try {
    const appData = process.env.APPDATA ?? NodePath.join(home, "AppData", "Roaming");
    const parsed: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(appData, "FreeLLMAPI", "config.json"), "utf8"),
    );
    const port =
      parsed && typeof parsed === "object" ? (parsed as { port?: unknown }).port : undefined;
    return typeof port === "number" && port > 0 ? port : 31415;
  } catch {
    return 31415;
  }
}

const LAUNCHERS: ReadonlyArray<Launcher> = [
  {
    name: "FreeLLMAPI",
    port: freeLlmPort(),
    commands: () => [
      {
        file: NodePath.join(localAppData, "Programs", "freellmapi-desktop", "FreeLLMAPI.exe"),
        args: [],
      },
    ],
  },
  {
    name: "Ollama",
    port: 11434,
    commands: () => [
      { file: NodePath.join(localAppData, "Programs", "Ollama", "ollama.exe"), args: ["serve"] },
      { file: NodePath.join(programFiles, "Ollama", "ollama.exe"), args: ["serve"] },
      { file: "/usr/local/bin/ollama", args: ["serve"] },
      { file: "/opt/homebrew/bin/ollama", args: ["serve"] },
    ],
  },
  {
    name: "LM Studio",
    port: 1234,
    commands: () => [
      // `lms server start` brings up the headless server without opening a window.
      { file: NodePath.join(home, ".lmstudio", "bin", "lms.exe"), args: ["server", "start"] },
      { file: NodePath.join(home, ".lmstudio", "bin", "lms"), args: ["server", "start"] },
      { file: NodePath.join(localAppData, "Programs", "Bionic", "Bionic.exe"), args: [] },
      { file: NodePath.join(localAppData, "Programs", "LM Studio", "LM Studio.exe"), args: [] },
      { file: NodePath.join(programFiles, "LM Studio", "LM Studio.exe"), args: [] },
    ],
  },
];

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function portOpen(port: number, host = "127.0.0.1", timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = NodeNet.connect({ port, host });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

const starting = new Map<number, Promise<boolean>>();

/** The launcher for a local API URL, or undefined for remote or unknown servers. */
function launcherFor(baseUrl: string): Launcher | undefined {
  try {
    const url = new URL(baseUrl);
    if (!LOOPBACK.has(url.hostname)) return undefined;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return LAUNCHERS.find((launcher) => launcher.port === port);
  } catch {
    return undefined;
  }
}

async function start(launcher: Launcher): Promise<boolean> {
  const command = launcher.commands().find((candidate) => NodeFS.existsSync(candidate.file));
  if (!command) return false;
  try {
    const child = NodeChildProcess.spawn(command.file, command.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    return false;
  }
  // Desktop apps take a few seconds to bring their server up.
  for (let waited = 0; waited < 45_000; waited += 750) {
    if (await portOpen(launcher.port)) return true;
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  return false;
}

/**
 * Makes sure a local model server is running: starts FreeLLMAPI, Ollama or LM Studio when its
 * port is closed. Returns true when the server answers (or the URL is not a known local one).
 */
export async function ensureLocalService(baseUrl: string): Promise<boolean> {
  const launcher = launcherFor(baseUrl);
  if (!launcher) return true;
  if (await portOpen(launcher.port)) return true;
  let pending = starting.get(launcher.port);
  if (!pending) {
    pending = start(launcher).finally(() => starting.delete(launcher.port));
    starting.set(launcher.port, pending);
  }
  return pending;
}
