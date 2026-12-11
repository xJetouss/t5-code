//! The Windows installer for the native T5 Code (GPUI, no WebView). It installs for this user
//! only, without admin rights, next to "T5 Code Electron":
//!
//! - `%LOCALAPPDATA%\Programs\T5 Code` with `T5 Code.exe`, `t5-server.exe` and
//!   `Uninstall T5 Code.exe` (a copy of this program),
//! - a Start menu and a desktop shortcut named "T5 Code",
//! - an entry under Settings > Apps (`HKCU\...\Uninstall\T5CodeNative`).
//!
//! `/S` installs or uninstalls without dialogs; `--uninstall` removes all of it again. Settings,
//! threads and secrets in the user's home folder stay: they belong to both apps.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::Read;
use std::path::{Path, PathBuf};

const APP_NAME: &str = "T5 Code";
const APP_EXE: &str = "T5 Code.exe";
const UNINSTALLER: &str = "Uninstall T5 Code.exe";
const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\T5CodeNative";
const VERSION: &str = env!("T5_APP_VERSION");
const PAYLOAD: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/payload.bin"));

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let silent = args
        .iter()
        .any(|arg| arg.eq_ignore_ascii_case("/S") || arg == "--silent");
    // `--extract <folder>`: only unpack the app there (a portable copy), no shortcuts or entry.
    if let Some(index) = args.iter().position(|arg| arg == "--extract") {
        let result = args
            .get(index + 1)
            .ok_or_else(|| "--extract needs a folder".to_owned())
            .and_then(|folder| extract(Path::new(folder)));
        if let Err(message) = result {
            eprintln!("{message}");
            std::process::exit(1);
        }
        return;
    }
    let result = if args.iter().any(|arg| arg == "--uninstall") {
        uninstall(silent)
    } else {
        install(silent)
    };
    if let Err(message) = result {
        if !silent {
            ui::error(&message);
        }
        eprintln!("{message}");
        std::process::exit(1);
    }
}

/// The files in the payload: installed name and contents.
fn unpack() -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut files = Vec::new();
    let mut rest = PAYLOAD;
    let broken = || "This installer is damaged. Please download it again.".to_owned();
    while !rest.is_empty() {
        let name_length = u16::from_le_bytes(rest.get(..2).ok_or_else(broken)?.try_into().unwrap());
        rest = &rest[2..];
        let name = rest.get(..name_length as usize).ok_or_else(broken)?;
        let name = String::from_utf8(name.to_vec()).map_err(|_| broken())?;
        rest = &rest[name_length as usize..];
        let packed_length =
            u64::from_le_bytes(rest.get(..8).ok_or_else(broken)?.try_into().unwrap());
        rest = &rest[8..];
        let packed = rest.get(..packed_length as usize).ok_or_else(broken)?;
        rest = &rest[packed_length as usize..];
        let mut bytes = Vec::new();
        flate2::read::DeflateDecoder::new(packed)
            .read_to_end(&mut bytes)
            .map_err(|_| broken())?;
        files.push((name, bytes));
    }
    if files.is_empty() {
        return Err("This installer was built without T5 Code.".into());
    }
    Ok(files)
}

fn extract(folder: &Path) -> Result<(), String> {
    std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
    for (name, bytes) in unpack()? {
        write_file(&folder.join(&name), &bytes).map_err(|error| format!("{name}: {error}"))?;
    }
    Ok(())
}

fn install_dir() -> Result<PathBuf, String> {
    std::env::var_os("LOCALAPPDATA")
        .map(|base| PathBuf::from(base).join("Programs").join(APP_NAME))
        .ok_or_else(|| "LOCALAPPDATA is not set.".into())
}

/// Writes next to the target, then replaces it, so a failed write never leaves half a file.
fn write_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let partial = path.with_extension("partial");
    std::fs::write(&partial, bytes)?;
    std::fs::rename(&partial, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&partial);
    })
}

