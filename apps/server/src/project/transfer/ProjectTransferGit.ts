import {
  PROJECT_TRANSFER_MAX_HAVE,
  ProjectTransferError,
  type ProjectTransferPart,
} from "@t3tools/contracts/projectTransfer";
import { VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as VcsProcess from "../../vcs/VcsProcess.ts";

/** An untracked file above this stays behind; it is usually a build result or a download. */
export const MAX_UNTRACKED_FILE_BYTES = 100 * 1024 * 1024;
const MAX_ENV_FILE_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 30 * 60_000;
const SUBMODULE_TIMEOUT_MS = 5 * 60_000;
const MAX_LIST_BYTES = 256 * 1024 * 1024;
const LAST_SNAPSHOT_REF = "refs/t5/last";
const ENV_FILE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.envrc|\.dev\.vars)$/u;

// A folder without Git has no ignore rules of its own; these can all be made again.
const FOLDER_EXCLUDES = [
  "node_modules/",
  ".venv/",
  "venv/",
  "__pycache__/",
  ".gradle/",
  ".next/",
  ".turbo/",
  ".cache/",
  ".DS_Store",
  "Thumbs.db",
  "",
].join("\n");

const BASE_CONFIG = [...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS, "-c", "core.longpaths=true"];
// Large files travel as they are, so the other computer needs neither Git LFS nor its server.
const WITHOUT_LFS = [
  "filter.lfs.clean=",
  "filter.lfs.smudge=",
  "filter.lfs.process=",
  "filter.lfs.required=false",
].flatMap((setting) => ["-c", setting]);
const FOLDER_CONFIG = ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false"];

const ENV: NodeJS.ProcessEnv = {
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GIT_AUTHOR_NAME: "T5 Code",
  GIT_AUTHOR_EMAIL: "t5@localhost",
  GIT_COMMITTER_NAME: "T5 Code",
  GIT_COMMITTER_EMAIL: "t5@localhost",
};

const isSpawnError = Schema.is(VcsProcessSpawnError);

/** One checkout of the project. `gitDir` is set for a folder without Git, whose data T5 keeps. */
export interface Checkout {
  readonly path: string;
  readonly root: string;
  readonly gitDir: string | null;
}

export interface CheckoutState extends Checkout {
  readonly kind: "git" | "folder";
  readonly branch: string | null;
  readonly tip: string | null;
  readonly tree: string;
  readonly clean: boolean;
  readonly skipped: ReadonlyArray<string>;
}

const lines = (text: string) => text.split("\n").filter((line) => line.length > 0);
const nulList = (text: string) => text.split("\0").filter((entry) => entry.length > 0);
const joinPart = (parent: string, child: string) => (parent === "" ? child : `${parent}/${child}`);

