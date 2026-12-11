//! Packs the release builds of `t5-ui` and `t5-server` into the installer. Build those first
//! (`cargo build --release -p t5-ui -p t5-server`), then `cargo build --release -p t5-setup`;
//! `T5_SETUP_PAYLOAD` names another folder to take them from.

use std::io::Write;
use std::path::PathBuf;

/// Source file in the payload folder, and its name once installed.
const FILES: [(&str, &str); 2] = [
    ("t5-ui.exe", "T5 Code.exe"),
    ("t5-server.exe", "t5-server.exe"),
];

fn main() {
    println!("cargo:rerun-if-changed=icon.rc");
    println!("cargo:rerun-if-changed=icon.ico");
    println!("cargo:rerun-if-env-changed=T5_SETUP_PAYLOAD");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        embed_resource::compile("icon.rc", embed_resource::NONE)
            .manifest_optional()
            .expect("icon resource");
    }

    let manifest = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("manifest dir"));
    let folder = std::env::var_os("T5_SETUP_PAYLOAD")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest.join("../../target/release"));
    // Each file: name length (u16), name, packed length (u64), deflated bytes. Missing files
    // leave the payload empty; the installer then says it was built without the app.
    let mut payload = Vec::new();
    let mut complete = true;
    for (source, installed) in FILES {
        let path = folder.join(source);
        println!("cargo:rerun-if-changed={}", path.display());
        match std::fs::read(&path) {
            Ok(bytes) => {
                let mut encoder =
                    flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::best());
                encoder.write_all(&bytes).expect("deflate");
                let packed = encoder.finish().expect("deflate");
                payload.extend_from_slice(&(installed.len() as u16).to_le_bytes());
                payload.extend_from_slice(installed.as_bytes());
                payload.extend_from_slice(&(packed.len() as u64).to_le_bytes());
                payload.extend_from_slice(&packed);
            }
            Err(_) => complete = false,
        }
    }
    if !complete {
        println!(
            "cargo:warning=t5-setup: {} lacks t5-ui.exe or t5-server.exe; the installer has no app",
            folder.display()
        );
        payload.clear();
    }
    // The app's own version, shown in Settings > Apps.
    let app_manifest = manifest.join("../t5-ui/Cargo.toml");
    println!("cargo:rerun-if-changed={}", app_manifest.display());
    let version = std::fs::read_to_string(&app_manifest)
        .ok()
        .and_then(|text| {
            text.lines().find_map(|line| {
                line.strip_prefix("version = \"")?
                    .strip_suffix('"')
                    .map(str::to_owned)
            })
        })
        .unwrap_or_else(|| "0.0.0".into());
    println!("cargo:rustc-env=T5_APP_VERSION={version}");

    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("out dir"));
    std::fs::write(out.join("payload.bin"), payload).expect("write payload");
}