fn install(silent: bool) -> Result<(), String> {
    let files = unpack()?;
    let dir = install_dir()?;
    if !silent
        && !ui::confirm(&format!(
            "Install {APP_NAME} {VERSION} (native, no WebView)?\n\nIt goes to {} and installs next to T5 Code Electron; your settings and threads are shared.",
            dir.display()
        ))
    {
        return Ok(());
    }
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("Cannot create {}: {error}", dir.display()))?;

    let mut size = 0u64;
    for (name, bytes) in &files {
        let path = dir.join(name);
        loop {
            match write_file(&path, bytes) {
                Ok(()) => break,
                Err(error) => {
                    let message = format!(
                        "Cannot write {}: {error}\n\nIs T5 Code still open? Close it and try again.",
                        path.display()
                    );
                    if silent || !ui::retry(&message) {
                        return Err(message);
                    }
                }
            }
        }
        size += bytes.len() as u64;
    }
    // The uninstaller is this program; not when it already runs from there.
    let uninstaller = dir.join(UNINSTALLER);
    let me = std::env::current_exe().map_err(|error| error.to_string())?;
    if !same_file(&me, &uninstaller) {
        let bytes = std::fs::read(&me).map_err(|error| error.to_string())?;
        write_file(&uninstaller, &bytes)
            .map_err(|error| format!("Cannot write {}: {error}", uninstaller.display()))?;
        size += bytes.len() as u64;
    }
    // Left by the earlier script installer.
    let _ = std::fs::remove_file(dir.join("install.ps1"));

    let exe = dir.join(APP_EXE);
    platform::shortcuts(&exe, &dir)
        .map_err(|error| format!("Cannot create the shortcuts: {error}"))?;
    platform::register(&exe, &dir, &uninstaller, size / 1024)
        .map_err(|error| format!("Cannot add T5 Code to Settings > Apps: {error}"))?;

    if !silent && ui::confirm(&format!("{APP_NAME} {VERSION} is installed. Start it now?")) {
        let _ = std::process::Command::new(&exe).current_dir(&dir).spawn();
    }
    Ok(())
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn uninstall(silent: bool) -> Result<(), String> {
    let dir = install_dir()?;
    if !silent
        && !ui::confirm(&format!(
            "Remove {APP_NAME} (native)?\n\nSettings, threads and T5 Code Electron stay."
        ))
    {
        return Ok(());
    }
    for name in [APP_EXE, "t5-server.exe"] {
        let path = dir.join(name);
        loop {
            match std::fs::remove_file(&path) {
                Ok(()) => break,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                Err(error) => {
                    let message = format!(
                        "Cannot remove {}: {error}\n\nIs T5 Code still open? Close it and try again.",
                        path.display()
                    );
                    if silent || !ui::retry(&message) {
                        return Err(message);
                    }
                }
            }
        }
    }
    let _ = std::fs::remove_file(dir.join("install.ps1"));
    platform::remove_shortcuts();
    platform::unregister();
    // A running program cannot delete itself: a hidden shell removes it and the folder after
    // this process ends.
    let me = std::env::current_exe().map_err(|error| error.to_string())?;
    if same_file(&me, &dir.join(UNINSTALLER)) {
        platform::delete_after_exit(&me, &dir);
    } else {
        let _ = std::fs::remove_file(dir.join(UNINSTALLER));
        let _ = std::fs::remove_dir(&dir);
    }
    if !silent {
        ui::info(&format!("{APP_NAME} (native) was removed."));
    }
    Ok(())
}

#[cfg(windows)]
mod ui {
    use windows::Win32::UI::WindowsAndMessaging::{
        IDOK, IDRETRY, IDYES, MB_ICONERROR, MB_ICONINFORMATION, MB_ICONQUESTION, MB_OK,
        MB_RETRYCANCEL, MB_YESNO, MESSAGEBOX_STYLE, MessageBoxW,
    };
    use windows::core::HSTRING;

    fn show(text: &str, style: MESSAGEBOX_STYLE) -> i32 {
        let title = HSTRING::from(format!("{} Setup", super::APP_NAME));
        unsafe { MessageBoxW(None, &HSTRING::from(text), &title, style).0 }
    }

    pub fn confirm(text: &str) -> bool {
        show(text, MB_YESNO | MB_ICONQUESTION) == IDYES.0
    }

    pub fn retry(text: &str) -> bool {
        show(text, MB_RETRYCANCEL | MB_ICONERROR) == IDRETRY.0
    }

    pub fn error(text: &str) {
        show(text, MB_OK | MB_ICONERROR);
    }

    pub fn info(text: &str) {
        let _ = show(text, MB_OK | MB_ICONINFORMATION) == IDOK.0;
    }
}

