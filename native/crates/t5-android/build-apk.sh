#!/usr/bin/env bash
# Builds T5 Code for Android (Rust, NativeActivity) into an APK, all from this drive:
#   bash native/crates/t5-android/build-apk.sh [output.apk]
# Needs the Android SDK (build-tools, platform android-34, NDK) and a JDK (javac, apksigner). Signs
# with the Android debug key (~/.android/debug.keystore) unless T5_APK_KEYSTORE,
# T5_APK_KEY_ALIAS and T5_APK_KEYSTORE_PASS name another key.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
native="$(cd "$here/../.." && pwd)"
out="${1:-$native/target/T5-Code-android.apk}"
# On Linux: SDK in ~/Android/Sdk, JDK in ~/Android/jdk.
if [[ "$(uname -s)" == "Linux" ]]; then
  export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
  [[ -x "$HOME/Android/jdk/bin/javac" ]] && export JAVA_HOME="$HOME/Android/jdk" PATH="$HOME/Android/jdk/bin:$PATH"
fi
sdk="${ANDROID_HOME:-${LOCALAPPDATA:-$HOME/AppData/Local}/Android/Sdk}"
sdk="${sdk//\\//}"
ndk="$(ls -d "$sdk"/ndk/* | sort -V | tail -1)"
tools="$(ls -d "$sdk"/build-tools/* | sort -V | tail -1)"
platform="$(ls -d "$sdk"/platforms/android-* | sort -V | tail -1)/android.jar"
bin="$ndk/toolchains/llvm/prebuilt/windows-x86_64/bin"
[[ -d "$bin" ]] || bin="$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin"
version="$(sed -n 's/^version = "\(.*\)"/\1/p' "$here/Cargo.toml" | head -1)"
IFS=. read -r major minor patch <<<"$version"
code=$((major * 10000 + minor * 100 + patch))
ext=""; [[ -f "$bin/aarch64-linux-android26-clang.cmd" ]] && ext=".cmd"

export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$bin/aarch64-linux-android26-clang$ext"
export CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER="$bin/x86_64-linux-android26-clang$ext"
# ring (TLS) compiles C with the NDK's compilers.
export CC_aarch64_linux_android="$bin/aarch64-linux-android26-clang$ext"
export CC_x86_64_linux_android="$bin/x86_64-linux-android26-clang$ext"
export AR_aarch64_linux_android="$bin/llvm-ar${ext:+.exe}"
export AR_x86_64_linux_android="$bin/llvm-ar${ext:+.exe}"
(cd "$native" && cargo build --offline --release -p t5-android --lib \
  --target aarch64-linux-android --target x86_64-linux-android)

work="$native/target/apk"
rm -rf "$work"; mkdir -p "$work/lib/arm64-v8a" "$work/lib/x86_64"
cp "$native/target/aarch64-linux-android/release/libt5_android.so" "$work/lib/arm64-v8a/"
cp "$native/target/x86_64-linux-android/release/libt5_android.so" "$work/lib/x86_64/"

"$tools/aapt2" compile --dir "$here/android/res" -o "$work/res.zip"
"$tools/aapt2" link -o "$work/base.apk" -I "$platform" \
  --manifest "$here/android/AndroidManifest.xml" "$work/res.zip" \
  --java "$work/gen" \
  --min-sdk-version 26 --target-sdk-version 34 \
  --version-code "$code" --version-name "$version"
# The Java classes (the activity with the keyboard's text field, the notification service).
mkdir -p "$work/classes" "$work/dex"
javac --release 11 -nowarn -cp "$platform" -d "$work/classes" \
  $(find "$here/android/java" "$work/gen" -name '*.java')
"$tools/d8${ext:+.bat}" --release --min-api 26 --lib "$platform" --output "$work/dex" \
  $(find "$work/classes" -name '*.class')
cp "$work/dex/classes.dex" "$work/classes.dex"
# Native libraries go in uncompressed.
(cd "$work" && python -c "
import sys, zipfile
with zipfile.ZipFile('base.apk', 'a') as apk:
    apk.write('classes.dex', 'classes.dex')
    for abi in ('arm64-v8a', 'x86_64'):
        name = f'lib/{abi}/libt5_android.so'
        apk.write(name, name, compress_type=zipfile.ZIP_STORED)
")
"$tools/zipalign" -f -p 4 "$work/base.apk" "$work/aligned.apk"
keystore="${T5_APK_KEYSTORE:-$HOME/.android/debug.keystore}"
"$tools/apksigner${ext:+.bat}" sign --ks "$keystore" \
  --ks-key-alias "${T5_APK_KEY_ALIAS:-androiddebugkey}" \
  --ks-pass "pass:${T5_APK_KEYSTORE_PASS:-android}" \
  --out "$out" "$work/aligned.apk"
"$tools/apksigner${ext:+.bat}" verify "$out"
ls -la "$out"
