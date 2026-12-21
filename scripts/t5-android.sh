#!/usr/bin/env bash
# T5 Code: build the Android app (APK) locally. Usage: bash scripts/t5-android.sh <version>
# Needs an Android SDK with CMake 3.31+ (its ninja handles long Windows paths) and a JDK 21,
# e.g. Android Studio's. Writes <release dir>/T5-Code-android.apk.
#
# Everything the build downloads or caches stays on this drive, next to the checkout:
#   ../android-home/gradle  Gradle caches (GRADLE_USER_HOME)
#   ../android-home/sdk     SDK packages the build needs (NDK, CMake, build tools, platform)
# Repeat builds reuse the native build and Gradle's build cache; expo prebuild only runs again
# when the app config, its plugins or the dependencies change.
set -euo pipefail

version="${1:?usage: t5-android.sh <version>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${T5_RELEASE_OUTPUT_DIR:-${root}/../release}"
home="${T5_ANDROID_HOME:-${root}/../android-home}"
mkdir -p "$home/gradle" "$home/sdk"
# Windows tools (Gradle, CMake) need E:/... rather than /e/...
home="$(cd "$home" && (pwd -W 2>/dev/null || pwd))"

# SDK on this drive. Licences are copied from the system SDK once so packages install unattended.
sdk="${ANDROID_HOME:-$home/sdk}"
sdk="${sdk//\\//}"
system_sdk="${LOCALAPPDATA:-$HOME/AppData/Local}/Android/Sdk"
system_sdk="${system_sdk//\\//}"
if [[ ! -d "$sdk/licenses" && -d "$system_sdk/licenses" ]]; then cp -r "$system_sdk/licenses" "$sdk/"; fi
cmake_dir="$(ls -d "$sdk"/cmake/3.3* 2>/dev/null | sort -V | tail -1 || true)"
[[ -n "$cmake_dir" ]] || { echo "Put CMake 3.31+ into $sdk/cmake (sdkmanager --sdk_root=$sdk \"cmake;3.31.6\")" >&2; exit 1; }

# Temp files (Metro's cache among them) stay on this drive too.
mkdir -p "$home/../tmp"
tmp="$(cd "$home/../tmp" && (pwd -W 2>/dev/null || pwd))"
export TEMP="$tmp" TMP="$tmp" TMPDIR="$tmp"
export ANDROID_HOME="$sdk" ANDROID_SDK_ROOT="$sdk" GRADLE_USER_HOME="$home/gradle"
export JAVA_HOME="${JAVA_HOME:-C:/Program Files/Android/Android Studio/jbr}"
export APP_VARIANT=production EXPO_NO_GIT_STATUS=1 T3CODE_MOBILE_VERSION="$version"
# Over-the-air updates are off in T5, so the runtime version need not be a source fingerprint.
export MOBILE_VERSION_POLICY=appVersion
# Gradle, CMake and Node share 16 GB here; bigger heaps crashed Node with 0xC0000005.
export NODE_OPTIONS="--max-old-space-size=4096"
# Expo's Gradle steps crashed under Node 26 on Windows; prefer an installed Node 24 when present.
if [[ -x "/c/Program Files/nodejs/node.exe" ]]; then export PATH="/c/Program Files/nodejs:$PATH"; fi

cd "$root/apps/mobile"
# Prebuild again only when what it reads changed; a new version is patched in below instead.
stamp="$(cat app.config.ts package.json "$root/pnpm-lock.yaml" plugins/*.* plugins/lib/* assets/android-* 2>/dev/null | sha1sum | cut -c1-16)"
if [[ ! -f android/.t5-prebuild || "$(cat android/.t5-prebuild)" != "$stamp" ]]; then
  ./node_modules/.bin/expo prebuild --clean --platform android --no-install
  echo "$stamp" > android/.t5-prebuild
fi
version_code="${version##*.}"
version_code="$((2000 + 10#$version_code))"
sed -i -E "s/versionCode [0-9]+/versionCode ${version_code}/; s/versionName \"[^\"]*\"/versionName \"${version}\"/" android/app/build.gradle
# No release lint: it analysed ~47 modules on every build and only reports.
if ! grep -q "checkReleaseBuilds" android/app/build.gradle; then
  sed -i '/^android {/a\    lint { checkReleaseBuilds false }' android/app/build.gradle
fi
printf 'sdk.dir=%s\ncmake.dir=%s\n' "${sdk/:/\\:}" "${cmake_dir/:/\\:}" > android/local.properties
# Smaller, faster release builds: one ABI, shrunk resources, no dev-client inspector, build cache.
props=android/gradle.properties
# A file without a final newline would glue the next property onto its last line.
[[ -z "$(tail -c1 "$props")" ]] || echo >> "$props"
set_prop() {
  if grep -q "^$1=" "$props"; then sed -i "s|^$1=.*|$1=$2|" "$props"; else echo "$1=$2" >> "$props"; fi
}
set_prop reactNativeArchitectures arm64-v8a
set_prop android.enableShrinkResourcesInReleaseBuilds true
set_prop android.enableMinifyInReleaseBuilds true
set_prop EX_DEV_CLIENT_NETWORK_INSPECTOR false
set_prop org.gradle.caching true
set_prop org.gradle.parallel true
# PNG crunching only saves a few KB here but costs minutes.
set_prop android.enablePngCrunchInReleaseBuilds false
set_prop org.gradle.jvmargs "-Xmx4g -XX:MaxMetaspaceSize=1536m -XX:+UseParallelGC"
# Native modules that pin an older CMake use the newer one too.
for gradle in "$root"/node_modules/.pnpm/*/node_modules/*/android/build.gradle; do
  if grep -q 'version "3.22.1"' "$gradle"; then sed -i "s/version \"3.22.1\"/version \"${cmake_dir##*/}\"/" "$gradle"; fi
done

# expo-updates bundles the JS a second time to list its assets. Inside Gradle that Node run
# took 7 minutes and then crashed (0xC0000005) on this machine; on its own it takes about one.
# So it runs here first, into the folder the Gradle task would write, and an init script
# turns the Gradle task off.
updates_dir=android/app/build/generated/assets/createReleaseUpdatesResources
rm -rf "$updates_dir" && mkdir -p "$updates_dir"
entry="$(node -e "require('expo/scripts/resolveAppEntry')" "$(pwd -W)" android absolute)"
node "$(cd node_modules/expo-updates && pwd -W)/utils/build/createUpdatesResources.js"   android "$(pwd -W)" "$(cd "$updates_dir" && pwd -W)" all "$entry" production
[[ -f "$updates_dir/app.manifest" ]] || { echo "expo-updates wrote no app.manifest" >&2; exit 1; }

cd android
# Only the app: `assembleRelease` would also package every library as its own AAR.
# Four workers: more ran AAPT2 into timeouts on a 16 GB machine.
./gradlew :app:assembleRelease --build-cache --max-workers=4 -PreactNativeArchitectures=arm64-v8a \
  --init-script "$root/scripts/t5-android-skip-updates.gradle"
mkdir -p "$out"
cp app/build/outputs/apk/release/app-release.apk "$out/T5-Code-android.apk"
echo "$out/T5-Code-android.apk"
