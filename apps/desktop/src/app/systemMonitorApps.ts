// T5 Code: which app the machine load rows open, and how to start the one the user chose.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export interface SystemMonitorApp {
  /** A `.desktop` file or program on Linux, an `.exe` on Windows, an `.app` on macOS. */
  readonly path: string;
  readonly name: string;
}

type Command = readonly string[];

const AUTOMATIC_COMMANDS: Partial<Record<NodeJS.Platform, ReadonlyArray<Command>>> = {
  win32: [["taskmgr.exe"]],
  darwin: [["open", "-a", "Activity Monitor"]],
  linux: [
    ["gnome-system-monitor"],
    ["plasma-systemmonitor"],
    ["ksysguard"],
    ["xfce4-taskmanager"],
    ["mate-system-monitor"],
    ["omarchy-launch-tui", "btop"],
    ["xdg-terminal-exec", "btop"],
    ["xdg-terminal-exec", "htop"],
  ],
};

export interface DesktopEntry {
  readonly name: string;
  readonly command: Command;
  readonly terminal: boolean;
  readonly hidden: boolean;
  readonly isMonitor: boolean;
}

/** Splits an `Exec` value into arguments, without the file and URL placeholders. */
export function parseExec(exec: string): Command {
  const args: string[] = [];
  for (const match of exec.matchAll(/(?:"(?:\\.|[^"\\])*"|\\.|[^\s"\\])+/g)) {
    const raw = match[0];
    if (/^(?:%[a-zA-Z]|@@u?)$/.test(raw)) continue;
    args.push(
      raw
        .replace(/"((?:\\.|[^"\\])*)"|\\(.)/g, (_, quoted?: string, escaped?: string) =>
          quoted === undefined ? (escaped ?? "") : quoted.replace(/\\(.)/g, "$1"),
        )
        .replace(/%(.)/g, (_, code: string) => (code === "%" ? "%" : "")),
    );
  }
  return args;
}

export function parseDesktopEntry(text: string): DesktopEntry | null {
  const values = new Map<string, string>();
  let inEntry = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("[")) {
      inEntry = line.trim() === "[Desktop Entry]";
      continue;
    }
    const separator = line.indexOf("=");
    if (!inEntry || separator < 1 || line.startsWith("#")) continue;
    values.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
  }
  const name = values.get("Name");
  // String values escape a backslash once more than the Exec quoting does.
  const command = parseExec((values.get("Exec") ?? "").replaceAll("\\\\", "\\"));
  if (!name || command.length === 0 || values.get("Type") !== "Application") return null;
  return {
    name,
    command,
    terminal: values.get("Terminal") === "true",
    hidden: values.get("Hidden") === "true" || values.get("NoDisplay") === "true",
    isMonitor: (values.get("Categories") ?? "").split(";").includes("Monitor"),
  };
}

const readDesktopEntry = Effect.fn("desktop.systemMonitor.readDesktopEntry")(function* (
  file: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const text = yield* fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  return parseDesktopEntry(text);
});

/** The installed apps that call themselves a system monitor. Only Linux keeps such a list. */
export const listSystemMonitorApps = Effect.fn("desktop.systemMonitor.list")(function* (input: {
  readonly platform: NodeJS.Platform;
  readonly homeDirectory: string;
  readonly env: NodeJS.ProcessEnv;
}) {
  if (input.platform !== "linux") return [];
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dataDirectories = [
    input.env.XDG_DATA_HOME || path.join(input.homeDirectory, ".local/share"),
    ...(input.env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":"),
    path.join(input.homeDirectory, ".local/share/flatpak/exports/share"),
    "/var/lib/flatpak/exports/share",
  ].filter((directory) => path.isAbsolute(directory));
  // An earlier directory replaces the same file name in a later one, also to hide it.
  const files = new Map<string, string>();
  for (const directory of dataDirectories) {
    const applications = path.join(directory, "applications");
    const names = yield* fileSystem
      .readDirectory(applications)
      .pipe(Effect.orElseSucceed((): string[] => []));
    for (const name of names) {
      if (name.endsWith(".desktop") && !files.has(name)) {
        files.set(name, path.join(applications, name));
      }
    }
  }
  const apps = yield* Effect.forEach(
    files.values(),
    (file) =>
      readDesktopEntry(file).pipe(
        Effect.map((entry): SystemMonitorApp[] =>
          entry?.isMonitor && !entry.hidden ? [{ path: file, name: entry.name }] : [],
        ),
      ),
    { concurrency: 16 },
  );
  return apps.flat().sort((a, b) => a.name.localeCompare(b.name));
});

/** Null when the file is a `.desktop` entry that starts nothing. */
export const describeSystemMonitorApp = Effect.fn("desktop.systemMonitor.describe")(function* (
  file: string,
) {
  const path = yield* Path.Path;
  if (path.extname(file) !== ".desktop") {
    return { path: file, name: path.basename(file).replace(/\.(?:exe|app)$/i, "") };
  }
  const entry = yield* readDesktopEntry(file);
  return entry ? { path: file, name: entry.name } : null;
});

/** Commands to try in turn: the chosen app, then the automatic ones in case it is gone. */
export const systemMonitorCommands = Effect.fn("desktop.systemMonitor.commands")(function* (
  platform: NodeJS.Platform,
  chosen: SystemMonitorApp | null,
) {
  const automatic = AUTOMATIC_COMMANDS[platform] ?? [];
  if (chosen === null) return automatic;
  if (platform === "darwin") {
    const fileSystem = yield* FileSystem.FileSystem;
    // `open` itself always starts, so a removed app has to be noticed before.
    const exists = yield* fileSystem.exists(chosen.path).pipe(Effect.orElseSucceed(() => false));
    return exists ? [["open", "-a", chosen.path]] : automatic;
  }
  if (!chosen.path.endsWith(".desktop")) return [[chosen.path], ...automatic];
  const entry = yield* readDesktopEntry(chosen.path);
  if (!entry) return automatic;
  return entry.terminal
    ? [
        ["omarchy-launch-tui", ...entry.command],
        ["xdg-terminal-exec", ...entry.command],
        ...automatic,
      ]
    : [entry.command, ...automatic];
});
