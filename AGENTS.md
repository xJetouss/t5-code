# T5 Code

Fork of T3 Code: Node WebSocket server wrapping provider CLIs, with web and desktop (Electron) clients; the Android app is native Rust in `native/crates/t5-android`.

## Never

- Kill processes by pattern. Kill only PIDs you started.
- Write to the live install (`~/.t3/userdata`, `~/.t3-fork/userdata`). Reading is fine.
- Set `VITE_HTTP_URL` / `VITE_WS_URL` for dev.
- Make a PR or push unless asked.

## Layout

- `apps/server` Effect server, providers, orchestration
- `apps/web` React/Vite UI; `apps/desktop` Electron; `native/` Rust (PC app crates, Android app)
- `packages/contracts` wire schemas; `packages/shared` utils; `packages/client-runtime` shared client state
- `.repos/` vendored read-only references, never edit

## Checks

- `vp run check <paths>` (fmt, lint, types), `vp test run <files>`. No repo-wide runs.
- UI copy: `apps/web/src/i18n/translations`, then `vp run i18n:generate`.
- Comments 1-4 lines, only for non-obvious constraints. No `any`.

## Install on this PC (Linux)

- When the user wants a change in their running app: `bash scripts/t5-linux-install.sh` (~2 min). It builds, installs, then closes and reopens T5 Code, even from a thread inside it. This is the one allowed way to stop the live app.
- Finish everything else first: the restart cuts the turn off, and it continues afterwards. Then only check `serverVersion` in `~/.t3-fork/userdata/server-runtime.json`; never install again just because the turn was cut off.
