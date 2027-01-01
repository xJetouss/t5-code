import { expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolvePacmanProviderMaintenance, upstreamPacmanVersion } from "./pacman.ts";

const SERVER = "https://packages.example/stable";

/** A computer with two CLIs from the `distro` repository and one built by hand. */
function computer(options: { readonly install?: { stderr?: string; exitCode: number } } = {}) {
  const installed = new Map([
    ["opencode", "2.6.7-2"],
    ["claude-code", "1:2.1.0-1"],
    ["handmade", "1.0-1"],
  ]);
  const offered = new Map([
    ["opencode", "2.7.0-1"],
    ["claude-code", "1:2.2.0-1"],
  ]);
  const asRoot: Array<ReadonlyArray<string>> = [];
  const answer = (executable: string, args: ReadonlyArray<string>) => {
    const name = args.at(-1)!;
    switch (`${executable} ${args[0]}`) {
      case "/usr/bin/pacman -Qqo": {
        const owned = name.replace("/usr/bin/", "").replace(/^claude$/, "claude-code");
        return installed.has(owned) ? { stdout: `${owned}\n` } : { exitCode: 1 };
      }
      case "/usr/bin/pacman -Q":
        return { stdout: `${name} ${installed.get(name)}\n` };
      case "/usr/bin/pacman -Spdd": {
        const version = offered.get(name);
        if (!version) return { exitCode: 1 };
        return args.includes("--dbpath")
          ? { stdout: `${name} ${version} ${SERVER}/${name}-${version}.pkg.tar.zst\n` }
          : { stdout: `${name} distro\n` };
      }
      case "/usr/bin/pacman-conf --repo":
        return { stdout: `Server = ${SERVER}\n` };
      case "/usr/bin/fakeroot --":
        return {};
      case `/usr/bin/vercmp ${args[0]}`:
        return { stdout: args[0] === args[1] ? "0\n" : "1\n" };
      case "/usr/bin/pkexec /usr/bin/pacman":
        asRoot.push(args);
        if (options.install) return options.install;
        for (const [cli, version] of offered) installed.set(cli, version);
        return {};
      default:
        throw new Error(`unexpected command: ${executable} ${args.join(" ")}`);
    }
  };
  const spawner = ChildProcessSpawner.make((command) => {
    const { command: executable, args } = command as unknown as {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    };
    const result: { stdout?: string; stderr?: string; exitCode?: number } = answer(
      executable,
      args,
    );
    const code = ChildProcessSpawner.ExitCode(result.exitCode ?? 0);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(result.stdout ?? "")),
        stderr: Stream.encodeText(Stream.make(result.stderr ?? "")),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  const provide = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
    >,
  ) =>
    effect.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(
        Layer.merge(
          Path.layer,
          FileSystem.layerNoop({
            exists: () => Effect.succeed(true),
            makeDirectory: () => Effect.void,
            writeFileString: () => Effect.void,
            remove: () => Effect.void,
          }),
        ),
      ),
    );
  const resolve = (realCommandPath: string) =>
    provide(
      resolvePacmanProviderMaintenance(
        { provider: ProviderDriverKind.make("cli"), packageName: "cli" },
        { realCommandPath, platform: "linux" },
      ),
    );
  return { asRoot, resolve };
}

it("drops pacman's epoch and package release from a version", () => {
  expect(upstreamPacmanVersion("2.7.0-1")).toBe("2.7.0");
  expect(upstreamPacmanVersion("1:2.1.358-1.1")).toBe("2.1.358");
});

it.effect("updates every CLI of the distribution behind one password prompt", () =>
  Effect.gen(function* () {
    const { asRoot, resolve } = computer();
    const openCode = yield* resolve("/usr/bin/opencode");
    const claude = yield* resolve("/usr/bin/claude");
    expect(yield* openCode!.lookupLatestVersion!).toBe("2.7.0");
    expect(yield* claude!.lookupLatestVersion!).toBe("2.2.0");

    yield* openCode!.managedUpdate!.run(() => Effect.void);
    expect(asRoot).toEqual([
      [
        "/usr/bin/pacman",
        "-U",
        "--noconfirm",
        "--noprogressbar",
        `${SERVER}/opencode-2.7.0-1.pkg.tar.zst`,
        `${SERVER}/claude-code-1:2.2.0-1.pkg.tar.zst`,
      ],
    ]);
    // The button updates each provider in turn; the second has nothing left to do.
    yield* claude!.managedUpdate!.run(() => Effect.void);
    expect(asRoot).toHaveLength(1);
  }),
);

it.effect("says why nothing was installed", () =>
  Effect.gen(function* () {
    const failure = (install: { stderr?: string; exitCode: number }) =>
      computer({ install })
        .resolve("/usr/bin/opencode")
        .pipe(
          Effect.flatMap((capabilities) =>
            capabilities!.managedUpdate!.run(() => Effect.void).pipe(Effect.flip),
          ),
          Effect.map((error) => error.message),
        );
    expect(yield* failure({ exitCode: 126 })).toBe(
      "The password prompt was closed, so nothing was updated.",
    );
    expect(
      yield* failure({ exitCode: 1, stderr: "error: failed to prepare transaction (x)\n:: hint" }),
    ).toBe("pacman could not install the update: failed to prepare transaction (x)");
  }),
);

it.effect("leaves CLIs it cannot update to the user", () =>
  Effect.gen(function* () {
    const { resolve } = computer();
    expect(yield* resolve("/home/me/.local/bin/opencode")).toBeNull();
    expect(yield* resolve("/usr/bin/unowned")).toBeNull();
    const handmade = yield* resolve("/usr/bin/handmade");
    expect(handmade).toMatchObject({ update: null, installPath: "/usr/bin/handmade" });
    expect(handmade).not.toHaveProperty("managedUpdate");
  }),
);