#[cfg(windows)]
mod platform {
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};

    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoTaskMemFree, IPersistFile,
    };
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_DWORD, REG_OPTION_NON_VOLATILE, REG_SZ,
        RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegSetValueExW,
    };
    use windows::Win32::System::Threading::CREATE_NO_WINDOW;
    use windows::Win32::UI::Shell::{
        FOLDERID_Desktop, FOLDERID_Programs, IShellLinkW, KF_FLAG_DEFAULT, SHGetKnownFolderPath,
        ShellLink,
    };
    use windows::core::{GUID, HSTRING, Interface};

    fn known_folder(id: &GUID) -> Option<PathBuf> {
        unsafe {
            let path = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
            let text = path.to_string().ok();
            CoTaskMemFree(Some(path.0 as *const _));
            text.map(PathBuf::from)
        }
    }

    fn shortcut_paths() -> Vec<PathBuf> {
        [&FOLDERID_Programs, &FOLDERID_Desktop]
            .into_iter()
            .filter_map(known_folder)
            .map(|folder| folder.join(format!("{}.lnk", super::APP_NAME)))
            .collect()
    }

    pub fn shortcuts(exe: &Path, dir: &Path) -> windows::core::Result<()> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            for path in shortcut_paths() {
                let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
                link.SetPath(&HSTRING::from(exe.as_os_str()))?;
                link.SetWorkingDirectory(&HSTRING::from(dir.as_os_str()))?;
                link.SetIconLocation(&HSTRING::from(exe.as_os_str()), 0)?;
                link.SetDescription(&HSTRING::from("T5 Code (native)"))?;
                let file: IPersistFile = link.cast()?;
                file.Save(&HSTRING::from(path.as_os_str()), true)?;
            }
        }
        Ok(())
    }

    pub fn remove_shortcuts() {
        for path in shortcut_paths() {
            let _ = std::fs::remove_file(path);
        }
    }

    fn wide(text: &str) -> Vec<u8> {
        text.encode_utf16()
            .chain([0])
            .flat_map(u16::to_le_bytes)
            .collect()
    }

    pub fn register(
        exe: &Path,
        dir: &Path,
        uninstaller: &Path,
        size_kb: u64,
    ) -> Result<(), String> {
        let uninstall = format!("\"{}\" --uninstall", uninstaller.display());
        let quiet = format!("\"{}\" --uninstall /S", uninstaller.display());
        let strings = [
            ("DisplayName", super::APP_NAME.to_owned()),
            ("DisplayVersion", super::VERSION.to_owned()),
            ("Publisher", "T5 Code (fork)".to_owned()),
            ("DisplayIcon", format!("{},0", exe.display())),
            ("InstallLocation", dir.display().to_string()),
            ("UninstallString", uninstall),
            ("QuietUninstallString", quiet),
        ];
        let numbers = [
            ("NoModify", 1u32),
            ("NoRepair", 1),
            ("EstimatedSize", u32::try_from(size_kb).unwrap_or(u32::MAX)),
        ];
        unsafe {
            let mut key = HKEY::default();
            let status = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                &HSTRING::from(super::UNINSTALL_KEY),
                None,
                None,
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                None,
                &mut key,
                None,
            );
            if status != ERROR_SUCCESS {
                return Err(format!("registry error {}", status.0));
            }
            let mut result = Ok(());
            for (name, value) in strings {
                let status =
                    RegSetValueExW(key, &HSTRING::from(name), None, REG_SZ, Some(&wide(&value)));
                if status != ERROR_SUCCESS {
                    result = Err(format!("registry error {} for {name}", status.0));
                }
            }
            for (name, value) in numbers {
                let status = RegSetValueExW(
                    key,
                    &HSTRING::from(name),
                    None,
                    REG_DWORD,
                    Some(&value.to_le_bytes()),
                );
                if status != ERROR_SUCCESS {
                    result = Err(format!("registry error {} for {name}", status.0));
                }
            }
            let _ = RegCloseKey(key);
            result
        }
    }

    pub fn unregister() {
        unsafe {
            let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(super::UNINSTALL_KEY));
        }
    }

    pub fn delete_after_exit(me: &Path, dir: &Path) {
        let script = format!(
            "ping -n 3 127.0.0.1 >nul & del /f /q \"{}\" & rmdir \"{}\"",
            me.display(),
            dir.display()
        );
        let _ = std::process::Command::new("cmd.exe")
            .arg("/c")
            .raw_arg(script)
            .current_dir(std::env::temp_dir())
            .creation_flags(CREATE_NO_WINDOW.0)
            .spawn();
    }
}

#[cfg(not(windows))]
mod ui {
    pub fn confirm(_: &str) -> bool {
        true
    }
    pub fn retry(_: &str) -> bool {
        false
    }
    pub fn error(_: &str) {}
    pub fn info(_: &str) {}
}

#[cfg(not(windows))]
mod platform {
    use std::path::Path;
    pub fn shortcuts(_: &Path, _: &Path) -> Result<(), String> {
        Err("The installer is for Windows.".into())
    }
    pub fn remove_shortcuts() {}
    pub fn register(_: &Path, _: &Path, _: &Path, _: u64) -> Result<(), String> {
        Err("The installer is for Windows.".into())
    }
    pub fn unregister() {}
    pub fn delete_after_exit(_: &Path, _: &Path) {}
}
