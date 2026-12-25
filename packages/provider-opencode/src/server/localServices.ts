// oxlint-disable effecttsgo/global-timers, effecttsgo/node-builtin-import -- Local model servers run as plain Node helpers outside the Effect runtime.
// T5 Code: local model servers (FreeLLMAPI, Ollama, LM Studio / Bionic) run while T5 runs. They
// start without a window when T5 starts (for each custom provider that uses one), when one of
// their models is picked, or when a message goes to one. A server T5 started stops when T5 quits;
// one the user opened themselves is left alone. Only these known programs, from their usual
// install folders, are ever started.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

interface Command {
  readonly file: string;
  readonly args: string[];
}

interface Launcher {
  readonly name: string;
  readonly port: number;
  /** Candidate commands, first existing one wins. */
  readonly commands: () => ReadonlyArray<Command>;
  /** Run once when the program is up but its server is not (LM Studio keeps it off by default). */
  readonly serverStart?: () => Command | undefined;
}

// oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node module outside Effect; the host decides how to stop a process tree.
const IS_WINDOWS = NodeOS.platform() === "win32";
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

function lmsCommand(args: string[]): Command | undefined {
  const candidates = [
    NodePath.join(home, ".lmstudio", "bin", "lms.exe"),
    NodePath.join(home, ".lmstudio", "bin", "lms"),
    NodePath.join(
      localAppData,
      "Programs",
      "Bionic",
      "resources",
      "app",
      ".webpack-bionic",
      "lms.exe",
    ),
  ];
  const file = candidates.find((candidate) => NodeFS.existsSync(candidate));
  return file ? { file, args } : undefined;
}

const LAUNCHERS: ReadonlyArray<Launcher> = [
  {
    // A tray app: it starts without a window.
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
      { file: "/usr/bin/ollama", args: ["serve"] },
      { file: "/opt/homebrew/bin/ollama", args: ["serve"] },
    ],
  },
  {
    // `--run-as-service` is LM Studio's own background mode: tray only, no window.
    name: "LM Studio",
    port: 1234,
    commands: () => [
      {
        file: NodePath.join(localAppData, "Programs", "Bionic", "Bionic.exe"),
        args: ["--run-as-service"],
      },
      {
        file: NodePath.join(localAppData, "Programs", "LM Studio", "LM Studio.exe"),
        args: ["--run-as-service"],
      },
      {
        file: NodePath.join(programFiles, "LM Studio", "LM Studio.exe"),
        args: ["--run-as-service"],
      },
      // Linux and macOS: the CLI brings LM Studio's own background service up.
      { file: NodePath.join(home, ".lmstudio", "bin", "lms"), args: ["server", "start"] },
    ],
    serverStart: () => lmsCommand(["server", "start"]),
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

function runHidden(command: Command, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      command.file,
      command.args,
      { windowsHide: true, timeout: timeoutMs },
      () => resolve(),
    );
  });
}

const starting = new Map<number, Promise<boolean>>();
/** Servers T5 started itself, by port: only these are stopped when idle. */
const startedByT5 = new Map<
  number,
  { readonly launcher: Launcher; readonly pid: number | undefined }
>();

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

async function waitForPort(port: number, ms: number): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 750) {
    if (await portOpen(port)) return true;
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  return false;
}

async function start(launcher: Launcher): Promise<boolean> {
  const command = launcher.commands().find((candidate) => NodeFS.existsSync(candidate.file));
  if (!command) return false;
  let pid: number | undefined;
  try {
    const child = NodeChildProcess.spawn(command.file, command.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => undefined);
    pid = child.pid;
    child.unref();
  } catch {
    return false;
  }
  startedByT5.set(launcher.port, { launcher, pid });
  if (pid !== undefined) watchForExit(pid);
  ensureExitHook();
  // Desktop apps take a few seconds to bring their server up.
  if (await waitForPort(launcher.port, launcher.serverStart ? 20_000 : 45_000)) return true;
  const serverStart = launcher.serverStart?.();
  if (!serverStart) return false;
  await runHidden(serverStart, 30_000);
  return waitForPort(launcher.port, 25_000);
}

/** Whether a URL points at a known local model server, and whether that server is up now. */
export async function localServiceState(baseUrl: string): Promise<"remote" | "up" | "down"> {
  const launcher = launcherFor(baseUrl);
  if (!launcher) return "remote";
  return (await portOpen(launcher.port)) ? "up" : "down";
}

/**
 * Makes sure a local model server is running: starts FreeLLMAPI, Ollama or LM Studio, without a
 * window, when its port is closed. Returns true when the server answers (or the URL is not a
 * known local one).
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

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let exitHook = false;

/** When the T5 server ends normally, what it started goes too. */
function stopAllStartedSync(): void {
  for (const { pid } of startedByT5.values()) {
    if (pid === undefined || !processAlive(pid)) continue;
    try {
      if (IS_WINDOWS) {
        NodeChildProcess.spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
          timeout: 10_000,
        });
      } else {
        process.kill(pid, "SIGTERM");
      }
    } catch {
      // Already gone.
    }
  }
  startedByT5.clear();
}

function ensureExitHook(): void {
  if (exitHook) return;
  exitHook = true;
  process.once("exit", stopAllStartedSync);
}

/**
 * On Windows the desktop app ends this server hard on quit, so no exit handler runs. A hidden
 * watcher waits for this server process to end and then stops the program T5 started, by its id.
 */
function watchForExit(pid: number): void {
  try {
    const script = IS_WINDOWS
      ? {
          file: "powershell.exe",
          args: [
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            `Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue; taskkill /PID ${pid} /T /F | Out-Null`,
          ],
        }
      : {
          file: "/bin/sh",
          args: [
            "-c",
            `while kill -0 ${process.pid} 2>/dev/null; do sleep 2; done; kill -TERM ${pid} 2>/dev/null`,
          ],
        };
    const watcher = NodeChildProcess.spawn(script.file, script.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    watcher.on("error", () => undefined);
    watcher.unref();
  } catch {
    // Without a watcher the program keeps running after T5 quits; nothing else breaks.
  }
}

/** Starts the local server behind a custom provider in the background, when T5 starts. */
export function startLocalServiceInBackground(baseUrl: string): void {
  void ensureLocalService(baseUrl);
}
