// T5 Code: Electron's relaunch helper runs from the AppImage mount and dies (SIGBUS) when the mount
// goes away with the app. A system shell outside the mount waits for this process instead.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the child must outlive the app and its scopes.
import * as NodeChildProcess from "node:child_process";

// Chromium leaves descriptors open across exec: sockets, and the pipe that keeps the old mount up.
// Only bash (Arch's sh) can close numbers above 9; elsewhere they stay open, which is harmless.
const WAIT_THEN_RUN = `
pid=$1; shift
if [ -n "$BASH_VERSION" ]; then
  for fd in /proc/self/fd/*; do
    fd=\${fd##*/}
    if [ "$fd" -gt 2 ]; then eval "exec $fd>&-"; fi
  done 2>/dev/null
fi
while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done
exec "$@"
`;

/** Starts `appImage` once process `pid` is gone; every value is an argument, never shell text. */
export function relaunchAppImageAfterExit(
  appImage: string,
  args: ReadonlyArray<string>,
  pid: number,
) {
  const child = NodeChildProcess.spawn(
    "/bin/sh",
    ["-c", WAIT_THEN_RUN, "t5-relaunch", String(pid), appImage, ...args],
    { detached: true, stdio: "ignore" },
  );
  // Without a listener a failed spawn would crash the shutdown.
  child.on("error", () => {});
  child.unref();
}
