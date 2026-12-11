# Installs the native Rust "T5 Code" (GPUI, no WebView) for this user, next to "T5 Code Electron":
# %LOCALAPPDATA%\Programs\T5 Code, a Start menu and desktop shortcut, and an entry under
# Settings > Apps. Run after `cargo build --release -p t5-ui -p t5-server` in native/.
# `-Uninstall` removes all of it again.
param([switch]$Uninstall)
$ErrorActionPreference = "Stop"

$target = Join-Path $env:LOCALAPPDATA "Programs\T5 Code"
$exe = Join-Path $target "T5 Code.exe"
$startMenu = Join-Path ([Environment]::GetFolderPath("Programs")) "T5 Code.lnk"
$desktop = Join-Path ([Environment]::GetFolderPath("Desktop")) "T5 Code.lnk"
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\T5CodeNative"

Get-Process -Name "T5 Code" -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -eq $exe } |
  ForEach-Object { $_.CloseMainWindow() | Out-Null; $_.WaitForExit(5000) | Out-Null }

if ($Uninstall) {
  Remove-Item $startMenu, $desktop -ErrorAction SilentlyContinue
  Remove-Item $uninstallKey -Recurse -ErrorAction SilentlyContinue
  # Not the folder this script may run from: remove the executables, then the folder if empty.
  Remove-Item (Join-Path $target "*.exe") -ErrorAction SilentlyContinue
  Write-Output "T5 Code (Rust) removed."
  return
}

$release = Join-Path $PSScriptRoot "..\..\target\release"
New-Item -ItemType Directory -Force $target | Out-Null
Copy-Item (Join-Path $release "t5-ui.exe") $exe -Force
Copy-Item (Join-Path $release "t5-server.exe") (Join-Path $target "t5-server.exe") -Force
Copy-Item $PSCommandPath (Join-Path $target "install.ps1") -Force

$shell = New-Object -ComObject WScript.Shell
foreach ($path in @($startMenu, $desktop)) {
  $link = $shell.CreateShortcut($path)
  $link.TargetPath = $exe
  $link.WorkingDirectory = $target
  $link.IconLocation = "$exe,0"
  $link.Description = "T5 Code (native)"
  $link.Save()
}

New-Item -Path $uninstallKey -Force | Out-Null
$uninstallCommand = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $target 'install.ps1')`" -Uninstall"
@{
  DisplayName = "T5 Code"
  DisplayVersion = "0.1.0"
  Publisher = "T5 Code (fork)"
  DisplayIcon = "$exe,0"
  InstallLocation = $target
  UninstallString = $uninstallCommand
  NoModify = 1
  NoRepair = 1
}.GetEnumerator() | ForEach-Object {
  $type = if ($_.Value -is [int]) { "DWord" } else { "String" }
  New-ItemProperty -Path $uninstallKey -Name $_.Key -Value $_.Value -PropertyType $type -Force | Out-Null
}
Write-Output "T5 Code (Rust) installed in $target"
