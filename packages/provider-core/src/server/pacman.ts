// T5 Code: CLIs that a pacman distribution such as Omarchy installed. The package server is asked
// through a database of our own, so checks need no root and never leave the system half synced. Only
// the installation does, and polkit shows the user the desktop's own password dialog for it.
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "./collectStreamText.ts";
import type { ProviderMaintenanceCapabilities } from "./maintenance.ts";

// Fixed paths: what runs as root must not depend on the user's PATH.
const PACMAN = "/usr/bin/pacman";
const PACMAN_CONF = "/usr/bin/pacman-conf";
const VERCMP = "/usr/bin/vercmp";
const FAKEROOT = "/usr/bin/fakeroot";
const PKEXEC = "/usr/bin/pkexec";

const PACMAN_UPDATE_LOCK_KEY = "pacman";
const OUTPUT_MAX_BYTES = 64 * 1_024;
const QUERY_TIMEOUT = "30 seconds";
const PACKAGE_NAME = /^[a-z0-9@_+][a-z0-9@._+-]*$/i;
/** pkexec's own exit codes: the dialog was closed, or no one may or can answer it. */
const PKEXEC_DISMISSED = 126;
const PKEXEC_UNAUTHORIZED = 127;

export class PacmanUpdateError extends Schema.TaggedError<PacmanUpdateError>()(
  "PacmanUpdateError",
  { message: Schema.String },
) {}

interface PacmanRelease {
  readonly name: string;
  /** As pacman writes it, such as `1:2.7.0-1`. */
  readonly version: string;
  readonly url: string;
}

type PacmanServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

/** The CLI's own version, without pacman's epoch and package release. */
export function upstreamPacmanVersion(version: string): string {
  return version.replace(/^\d+:/, "").replace(/-[^-]+$/, "");
}

const run = Effect.fn("pacman.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  onLine?: (line: string) => Effect.Effect<void>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      stdin: "ignore",
      // Output is read, so it must not be translated.
      env: { ...stripAppImageRuntimeEnv(yield* HostProcess.Environment), LC_ALL: "C" },
      extendEnv: true,
    }),
  );
  yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
  const report = <E>(stream: Stream.Stream<Uint8Array, E>) =>
    onLine === undefined
      ? stream
      : stream.pipe(
          Stream.tap((chunk) => {
            const line = new TextDecoder()
              .decode(chunk)
              .split(/[\r\n]+/)
              .map((part) => part.trim())
              .findLast((part) => part !== "");
            return line ? onLine(line.slice(0, 200)) : Effect.void;
          }),
        );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectUint8StreamText({ stream: report(child.stdout), maxBytes: OUTPUT_MAX_BYTES }),
      collectUint8StreamText({ stream: child.stderr, maxBytes: OUTPUT_MAX_BYTES }),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  return { stdout: stdout.text, stderr: stderr.text, exitCode: Number(exitCode) };
}, Effect.scoped);

/** A query's output, or null when it failed. */
const query = (command: string, args: ReadonlyArray<string>) =>
  run(command, args).pipe(
    Effect.timeout(QUERY_TIMEOUT),
    Effect.map((result) => (result.exitCode === 0 ? result.stdout : null)),
    Effect.catchCause((cause) =>
      Effect.logDebug("pacman query failed", { command, cause }).pipe(Effect.as(null)),
    ),
  );

const releaseLines = (output: string) => output.split("\n").map((line) => line.trim().split(" "));

/** One sync at a time: providers of one repository share its database. */
const syncing = Semaphore.makeUnsafe(1);

/** What the package server offers now, or null when it cannot be reached. */
const latestRelease = Effect.fn("pacman.latestRelease")(
  function* (repository: string, name: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(
      yield* HostProcess.HomeDirectory,
      ".cache",
      "t5code",
      "pacman",
      repository,
    );
    const servers = yield* query(PACMAN_CONF, ["--repo", repository]);
    if (servers === null) return null;
    const config = path.join(directory, "pacman.conf");
    // An empty package cache makes pacman name the download instead of a file it already has.
    const cache = path.join(directory, "cache");
    yield* fileSystem.makeDirectory(cache, { recursive: true });
    yield* fileSystem.writeFileString(
      config,
      `[options]\nArchitecture = auto\nSigLevel = Required DatabaseOptional\n[${repository}]\n${servers}`,
    );
    // Only this app writes here, so a lock is one that a killed check left.
    yield* fileSystem.remove(path.join(directory, "db.lck"), { force: true });
    const database = ["--config", config, "--dbpath", directory];
    const synced = yield* query(FAKEROOT, [
      "--",
      PACMAN,
      "-Sy",
      ...database,
      "--logfile",
      "/dev/null",
    ]);
    if (synced === null) return null;
    const printed = yield* query(PACMAN, [
      "-Spdd",
      ...database,
      "--cachedir",
      cache,
      "--print-format",
      "%n %v %l",
      name,
    ]);
    const [, version, url] = releaseLines(printed ?? "").find(([found]) => found === name) ?? [];
    return version && url?.startsWith("https://")
      ? ({ name, version, url } satisfies PacmanRelease)
      : null;
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not ask the pacman server for a release", { cause }).pipe(
      Effect.as(null),
    ),
  ),
  (effect) => syncing.withPermits(1)(effect),
);

