// oxlint-disable effecttsgo/node-builtin-import -- drives real processes and files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it, vi } from "vite-plus/test";

import { relaunchAppImageAfterExit } from "./relaunchAppImage.ts";

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "relaunchAppImageAfterExit",
  () => {
    it("starts the file with its arguments only after the process is gone", async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t5 relaunch-"));
      const app = NodePath.join(dir, "T5 Code.AppImage");
      const out = NodePath.join(dir, "out");
      const running = NodeChildProcess.spawn("sleep", ["30"]);
      NodeFS.writeFileSync(
        app,
        `#!/bin/sh\nkill -0 ${running.pid} 2>/dev/null && printf early > "${out}" || printf '%s|' "$@" > "${out}"\n`,
        {
          mode: 0o755,
        },
      );
      try {
        relaunchAppImageAfterExit(app, ["--flag", "a b; $(id)"], running.pid!);
        // The stand-in app prints this process's fate: it must be gone by the time the file runs.
        running.kill();
        await vi.waitFor(
          () => expect(NodeFS.readFileSync(out, "utf8")).toBe("--flag|a b; $(id)|"),
          {
            timeout: 5_000,
          },
        );
      } finally {
        running.kill();
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
