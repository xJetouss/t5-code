/* oxlint-disable t3code/no-global-process-runtime -- Packaging must compare the build host with the executable target. */
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

// afterPack runs before signing and installer creation, against the final ASAR layout.
module.exports = async ({ appOutDir, electronPlatformName, arch, packager }) => {
  if (!["darwin", "win32", "linux"].includes(electronPlatformName)) {
    console.log(`[server-compile-cache] Skipping unsupported target ${electronPlatformName}`);
    return;
  }
  // Generating the cache runs the bundle, and a PR preview's bundle must never run next to signing secrets.
  if (process.env.T3CODE_DESKTOP_UNTRUSTED_BUNDLE === "true") {
    console.log("[server-compile-cache] Skipping untrusted bundle");
    return;
  }
  const targetArch = ["ia32", "x64", "armv7l", "arm64", "universal"][arch];
  const runsWithRosetta =
    electronPlatformName === "darwin" &&
    process.platform === "darwin" &&
    process.arch === "arm64" &&
    targetArch === "x64";
  if (
    electronPlatformName !== process.platform ||
    (targetArch !== process.arch && !runsWithRosetta)
  ) {
    console.log(
      `[server-compile-cache] Skipping unexecutable target ${electronPlatformName}/${targetArch}`,
    );
    return;
  }
  const product = packager.appInfo.productFilename;
  const resources =
    electronPlatformName === "darwin"
      ? path.join(appOutDir, `${product}.app`, "Contents", "Resources")
      : path.join(appOutDir, "resources");
  const executable =
    electronPlatformName === "darwin"
      ? path.join(appOutDir, `${product}.app`, "Contents", "MacOS", product)
      : path.join(
          appOutDir,
          electronPlatformName === "win32" ? `${product}.exe` : packager.executableName,
        );
  const helper = path.join(
    resources,
    "app.asar",
    "apps/desktop/dist-electron/serverCompileCache.cjs",
  );
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  for (const name of Object.keys(env)) {
    if (name.startsWith("NODE_") || name.startsWith("T3CODE_")) delete env[name];
  }
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "t3-release-cache-"));
  env.T3CODE_HOME = state;
  let result;
  try {
    // Run a script file, not -e: -e defines a global __filename of "[eval]", which
    // @effect/platform-node passes to createRequire and fails on.
    const runner = path.join(state, "prepare-server-compile-cache-runner.cjs");
    fs.writeFileSync(
      runner,
      `require(${JSON.stringify(helper)}).generatePreparedServerCache(${JSON.stringify(resources)}).then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})`,
    );
    // T5 Code: on Windows, run a copy beside its runtime files, so the packaged exe is never
    // started: a freshly run exe stays locked (virus scan) while the builder edits it next.
    let runnable = executable;
    if (electronPlatformName === "win32") {
      const copyDir = path.join(state, "runner-app");
      fs.mkdirSync(copyDir);
      for (const entry of fs.readdirSync(appOutDir, { withFileTypes: true })) {
        if (entry.isFile())
          fs.copyFileSync(path.join(appOutDir, entry.name), path.join(copyDir, entry.name));
      }
      runnable = path.join(copyDir, path.basename(executable));
    }
    result = spawnSync(runnable, [runner], { env, encoding: "utf8", timeout: 120000 });
  } finally {
    try {
      fs.rmSync(state, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
    } catch (error) {
      // A copy still locked by a virus scan stays in the temp folder; the build goes on.
      console.warn(`[server-compile-cache] Could not remove ${state}: ${error}`);
    }
  }
  if (result.status !== 0)
    throw new Error(`Server compile cache generation failed: ${result.error || result.stderr}`);
  if (electronPlatformName === "win32") await waitUntilWritable(executable);
  console.log("[server-compile-cache] Prepared server bytecode with packaged Electron");
};

// T5 Code: on Windows the packaged exe can stay locked after the run above (a virus scan of a
// fresh exe, or a process the server bundle left running from it), and signing or editing its
// resources then fails with EBUSY. Wait for it, and stop only processes running this staged exe.
async function waitUntilWritable(executable) {
  const deadline = Date.now() + 60_000;
  let stopped = false;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(executable, "r+"));
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
    if (!stopped && Date.now() > deadline - 50_000) {
      stopped = true;
      for (const pid of processesRunning(executable)) {
        console.log(`[server-compile-cache] Stopping leftover process ${pid} of the staged app`);
        try {
          process.kill(pid);
        } catch {}
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function processesRunning(executable) {
  const script =
    "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $env:T5_STAGED_EXE } | " +
    "ForEach-Object { $_.ProcessId }";
  const listed = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, T5_STAGED_EXE: executable },
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    },
  );
  return String(listed.stdout || "")
    .split(/\s+/)
    .map((value) => Number.parseInt(value, 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}
