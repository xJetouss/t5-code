#!/usr/bin/env bash
# T5 Code: build the Android app (APK) locally. Usage: bash scripts/t5-android.sh <version>
# Needs the Android SDK (with CMake 3.31+, whose ninja handles long Windows paths) and a JDK 21,
# e.g. Android Studio's. Writes <release dir>/T5-Code-android.apk.
set -euo pipefail

version="${1:?usage: t5-android.sh <version>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${T5_RELEASE_OUTPUT_DIR:-${root}/../release}"
sdk="${ANDROID_HOME:-${LOCALAPPDATA:-$HOME/AppData/Local}/Android/Sdk}"
sdk="${sdk//\\//}"
cmake_dir="$(ls -d "$sdk"/cmake/3.3* 2>/dev/null | sort -V | tail -1)"
[[ -n "$cmake_dir" ]] || { echo "Install CMake 3.31+ with the Android SDK manager" >&2; exit 1; }

export ANDROID_HOME="$sdk"
export JAVA_HOME="${JAVA_HOME:-C:/Program Files/Android/Android Studio/jbr}"
export APP_VARIANT=production EXPO_NO_GIT_STATUS=1 T3CODE_MOBILE_VERSION="$version"
# Over-the-air updates are off in T5, so the runtime version need not be a source fingerprint.
export MOBILE_VERSION_POLICY=appVersion
export NODE_OPTIONS="--max-old-space-size=8192"

cd "$root/apps/mobile"
./node_modules/.bin/expo prebuild --clean --platform android --no-install
printf 'sdk.dir=%s\ncmake.dir=%s\n' "${sdk/:/\\:}" "${cmake_dir/:/\\:}" > android/local.properties
# Native modules that pin an older CMake use the newer one too.
for gradle in "$root"/node_modules/.pnpm/*/node_modules/*/android/build.gradle; do
  grep -q 'version "3.22.1"' "$gradle" && sed -i "s/version \"3.22.1\"/version \"${cmake_dir##*/}\"/" "$gradle"
done

cd android
./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
mkdir -p "$out"
cp app/build/outputs/apk/release/app-release.apk "$out/T5-Code-android.apk"
echo "$out/T5-Code-android.apk"
