// Parity test for command lookup: Node's resolveCommandPath/resolveCommandPaths and t5-shell get
// the same random PATH/PATHEXT setups over temporary folders on this machine.
// Run after `cargo build --release -p t5-shell`:
// `node native/contract-test/shell-parity.ts [--seed 1] [--count 300]`
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repo = NodePath.resolve(here, "../..");
const requireFromServer = NodeModule.createRequire(NodePath.join(repo, "apps/server/package.json"));
const load = (specifier: string) =>
  import(NodeURL.pathToFileURL(requireFromServer.resolve(specifier)).href);
const [Effect, FileSystem, Path] = await Promise.all(
  ["effect/Effect", "effect/FileSystem", "effect/Path"].map(load),
);
const NodeFileSystem = await load("@effect/platform-node/NodeFileSystem");
const NodePathLayer = await load("@effect/platform-node/NodePath");
const Editor = await import(
  NodeURL.pathToFileURL(NodePath.join(repo, "packages/shared/src/editor.ts")).href
);
const { EDITORS } = await import(
  NodeURL.pathToFileURL(NodePath.join(repo, "packages/contracts/src/editor.ts")).href
);
const NodeChildProcessSpawner = await load("@effect/platform-node/NodeChildProcessSpawner");
const Shell = await import(
  NodeURL.pathToFileURL(NodePath.join(repo, "packages/shared/src/shell.ts")).href
);
const fileSystem = await Effect.runPromise(
  Effect.provide(Effect.service(FileSystem.FileSystem), NodeFileSystem.layer),
);
const path = await Effect.runPromise(
  Effect.provide(Effect.service(Path.Path), NodePathLayer.layer),
);

const option = (name: string, fallback: number) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const SEED = option("--seed", 1);
const COUNT = option("--count", 300);
let state = SEED * 2654435761;
const random = () => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return state / 2147483648;
};
const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)] as T;
const chance = (p: number) => random() < p;

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5-shell-"));
const FILES = [
  "tool",
  "tool.cmd",
  "Tool.CMD",
  "tool.exe",
  "TOOL.EXE",
  "tool.bat",
  "tool.ps1",
  "code.Cmd",
  "code.cmd",
  "zed.exe",
  "tool.com",
  "tool.",
  "x y.cmd",
  "tool.cmd.txt",
];
const dirs = Array.from({ length: 6 }, (_, index) => {
  const dir = NodePath.join(root, index % 2 ? `d ${index}` : `d${index}`);
  NodeFS.mkdirSync(dir);
  for (const name of FILES) {
    if (!chance(0.3) || NodeFS.existsSync(NodePath.join(dir, name))) continue;
    if (chance(0.1)) NodeFS.mkdirSync(NodePath.join(dir, name), { recursive: true });
    else NodeFS.writeFileSync(NodePath.join(dir, name), "@echo off\n");
  }
  return dir;
});
const aFile = NodePath.join(root, "plain.txt");
NodeFS.writeFileSync(aFile, "x");

const entry = () =>
  pick([
    () => pick(dirs),
    () => `"${pick(dirs)}"`,
    () => ` ${pick(dirs)} `,
    () => `${pick(dirs)}\\`,
    () => pick(dirs).replaceAll("\\", "/"),
    () => NodePath.join(root, "missing"),
    () => aFile,
    () => "",
    () => ".",
  ])();
const cases = Array.from({ length: COUNT }, () => {
  const pathValue = Array.from({ length: 1 + Math.floor(random() * 5) }, entry).join(";");
  const env: Record<string, string> = {};
  env[pick(["PATH", "Path", "path", "PaTh"])] = pathValue;
  if (chance(0.5))
    env[pick(["PATHEXT", "PathExt"])] = pick([
      ".COM;.EXE;.BAT;.CMD",
      "exe; .cmd ;;",
      ".PS1;.EXE",
      "",
      ";;",
      ".CMD;.cmd;.EXE",
    ]);
  const command = pick([
    "tool",
    "Tool",
    "TOOL",
    "tool.cmd",
    "tool.CMD",
    "tool.ps1",
    "code",
    "zed",
    "x y",
    "tool.",
    "missing",
    `${pick(dirs)}\\tool`,
    `${pick(dirs)}/Tool.cmd`,
    `${pick(dirs)}\\code`,
    `${pick(dirs)}\\tool.exe`,
  ]);
  return {
    op: pick(["path", "paths"]),
    command,
    env,
    until: chance(0.5) ? pick(["d1", "d 3", "d4", "zzz"]) : undefined,
  };
});