/** The CLIs of this server's providers, so one password prompt updates them all. */
const managedPackages = new Map<string, string>();

const isOutdated = Effect.fn("pacman.isOutdated")(function* (release: PacmanRelease) {
  const installed = yield* query(PACMAN, ["-Q", release.name]);
  const version = installed?.trim().split(" ")[1];
  if (!version) return false;
  return Number(yield* query(VERCMP, [release.version, version])) > 0;
});

const update = Effect.fn("pacman.update")(function* (
  name: string,
  onProgress: (message: string) => Effect.Effect<void>,
) {
  const releases = yield* Effect.forEach([...managedPackages], ([known, repository]) =>
    latestRelease(repository, known),
  );
  if (!releases.some((release) => release?.name === name)) {
    return yield* new PacmanUpdateError({
      message: "Could not reach the package server. Check the network connection and try again.",
    });
  }
  const outdated = yield* Effect.filter(
    releases.filter((release) => release !== null),
    isOutdated,
  );
  if (outdated.length === 0) return;
  yield* onProgress("Waiting for your password on this computer");
  // The files come from the server by address, still checked against the distribution's keys. That
  // leaves the system's package list alone, which `pacman -Sy` would move ahead of the system.
  const result = yield* run(
    PKEXEC,
    [PACMAN, "-U", "--noconfirm", "--noprogressbar", ...outdated.map(({ url }) => url)],
    onProgress,
  ).pipe(Effect.mapError((cause) => new PacmanUpdateError({ message: cause.message })));
  if (result.exitCode === 0) return;
  const reason = result.stderr
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line.startsWith("error:"));
  return yield* new PacmanUpdateError({
    message:
      result.exitCode === PKEXEC_DISMISSED
        ? "The password prompt was closed, so nothing was updated."
        : result.exitCode === PKEXEC_UNAUTHORIZED
          ? "This computer did not allow the update. Confirm it with your password on its desktop."
          : `pacman could not install the update${reason ? `: ${reason.slice("error:".length).trim()}` : "."}`,
  });
});

/** Null when pacman does not own the executable. */
export const resolvePacmanProviderMaintenance = Effect.fn("resolvePacmanProviderMaintenance")(
  function* (
    owner: { readonly provider: ProviderDriverKind; readonly packageName: string | null },
    context: { readonly realCommandPath: string; readonly platform: NodeJS.Platform },
  ): Effect.fn.Return<ProviderMaintenanceCapabilities | null, never, PacmanServices> {
    if (context.platform !== "linux" || !/^\/(?:usr|opt)\//.test(context.realCommandPath)) {
      return null;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const exists = (file: string) =>
      fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false));
    if (!(yield* exists(PACMAN))) return null;
    const name = (yield* query(PACMAN, ["-Qqo", context.realCommandPath]))?.trim();
    if (!name || !PACKAGE_NAME.test(name)) return null;
    const manual = {
      ...owner,
      update: null,
      installPath: context.realCommandPath,
    } satisfies ProviderMaintenanceCapabilities;
    // A package built from the AUR has no repository to update it from.
    const listed = yield* query(PACMAN, ["-Spdd", "--print-format", "%n %r", name]);
    const repository = releaseLines(listed ?? "").find(([found]) => found === name)?.[1];
    if (!repository || !PACKAGE_NAME.test(repository)) return manual;
    const canUpdate = (yield* Effect.forEach([FAKEROOT, PKEXEC], exists)).every(Boolean);
    if (!canUpdate) return { ...manual, manualCommand: `sudo pacman -S ${name}` };

    managedPackages.set(name, repository);
    const services = yield* Effect.context<PacmanServices>();
    return {
      ...manual,
      manualCommand: `sudo pacman -S ${name}`,
      // The distribution can trail npm, and only its own release can be installed.
      latestVersion: null,
      latestVersionCacheKey: ["pacman", repository, name].join("\0"),
      lookupLatestVersion: latestRelease(repository, name).pipe(
        Effect.map((release) => release && upstreamPacmanVersion(release.version)),
        Effect.provideContext(services),
      ),
      managedUpdate: {
        lockKey: PACMAN_UPDATE_LOCK_KEY,
        asksForPassword: true,
        run: (onProgress) => update(name, onProgress).pipe(Effect.provideContext(services)),
      },
    };
  },
);