export const make = Effect.gen(function* () {
  const process = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  const failed = (cause: unknown) =>
    new ProjectTransferError({
      reason: isSpawnError(cause) ? "git-missing" : "failed",
      ...(cause instanceof Error ? { detail: cause.message } : {}),
      cause,
    });

  const run = (
    checkout: Pick<Checkout, "root" | "gitDir">,
    args: ReadonlyArray<string>,
    options: {
      readonly stdin?: string;
      readonly index?: string;
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number;
      readonly lfs?: boolean;
    } = {},
  ) =>
    process
      .run({
        operation: "ProjectTransferGit",
        command: "git",
        cwd: checkout.root,
        args: [
          ...BASE_CONFIG,
          ...(options.lfs ? [] : WITHOUT_LFS),
          ...(checkout.gitDir === null
            ? []
            : [...FOLDER_CONFIG, `--git-dir=${checkout.gitDir}`, `--work-tree=${checkout.root}`]),
          ...args,
        ],
        env: { ...ENV, ...(options.index ? { GIT_INDEX_FILE: options.index } : {}) },
        ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
        ...(options.allowNonZeroExit ? { allowNonZeroExit: true } : {}),
        timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxOutputBytes: MAX_LIST_BYTES,
      })
      .pipe(Effect.mapError(failed));

  const text = (...input: Parameters<typeof run>) =>
    run(...input).pipe(Effect.map((result) => result.stdout.replace(/\r?\n$/u, "")));
  /** Null when Git answers no, such as for a commit that does not exist. */
  const query = (
    checkout: Parameters<typeof run>[0],
    args: ReadonlyArray<string>,
    options?: Parameters<typeof run>[2],
  ) =>
    run(checkout, args, { ...options, allowNonZeroExit: true }).pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout.replace(/\r?\n$/u, "") : null)),
    );

  const io = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.mapError(failed));

  const withTempIndex = <A, E, R>(use: (index: string) => Effect.Effect<A, E, R>) =>
    Effect.scoped(
      io(fileSystem.makeTempDirectoryScoped({ prefix: "t5-transfer-index-" })).pipe(
        Effect.flatMap((directory) => use(path.join(directory, "index"))),
      ),
    );

  const ensureFolderGitDir = Effect.fnUntraced(function* (gitDir: string, objectFormat?: string) {
    if (yield* io(fileSystem.exists(path.join(gitDir, "HEAD")))) return;
    yield* io(fileSystem.makeDirectory(gitDir, { recursive: true }));
    yield* run({ root: gitDir, gitDir: null }, [
      "init",
      "-q",
      "--bare",
      ...(objectFormat === "sha256" ? ["--object-format=sha256"] : []),
      ".",
    ]);
    yield* io(fileSystem.makeDirectory(path.join(gitDir, "info"), { recursive: true }));
    yield* io(fileSystem.writeFileString(path.join(gitDir, "info", "exclude"), FOLDER_EXCLUDES));
  });

  /** The repository `cwd` belongs to, or null when Git does not manage the folder. */
  const topLevel = (cwd: string) =>
    query({ root: cwd, gitDir: null }, ["rev-parse", "--show-toplevel"]).pipe(
      Effect.map((root) => (root === null || root === "" ? null : path.resolve(root))),
    );

  /**
   * The repository that carries `cwd`. A folder that a repository around it knows nothing about,
   * such as one in a home folder kept in Git, travels by itself.
   */
  const owningRepository = Effect.fnUntraced(function* (cwd: string) {
    const root = yield* topLevel(cwd);
    if (root === null || root === path.resolve(cwd)) return root;
    const tracked = yield* query({ root: cwd, gitDir: null }, ["ls-files", "-z", "--", "."]);
    return tracked ? root : null;
  });

  const fileSize = (file: string) =>
    fileSystem.stat(file).pipe(
      Effect.map((info) => (info.type === "File" ? Number(info.size) : null)),
      Effect.orElseSucceed(() => null),
    );

  /** Writes the files on disk as a Git tree without touching the index the user works with. */
  const inspect = Effect.fnUntraced(function* (checkout: Checkout) {
    if (checkout.gitDir !== null) yield* ensureFolderGitDir(checkout.gitDir);
    const untracked = nulList(
      yield* text(checkout, ["ls-files", "-z", "--others", "--exclude-standard"]),
    );
    // Git lists a repository inside this one as a single entry ending in "/".
    const nested = untracked
      .filter((entry) => entry.endsWith("/"))
      .map((entry) => entry.slice(0, -1));
    const tooLarge = (yield* Effect.forEach(
      untracked.filter((entry) => !entry.endsWith("/")),
      (entry) =>
        fileSize(path.join(checkout.root, entry)).pipe(
          Effect.map((size) => (size !== null && size > MAX_UNTRACKED_FILE_BYTES ? [entry] : [])),
        ),
      { concurrency: 32 },
    )).flat();
    const envFiles =
      checkout.gitDir !== null
        ? []
        : (yield* Effect.forEach(
            nulList(
              yield* text(checkout, [
                "ls-files",
                "-z",
                "--others",
                "--ignored",
                "--exclude-standard",
                "--directory",
              ]),
            ).filter((entry) => ENV_FILE.test(entry)),
            (entry) =>
              fileSize(path.join(checkout.root, entry)).pipe(
                Effect.map((size) => (size !== null && size <= MAX_ENV_FILE_BYTES ? [entry] : [])),
              ),
            { concurrency: 16 },
          )).flat();

    const addAll = Effect.fnUntraced(function* (index: string) {
      const lfsFiles = yield* text(checkout, ["ls-files", "-z", ":(attr:filter=lfs)"], { index });
      if (lfsFiles.length > 0) {
        // Dropped first, or Git keeps the unchanged pointers instead of the files.
        yield* run(checkout, ["update-index", "-z", "--force-remove", "--stdin"], {
          index,
          stdin: lfsFiles,
        });
      }
      yield* run(checkout, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], {
        index,
        stdin: [
          ".",
          ...[...nested, ...tooLarge].map((entry) => `:(exclude,literal)${entry}`),
          "",
        ].join("\0"),
      });
      if (envFiles.length > 0) {
        yield* run(checkout, ["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], {
          index,
          stdin: [...envFiles.map((entry) => `:(literal)${entry}`), ""].join("\0"),
        });
      }
      return yield* text(checkout, ["write-tree"], { index });
    });

    let tree: string;
    if (checkout.gitDir !== null) {
      tree = yield* addAll(path.join(checkout.gitDir, "index"));
    } else {
      const indexPath = path.resolve(
        checkout.root,
        yield* text(checkout, ["rev-parse", "--git-path", "index"]),
      );
      tree = yield* withTempIndex((index) =>
        Effect.gen(function* () {
          // A copy keeps what Git knows about unchanged files, so it does not read them all again.
          if (yield* io(fileSystem.exists(indexPath))) {
            yield* io(fileSystem.copyFile(indexPath, index));
          }
          return yield* addAll(index);
        }),
      );
    }

    const isGit = checkout.gitDir === null;
    const tip = isGit
      ? yield* query(checkout, ["rev-parse", "--verify", "-q", "HEAD^{commit}"])
      : null;
    const branch = isGit ? yield* query(checkout, ["symbolic-ref", "--short", "-q", "HEAD"]) : null;
    const clean =
      isGit && (yield* text(checkout, ["status", "--porcelain", "--ignore-submodules=all"])) === "";
    return {
      state: {
        ...checkout,
        kind: isGit ? "git" : "folder",
        branch,
        tip,
        tree,
        clean,
        skipped: tooLarge.map((entry) => joinPart(checkout.path, entry)),
      } satisfies CheckoutState,
      nested,
    };
  });

  /** The project and every separate repository inside it. */
  const inspectAll = Effect.fn("ProjectTransferGit.inspectAll")(function* (
    root: string,
    folderGitDir: string,
  ) {
    const isGit = (yield* topLevel(root)) === path.resolve(root);
    const pending: Array<Checkout> = [{ path: "", root, gitDir: isGit ? null : folderGitDir }];
    const states: Array<CheckoutState> = [];
    for (let checkout = pending.shift(); checkout !== undefined; checkout = pending.shift()) {
      const { state, nested } = yield* inspect(checkout);
      const linked: Array<string> = [];
      for (const entry of nested) {
        const nestedRoot = path.join(checkout.root, entry);
        const partPath = joinPart(checkout.path, entry);
        const owned = yield* fileSystem.stat(path.join(nestedRoot, ".git")).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.orElseSucceed(() => false),
        );
        // A linked worktree belongs to a repository that travels on its own, if at all.
        if (owned) pending.push({ path: partPath, root: nestedRoot, gitDir: null });
        else linked.push(partPath);
      }
      states.push({ ...state, skipped: [...state.skipped, ...linked] });
    }
    return states;
  });

  const listRefs = (checkout: Checkout, prefixes: ReadonlyArray<string>) =>
    text(checkout, [
      "for-each-ref",
      "--format=%(refname)%09%(objectname)%09%(symref)%09%(upstream:remotename)%09%(upstream:remoteref)",
      ...prefixes,
    ]).pipe(
      Effect.map((output) =>
        lines(output).flatMap((line) => {
          const [name = "", commit = "", symref = "", remote = "", ref = ""] = line.split("\t");
          return name && symref === "" ? [{ name, commit, remote, ref }] : [];
        }),
      ),
    );

  /** Commits the other computer may leave out of what it sends here. */
  const haveOf = Effect.fnUntraced(function* (checkout: CheckoutState) {
    if (checkout.kind === "folder") {
      const last = yield* query(checkout, ["rev-parse", "--verify", "-q", LAST_SNAPSHOT_REF]);
      return last === null ? [] : [last];
    }
    const listed = yield* text(checkout, [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(objectname)",
      "refs/heads",
      "refs/remotes",
    ]);
    return [...new Set([...(checkout.tip ? [checkout.tip] : []), ...lines(listed)])].slice(
      0,
      PROJECT_TRANSFER_MAX_HAVE,
    );
  });

  const knownCommits = (checkout: Checkout, commits: ReadonlyArray<string>) =>
    commits.length === 0
      ? Effect.succeed<ReadonlyArray<string>>([])
      : text(checkout, ["cat-file", "--batch-check"], {
          stdin: `${commits.join("\n")}\n`,
          allowNonZeroExit: true,
        }).pipe(
          Effect.map((output) =>
            lines(output).flatMap((line) => {
              const [commit = "", type] = line.split(" ");
              return type === "commit" ? [commit] : [];
            }),
          ),
        );

  const pack = Effect.fn("ProjectTransferGit.pack")(function* (
    state: CheckoutState,
    bundlePath: string,
    transferId: string,
    have: { readonly tip: string | null; readonly commits: ReadonlyArray<string> } | undefined,
  ) {
    const isGit = state.kind === "git";
    const objectFormat = state.tree.length === 64 ? "sha256" : "sha1";
    const snapshot = yield* text(state, [
      "commit-tree",
      state.tree,
      ...(state.tip === null ? [] : ["-p", state.tip]),
      "-m",
      "T5 Code project copy",
    ]);
    const all = isGit ? yield* listRefs(state, ["refs/heads", "refs/tags", "refs/remotes"]) : [];
    // Branches T5 Code made belong to threads that stay here.
    const refs = all.filter(
      ({ name }) =>
        !name.startsWith("refs/heads/t3code/") || name === `refs/heads/${state.branch ?? ""}`,
    );
    const known = yield* knownCommits(state, have?.commits ?? []);
    const includesHave =
      !isGit ||
      have === undefined ||
      have.tip === null ||
      (known.includes(have.tip) &&
        (yield* text(state, ["rev-list", "-1", have.tip, "--not", "--branches", "HEAD"])) === "");
    const transferRef = `refs/t5/transfer/${transferId}`;
    yield* run(state, ["update-ref", transferRef, snapshot]);
    yield* run(state, ["bundle", "create", "-q", bundlePath, "--stdin"], {
      stdin: `${[transferRef, ...refs.map(({ name }) => name), ...known.map((commit) => `^${commit}`)].join("\n")}\n`,
    }).pipe(Effect.ensuring(run(state, ["update-ref", "-d", transferRef]).pipe(Effect.ignore)));
    if (!isGit) yield* run(state, ["update-ref", LAST_SNAPSHOT_REF, snapshot]);

    const remotes = isGit
      ? lines((yield* query(state, ["remote"])) ?? "").map((name) =>
          text(state, ["config", "--get", `remote.${name}.url`], { allowNonZeroExit: true }).pipe(
            Effect.map((url) => ({ name, url: withoutRemoteUrlCredentials(url) })),
          ),
        )
      : [];
    const shallowPath = isGit
      ? path.resolve(state.root, yield* text(state, ["rev-parse", "--git-path", "shallow"]))
      : null;
    const shallow =
      shallowPath === null
        ? ""
        : yield* fileSystem.readFileString(shallowPath).pipe(Effect.orElseSucceed(() => ""));
    return {
      includesHave,
      part: {
        path: state.path,
        kind: state.kind,
        bytes: Number((yield* io(fileSystem.stat(bundlePath))).size),
        branch: state.branch,
        tip: state.tip,
        snapshot,
        objectFormat,
        branches: refs.flatMap(({ name, commit, remote, ref }) =>
          name.startsWith("refs/heads/")
            ? [
                {
                  name: name.slice("refs/heads/".length),
                  commit,
                  ...(remote && ref ? { upstream: { remote, ref } } : {}),
                },
              ]
            : [],
        ),
        refs: refs.flatMap(({ name, commit }) =>
          name.startsWith("refs/heads/") ? [] : [{ name, commit }],
        ),
        remotes: (yield* Effect.all(remotes)).filter(({ url }) => url !== ""),
        ...(shallow === "" ? {} : { shallow }),
      } satisfies ProjectTransferPart,
    };
  });

  /** Refuses names that would reach outside the refs they are listed under. */
  const checkRefs = (part: ProjectTransferPart) => {
    const valid = (name: string) =>
      /^[^\s~^:?*[\\]+$/u.test(name) && !name.includes("..") && !name.startsWith("-");
    const names = [
      ...part.branches.map(({ name }) => name),
      ...(part.branch === null ? [] : [part.branch]),
      ...part.refs.map(({ name }) => name),
      ...part.remotes.map(({ name }) => name),
    ];
    return names.every(valid) &&
      part.refs.every(({ name }) => /^refs\/(?:tags|remotes)\//u.test(name))
      ? Effect.void
      : Effect.fail(new ProjectTransferError({ reason: "failed", detail: "Invalid branch name." }));
  };

  const updateRefs = (
    checkout: Checkout,
    updates: ReadonlyArray<{ readonly name: string; readonly commit: string }>,
  ) =>
    updates.length === 0
      ? Effect.void
      : run(checkout, ["update-ref", "--stdin", "-z"], {
          stdin: updates.map(({ name, commit }) => `update ${name}\0${commit}\0\0`).join(""),
        }).pipe(Effect.asVoid);

  const addRemotes = Effect.fnUntraced(function* (checkout: Checkout, part: ProjectTransferPart) {
    const existing = new Set(lines(yield* text(checkout, ["remote"])));
    for (const { name, url } of part.remotes) {
      if (!existing.has(name)) yield* run(checkout, ["remote", "add", "--", name, url]);
    }
  });

  const setUpstreams = Effect.fnUntraced(function* (
    checkout: Checkout,
    branches: ProjectTransferPart["branches"],
  ) {
    for (const { name, upstream } of branches) {
      if (!upstream) continue;
      yield* run(checkout, ["config", `branch.${name}.remote`, upstream.remote]);
      yield* run(checkout, ["config", `branch.${name}.merge`, upstream.ref]);
    }
  });

  const settleHead = Effect.fnUntraced(function* (checkout: Checkout, part: ProjectTransferPart) {
    if (part.branch !== null) {
      yield* run(checkout, ["symbolic-ref", "HEAD", `refs/heads/${part.branch}`]);
    } else if (part.tip !== null) {
      yield* run(checkout, ["update-ref", "--no-deref", "HEAD", part.tip]);
    }
    // Leaves the files alone, so work that was not committed there is not committed here either.
    yield* run(
      checkout,
      part.tip === null ? ["read-tree", "--empty"] : ["reset", "-q", "--mixed", part.tip],
    );
  });

  const updateSubmodules = Effect.fnUntraced(function* (checkout: Checkout) {
    if (!(yield* io(fileSystem.exists(path.join(checkout.root, ".gitmodules"))))) return;
    yield* run(checkout, ["submodule", "update", "--init", "--recursive"], {
      timeoutMs: SUBMODULE_TIMEOUT_MS,
      lfs: true,
    }).pipe(Effect.catch((cause) => Effect.logWarning("Could not fetch submodules.", { cause })));
  });

  const create = Effect.fn("ProjectTransferGit.create")(function* (
    checkout: Checkout,
    part: ProjectTransferPart,
    bundlePath: string,
  ) {
    yield* checkRefs(part);
    yield* io(fileSystem.makeDirectory(checkout.root, { recursive: true }));
    if (checkout.gitDir !== null) {
      yield* ensureFolderGitDir(checkout.gitDir, part.objectFormat);
    } else {
      yield* run(checkout, [
        "init",
        "-q",
        ...(part.objectFormat === "sha256" ? ["--object-format=sha256"] : []),
      ]);
      if (platform === "win32") yield* run(checkout, ["config", "core.longpaths", "true"]);
      if (part.shallow) {
        yield* io(
          fileSystem.writeFileString(path.join(checkout.root, ".git", "shallow"), part.shallow),
        );
      }
    }
    yield* run(checkout, ["bundle", "unbundle", bundlePath]);
    if (part.kind === "folder") {
      yield* run(checkout, ["read-tree", "--reset", "-u", part.snapshot]);
      yield* run(checkout, ["update-ref", LAST_SNAPSHOT_REF, part.snapshot]);
      return;
    }
    yield* updateRefs(checkout, [
      ...part.branches.map(({ name, commit }) => ({ name: `refs/heads/${name}`, commit })),
      ...part.refs,
    ]);
    yield* addRemotes(checkout, part);
    yield* setUpstreams(checkout, part.branches);
    yield* run(checkout, ["read-tree", "--reset", "-u", part.snapshot]);
    yield* settleHead(checkout, part);
    yield* updateSubmodules(checkout);
  });

  /** Checks an update against the work here and returns the step that applies it. */
  const planUpdate = Effect.fn("ProjectTransferGit.planUpdate")(function* (
    current: CheckoutState,
    part: ProjectTransferPart,
    bundlePath: string,
    forwardOnly: boolean,
  ) {
    yield* checkRefs(part);
    yield* run(current, ["bundle", "unbundle", bundlePath]);
    if (part.kind === "folder") {
      return Effect.gen(function* () {
        yield* run(current, ["read-tree", "--reset", "-u", part.snapshot]);
        yield* run(current, ["update-ref", LAST_SNAPSHOT_REF, part.snapshot]);
      });
    }

    const existing = new Map(
      (yield* listRefs(current, ["refs/heads", "refs/tags"])).map(({ name, commit }) => [
        name,
        commit,
      ]),
    );
    const worktrees = yield* text(current, ["worktree", "list", "--porcelain"]);
    const elsewhere = new Set<string>();
    let worktree = "";
    for (const line of lines(worktrees)) {
      if (line.startsWith("worktree ")) worktree = path.resolve(line.slice("worktree ".length));
      else if (line.startsWith("branch refs/heads/") && worktree !== path.resolve(current.root))
        elsewhere.add(line.slice("branch refs/heads/".length));
    }
    if (part.branch !== null && elsewhere.has(part.branch)) {
      return yield* new ProjectTransferError({ reason: "in-use", detail: part.branch });
    }
    const isAncestor = (older: string, newer: string) =>
      query(current, ["merge-base", "--is-ancestor", older, newer]).pipe(
        Effect.map((answer) => answer !== null),
      );
    const branches: Array<ProjectTransferPart["branches"][number]> = [];
    for (const branch of part.branches) {
      const here = existing.get(`refs/heads/${branch.name}`);
      if (here === branch.commit) continue;
      const isHead = branch.name === part.branch;
      const replaceable =
        here === undefined ||
        (yield* isAncestor(here, branch.commit)) ||
        // Rewritten there and untouched here since the last copy.
        (isHead && !forwardOnly && current.branch === part.branch && current.tip === here);
      if (replaceable && !elsewhere.has(branch.name)) branches.push(branch);
      else if (isHead) {
        return yield* new ProjectTransferError({ reason: "diverged", detail: branch.name });
      }
    }

    return Effect.gen(function* () {
      const snapshotTree = yield* forwardOnly
        ? keepIgnoredFiles(current, part)
        : text(current, ["rev-parse", `${part.snapshot}^{tree}`]);
      yield* updateRefs(current, [
        ...branches
          .filter(({ name }) => name !== current.branch)
          .map(({ name, commit }) => ({ name: `refs/heads/${name}`, commit })),
        ...part.refs.filter(({ name }) => !name.startsWith("refs/tags/") || !existing.has(name)),
      ]);
      yield* addRemotes(current, part);
      yield* setUpstreams(
        current,
        branches.filter(({ name }) => !existing.has(`refs/heads/${name}`)),
      );
      // Listing every file here lets the next step remove the ones that are gone there.
      yield* run(current, ["read-tree", current.tree]);
      yield* run(current, ["update-index", "-q", "--refresh"], { allowNonZeroExit: true });
      yield* run(current, ["read-tree", "--reset", "-u", snapshotTree]);
      const head = branches.find(({ name }) => name === current.branch);
      if (head)
        yield* updateRefs(current, [{ name: `refs/heads/${head.name}`, commit: head.commit }]);
      yield* settleHead(current, part);
      yield* updateSubmodules(current);
    });
  });

  /** The incoming tree with the ignored files that exist here, such as `.env`, as they are here. */
  const keepIgnoredFiles = Effect.fnUntraced(function* (
    current: CheckoutState,
    part: ProjectTransferPart,
  ) {
    const added =
      part.tip === null
        ? []
        : nulList(
            yield* text(current, [
              "diff-tree",
              "-r",
              "-z",
              "--name-only",
              "--no-renames",
              "--diff-filter=A",
              part.tip,
              part.snapshot,
            ]),
          );
    const here = new Map(
      nulList(yield* text(current, ["ls-tree", "-r", "-z", current.tree])).map((entry) => [
        entry.slice(entry.indexOf("\t") + 1),
        entry,
      ]),
    );
    const kept = added.flatMap((name) => here.get(name) ?? []);
    return yield* withTempIndex((index) =>
      Effect.gen(function* () {
        yield* run(current, ["read-tree", part.snapshot], { index });
        if (kept.length > 0) {
          yield* run(current, ["update-index", "-z", "--index-info"], {
            index,
            stdin: `${kept.join("\0")}\0`,
          });
        }
        return yield* text(current, ["write-tree"], { index });
      }),
    );
  });

  const hasRemote = (root: string) =>
    query({ root, gitDir: null }, ["remote"]).pipe(
      Effect.map((remotes) => Option.exists(Option.fromNullishOr(remotes), (list) => list !== "")),
    );

  return { owningRepository, hasRemote, inspectAll, haveOf, pack, create, planUpdate };
});
export type ProjectTransferGit = Effect.Success<typeof make>;
