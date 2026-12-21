#!/usr/bin/env bash
# T5 Code: build the Windows installer and publish it as a GitHub release, which is the feed
# installed copies update from. Usage: bash scripts/t5-release.sh <version> [notes]
set -euo pipefail

version="${1:?usage: t5-release.sh <version> [notes]}"
notes="${2:-T5 Code ${version}}"
repo="${T5_RELEASE_REPOSITORY:-xJetouss/t5-code}"
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${T5_RELEASE_OUTPUT_DIR:-${root}/../release}"

cd "$root"
# Downloads and temp files of the build stay on this drive, next to the checkout.
base="$(mkdir -p "$root/../cache/electron" "$root/../cache/electron-builder" "$root/../tmp" && cd "$root/.." && (pwd -W 2>/dev/null || pwd))"
export ELECTRON_CACHE="$base/cache/electron" ELECTRON_BUILDER_CACHE="$base/cache/electron-builder" TEMP="$base/tmp" TMP="$base/tmp" TMPDIR="$base/tmp"
T3CODE_DESKTOP_VERSION="$version" \
T3CODE_DESKTOP_OUTPUT_DIR="$out" \
T3CODE_DESKTOP_UPDATE_REPOSITORY="$repo" \
  node scripts/build-desktop-artifact.ts --platform win --target nsis

exe="$out/T5-Code-${version}-x64.exe"
# The Android app (the Rust one, ~8 MB); Settings → Connections links to it by this fixed name.
apk="$out/T5-Code-android.apk"
[[ "${T5_SKIP_ANDROID:-0}" == "1" ]] || bash "$root/native/crates/t5-android/build-apk.sh" "$apk"

for file in "$exe" "$exe.blockmap" "$out/latest.yml" "$apk"; do
  [[ -f "$file" ]] || { echo "missing $file" >&2; exit 1; }
done

gh release create "v${version}" --repo "$repo" --title "T5 Code ${version}" --notes "$notes" \
  "$exe" "$exe.blockmap" "$out/latest.yml" "$apk"
