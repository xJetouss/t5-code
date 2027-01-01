import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  describeSystemMonitorApp,
  listSystemMonitorApps,
  parseExec,
  systemMonitorCommands,
} from "./systemMonitorApps.ts";

const entry = (lines: string) => `[Desktop Entry]\nType=Application\n${lines}\n`;

describe("parseExec", () => {
  it("drops placeholders and keeps quoted arguments whole", () => {
    assert.deepEqual(parseExec('"/opt/My App/run" --title="a \\"b\\"" 100%% %U'), [
      "/opt/My App/run",
      '--title=a "b"',
      "100%",
    ]);
    assert.deepEqual(parseExec("flatpak run --file-forwarding io.app @@u %U @@"), [
      "flatpak",
      "run",
      "--file-forwarding",
      "io.app",
    ]);
  });
});

describe("system monitor apps", () => {
  it.effect("lists visible monitors, with the user's entry replacing the system one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const user = `${root}/user/applications`;
      const system = `${root}/system/applications`;
      yield* fs.makeDirectory(user, { recursive: true });
      yield* fs.makeDirectory(system, { recursive: true });
      yield* fs.writeFileString(
        `${system}/btop.desktop`,
        entry("Name=btop++\nExec=btop\nTerminal=true\nCategories=System;Monitor;"),
      );
      yield* fs.writeFileString(
        `${system}/gone.desktop`,
        entry("Name=Gone\nExec=gone\nCategories=Monitor;"),
      );
      yield* fs.writeFileString(
        `${user}/gone.desktop`,
        entry("Name=Gone\nExec=gone\nCategories=Monitor;\nNoDisplay=true"),
      );
      yield* fs.writeFileString(
        `${system}/editor.desktop`,
        entry("Name=Editor\nExec=editor %F\nCategories=Utility;"),
      );
      const apps = yield* listSystemMonitorApps({
        platform: "linux",
        homeDirectory: `${root}/home`,
        env: { XDG_DATA_HOME: `${root}/user`, XDG_DATA_DIRS: `${root}/system` },
      });
      assert.deepInclude(apps, { path: `${system}/btop.desktop`, name: "btop++" });
      assert.isFalse(apps.some((app) => app.name === "Gone" || app.name === "Editor"));

      const btop = { path: `${system}/btop.desktop`, name: "btop++" };
      assert.deepEqual((yield* systemMonitorCommands("linux", btop)).slice(0, 2), [
        ["omarchy-launch-tui", "btop"],
        ["xdg-terminal-exec", "btop"],
      ]);
      const editor = yield* describeSystemMonitorApp(`${system}/editor.desktop`);
      assert.deepEqual((yield* systemMonitorCommands("linux", editor))[0], ["editor"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back to the automatic monitors when the chosen entry is gone", () =>
    Effect.gen(function* () {
      const missing = { path: "/nonexistent/app.desktop", name: "App" };
      assert.deepEqual(
        yield* systemMonitorCommands("linux", missing),
        yield* systemMonitorCommands("linux", null),
      );
      const program = { path: "C:\\Tools\\procexp.exe", name: "procexp" };
      assert.deepEqual(yield* systemMonitorCommands("win32", program), [
        ["C:\\Tools\\procexp.exe"],
        ["taskmgr.exe"],
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