const PIECES = [
  "a",
  "B",
  ".",
  "..",
  "...",
  "",
  "/",
  "\\",
  "//",
  "\\\\",
  "C:",
  "c:\\",
  "x:",
  "?",
  "con",
  "NUL",
  "com1",
  "COM¹",
  "con:",
  "nul:x",
  "a:b",
  ":",
  "srv",
  "share",
  " ",
  "a.txt",
  ".bashrc",
  "x.",
  "LPT9:",
  "CONIN$:",
  "ü",
  "1:",
];
const piece = () =>
  Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(PIECES)).join("");
const joinCases = Array.from({ length: COUNT * 4 }, () => ({
  op: "join",
  style: pick(["win32", "posix"]),
  parts: Array.from({ length: Math.floor(random() * 4) }, piece),
}));
const joinAnswer = (input: (typeof joinCases)[number]) => {
  const style = input.style === "win32" ? NodePath.win32 : NodePath.posix;
  const last = input.parts.at(-1) ?? "";
  return {
    join: style.join(...input.parts),
    extname: style.extname(last),
    dirname: style.dirname(last),
    basename: style.basename(last),
  };
};

const nodeAnswer = async (input: (typeof cases)[number]) => {
  const program =
    input.op === "path"
      ? Shell.resolveCommandPath(input.command, { env: input.env })
      : Shell.resolveCommandPaths(input.command, {
          env: input.env,
          until: (found: string) => input.until !== undefined && found.includes(input.until),
        });
  const listings = await Effect.runPromise(
    Shell.makePathDirectoryListings.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
  );
  return Effect.runPromise(
    program.pipe(
      Effect.provideService(Shell.CommandResolutionCache, new Map()),
      Effect.provideService(Shell.PathDirectoryListings, listings),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
  );
};

const exe = NodePath.join(
  repo,
  "native/target/release",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone script outside Effect.
  process.platform === "win32" ? "t5-shell-check.exe" : "t5-shell-check",
);
const joinRust = NodeChildProcess.spawnSync(exe, [], {
  input: joinCases.map((input) => JSON.stringify(input)).join("\n") + "\n",
  encoding: "utf8",
});
const joinAnswers = joinRust.stdout.trim().split("\n");
let joinSame = 0;
const joinFailures: string[] = [];
for (const [index, input] of joinCases.entries()) {
  const expected = JSON.stringify(joinAnswer(input));
  if (expected === joinAnswers[index]) joinSame++;
  else if (joinFailures.length < 6)
    joinFailures.push(
      `${JSON.stringify(input)}\n  node: ${expected}\n  rust: ${joinAnswers[index]}`,
    );
}
console.log(`path: ${joinSame}/${joinCases.length} same`);
if (joinFailures.length > 0) console.error(joinFailures.join("\n"));
const rust = NodeChildProcess.spawnSync(exe, [], {
  input: cases.map((input) => JSON.stringify(input)).join("\n") + "\n",
  encoding: "utf8",
});
const answers = rust.stdout.trim().split("\n");
let same = 0;
let found = 0;
const failures: string[] = [];
for (const [index, input] of cases.entries()) {
  const answer = await nodeAnswer(input);
  if (answer !== null && !(Array.isArray(answer) && answer.length === 0)) found++;
  const expected = JSON.stringify(answer);
  if (expected === answers[index]) same++;
  else if (failures.length < 4)
    failures.push(`${JSON.stringify(input)}\n  node: ${expected}\n  rust: ${answers[index]}`);
}
// Editors: fake installs under temporary Program Files, LOCALAPPDATA and PATH folders.
const touch = (...parts: string[]) => {
  const file = NodePath.join(...parts);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, "@echo off\n");
};
const editorCases: { id: string; env: Record<string, string> }[] = [];
for (let index = 0; index < Math.max(4, COUNT / 25); index++) {
  const home = NodePath.join(root, `e${index}`);
  const local = NodePath.join(home, "Local");
  const programs = NodePath.join(home, "Program Files");
  const bin = NodePath.join(home, "bin");
  const preview = NodePath.join(home, "Zed Preview", "bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  const installs: Array<() => void> = [
    () => touch(local, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
    () => touch(programs, "Microsoft VS Code Insiders", "bin", "code-insiders.cmd"),
    () => touch(programs, "Cursor", "resources/app/bin", "cursor.cmd"),
    () => touch(local, "Programs", "Zed", "bin", "zed.exe"),
    () => touch(preview, "zed.exe"),
    () => touch(bin, "zed.cmd"),
    () => touch(bin, "code.cmd"),
    () => touch(bin, "devin-desktop.exe"),
    () => touch(programs, "JetBrains", "IntelliJ IDEA 2025.1", "bin", "idea64.exe"),
    () => touch(programs, "PyCharm CE", "bin", "pycharm.exe"),
    () => touch(local, "JetBrains/Toolbox/scripts", "webstorm12.cmd"),
    () => touch(local, "JetBrains/Toolbox/scripts", "webstorm2.cmd"),
    () => touch(local, "JetBrains/Toolbox/scripts", "goland.cmd"),
    () => touch(local, "JetBrains/Toolbox/scripts", "rider1x.cmd"),
    () => touch(home, "Kiro", "bin", "kiro.cmd"),
    () => touch(home, "Kiro", "resources", "app", "x"),
    () => touch(programs, "Antigravity", "bin", "antigravity-ide.cmd"),
  ];
  for (const install of installs) if (chance(0.45)) install();
  const pathValue = [
    bin,
    ...(chance(0.5) ? [preview] : []),
    ...(chance(0.5) ? [NodePath.join(home, "Kiro", "bin")] : []),
  ]
    .sort(() => random() - 0.5)
    .join(";");
  const env: Record<string, string> = { PATH: pathValue, LOCALAPPDATA: local };
  if (chance(0.8)) env.ProgramFiles = programs;
  if (chance(0.3)) env["ProgramFiles(x86)"] = NodePath.join(home, "missing");
  for (const editor of EDITORS) editorCases.push({ id: editor.id, env });
}
const editorNode = async (input: (typeof editorCases)[number]) => {
  const editor = EDITORS.find((candidate: { id: string }) => candidate.id === input.id);
  const listings = await Effect.runPromise(
    Shell.makePathDirectoryListings.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
  );
  const found = await Effect.runPromise(
    Editor.resolveEditorCommand(editor, input.env).pipe(
      Effect.provide(NodeChildProcessSpawner.layer),
      Effect.provideService(Shell.CommandResolutionCache, new Map()),
      Effect.provideService(Shell.PathDirectoryListings, listings),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    ),
  );
  return found._tag === "Some"
    ? { command: found.value.command, baseArgs: found.value.baseArgs }
    : null;
};
const editorRust = NodeChildProcess.spawnSync(exe, [], {
  input:
    [{ op: "editors" }, ...editorCases.map((input) => ({ op: "editor", ...input }))]
      .map((input) => JSON.stringify(input))
      .join("\n") + "\n",
  encoding: "utf8",
});
const [rustTable, ...editorAnswers] = editorRust.stdout.trim().split("\n");
const nodeTable = JSON.stringify(
  EDITORS.map((editor: { id: string; label: string; commands: unknown; baseArgs?: unknown }) => ({
    id: editor.id,
    label: editor.label,
    commands: editor.commands,
    baseArgs: editor.baseArgs ?? [],
  })),
);
if (rustTable !== nodeTable)
  failures.push(`editor table\n  node: ${nodeTable}\n  rust: ${rustTable}`);
let editorSame = 0;
let editorFound = 0;
for (const [index, input] of editorCases.entries()) {
  const answer = await editorNode(input);
  if (answer !== null) editorFound++;
  const expected = JSON.stringify(answer);
  if (expected === editorAnswers[index]) editorSame++;
  else if (failures.length < 6)
    failures.push(`${JSON.stringify(input)}\n  node: ${expected}\n  rust: ${editorAnswers[index]}`);
}
console.log(`editors: ${editorSame}/${editorCases.length} same (${editorFound} found)`);
NodeFS.rmSync(root, { recursive: true, force: true });
console.log(`shell: ${same}/${COUNT} same (${found} found something)`);
if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
