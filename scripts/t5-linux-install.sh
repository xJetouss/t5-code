#!/usr/bin/env bash
# T5 Code: build the Linux AppImage on this machine and install it for the current user:
# ~/.local/opt/t5-code, the `t5code` command and an app launcher entry. Needs the Node and pnpm
# versions from package.json, and `pnpm install`. Usage: bash scripts/t5-linux-install.sh [version]
# Without a version it takes the next one. A running T5 Code closes and opens again as the new
# version; this works from an agent or terminal inside it too. T5_SKIP_BUILD=1 installs the AppImage
# of an earlier build, T5_NO_RESTART=1 leaves the running app alone until its next start.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
base="$(cd "$root/.." && pwd)"
[[ -f "$base/tools/linux/env.sh" ]] && . "$base/tools/linux/env.sh"
out="${T5_RELEASE_OUTPUT_DIR:-$base/release/linux}"
export PATH="$root/node_modules/.bin:$PATH"
# Started inside T5 Code, this shell carries the app's own settings; the build must not see them.
unset ELECTRON_RUN_AS_NODE APPIMAGE APPDIR ARGV0 OWD NODE_OPTIONS
for name in $(compgen -e | grep -E '^(T3CODE_|VITE_)' || true); do unset "$name"; done

version="${1:-}"
if [[ -z "$version" ]]; then
  last="$(ls "$out" 2>/dev/null | sed -nE 's/^T5-Code-([0-9]+\.[0-9]+\.[0-9]+)-x86_64\.AppImage$/\1/p' | sort -V | tail -1)"
  [[ -n "$last" ]] || { echo "usage: t5-linux-install.sh <version> (no earlier build to count from)" >&2; exit 1; }
  version="${last%.*}.$((${last##*.} + 1))"
  [[ "${T5_SKIP_BUILD:-0}" == "1" ]] && version="$last"
fi
export ELECTRON_CACHE="$base/cache/electron" ELECTRON_BUILDER_CACHE="$base/cache/electron-builder-linux"
# This build only has to run here, so it may need the glibc it was built against.
export T5_GLIBC_CEILING="${T5_GLIBC_CEILING:-$(getconf GNU_LIBC_VERSION | cut -d' ' -f2)}"

cd "$root"
# No update feed: T5's releases carry no Linux build to update to.
if [[ "${T5_SKIP_BUILD:-0}" != "1" ]]; then
  T5_DESKTOP_SKIP_DEB=1 T3CODE_DESKTOP_VERSION="$version" T3CODE_DESKTOP_OUTPUT_DIR="$out" \
    node scripts/build-desktop-artifact.ts --platform linux --target AppImage --arch x64
fi

appimage="$(ls -t "$out"/*"$version"*.AppImage | head -1)"
app="$HOME/.local/opt/t5-code"
mkdir -p "$app" "$HOME/.local/bin" "$HOME/.local/share/applications"
# Replaced by rename, so a running copy keeps its file.
install -m755 "$appimage" "$app/T5-Code.AppImage.new"
if [[ -f "$app/T5-Code.AppImage" ]]; then cp -f "$app/T5-Code.AppImage" "$app/T5-Code.AppImage.previous"; fi
mv "$app/T5-Code.AppImage.new" "$app/T5-Code.AppImage"
install -m644 assets/prod/t3-black-web-icon-192x192.png "$app/icon.png"

cat > "$HOME/.local/bin/t5code" <<LAUNCHER
#!/bin/sh
exec "$app/T5-Code.AppImage" "\$@"
LAUNCHER
chmod 755 "$HOME/.local/bin/t5code"

cat > "$HOME/.local/share/applications/t5-code.desktop" <<ENTRY
[Desktop Entry]
Type=Application
Name=T5 Code
Comment=Coding agents and local models
Exec=$HOME/.local/bin/t5code %U
Icon=$app/icon.png
Terminal=false
Categories=Development;
StartupWMClass=com.t3tools.T3Code
ENTRY
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
echo "T5 Code $version is installed: $app/T5-Code.AppImage"

# The server of the installed app names itself here; its parent is the app.
runtime="$HOME/.t3-fork/userdata/server-runtime.json"
server="$(sed -nE 's/.*"pid": ?([0-9]+).*/\1/p' "$runtime" 2>/dev/null | head -1 || true)"
main="$([[ -n "$server" ]] && ps -o ppid= -p "$server" | tr -d ' ' || true)"
if [[ "${T5_NO_RESTART:-0}" == "1" || -z "$main" || "$(readlink "/proc/$main/exe")" != */.mount_*/t3code ]]; then
  echo "It opens as $version on its next start."
  exit 0
fi
# A copy, so an edit to the checkout cannot change the script while it runs.
install -m755 "$root/scripts/t5-linux-restart.sh" "$app/restart.sh"
systemd-run --user --quiet --collect --unit="t5-restart-$(date +%s)" \
  --property="StandardOutput=append:$app/restart.log" --property="StandardError=append:$app/restart.log" \
  "$app/restart.sh" "$main" "$version"
echo "T5 Code closes now and opens again as $version (log: $app/restart.log)."
echo "Threads that were working continue by themselves. Do not run this again after the restart."
