// @effect-diagnostics nodeBuiltinImport:off
// T5 Code: the icon Windows Explorer shows for a program (.exe) or shortcut (.lnk), as a 256 px
// PNG, so a project can use its app's own icon. Windows asks the shell for the image
// (IShellItemImageFactory, icon only, never a thumbnail). PNGs are cached by path and file time.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const CACHE_DIR = NodePath.join(
  process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3-fork"),
  "caches",
  "program-icons",
);

const SCRIPT = `param([string]$Path, [string]$Out, [int]$Size = 256)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
public static class T5ShellIcon {
  [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItemImageFactory { [PreserveSig] int GetImage(SIZE size, int flags, out IntPtr phbm); }
  [StructLayout(LayoutKind.Sequential)] struct SIZE { public int cx; public int cy; }
  [StructLayout(LayoutKind.Sequential)] struct BITMAP { public int bmType, bmWidth, bmHeight, bmWidthBytes; public ushort bmPlanes, bmBitsPixel; public IntPtr bmBits; }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory ppv);
  [DllImport("gdi32.dll")] static extern int GetObject(IntPtr h, int c, out BITMAP b);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);
  public static void Save(string path, string output, int size) {
    IShellItemImageFactory factory;
    SHCreateItemFromParsingName(path, IntPtr.Zero, typeof(IShellItemImageFactory).GUID, out factory);
    IntPtr hbm;
    // SIIGBF_BIGGERSIZEOK | SIIGBF_ICONONLY: the icon Explorer shows, never a thumbnail.
    int hr = factory.GetImage(new SIZE { cx = size, cy = size }, 0x1 | 0x4, out hbm);
    if (hr != 0) Marshal.ThrowExceptionForHR(hr);
    try {
      BITMAP info;
      GetObject(hbm, Marshal.SizeOf(typeof(BITMAP)), out info);
      using (var view = new Bitmap(info.bmWidth, info.bmHeight, info.bmWidthBytes, PixelFormat.Format32bppPArgb, info.bmBits))
      using (var copy = new Bitmap(info.bmWidth, info.bmHeight, PixelFormat.Format32bppArgb)) {
        using (var g = Graphics.FromImage(copy)) g.DrawImage(view, 0, 0, info.bmWidth, info.bmHeight);
        copy.RotateFlip(RotateFlipType.RotateNoneFlipY);
        copy.Save(output, ImageFormat.Png);
      }
    } finally { DeleteObject(hbm); }
  }
}
"@
[T5ShellIcon]::Save($Path, $Out, $Size)
`;

let scriptPath: Promise<string> | undefined;

function writeScript(): Promise<string> {
  scriptPath ??= (async () => {
    await NodeFSP.mkdir(CACHE_DIR, { recursive: true });
    const path = NodePath.join(CACHE_DIR, "shell-icon.ps1");
    await NodeFSP.writeFile(path, SCRIPT, "utf8");
    return path;
  })();
  return scriptPath;
}

function run(script: string, source: string, output: string): Promise<boolean> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script,
        "-Path",
        source,
        "-Out",
        output,
      ],
      { timeout: 20_000, windowsHide: true },
      (error) => resolve(!error),
    );
  });
}

/** The program's icon as PNG bytes, or null (missing file, no icon). Windows only. */
export async function programIconPng(path: string): Promise<Uint8Array | null> {
  try {
    const info = await NodeFSP.stat(path);
    const key = NodeCrypto.createHash("sha1")
      .update(`${path.toLowerCase()}|${info.mtimeMs}|${info.size}`)
      .digest("hex");
    const cached = NodePath.join(CACHE_DIR, `${key}.png`);
    try {
      return new Uint8Array(await NodeFSP.readFile(cached));
    } catch {
      // Not made yet.
    }
    const script = await writeScript();
    if (!(await run(script, path, cached))) return null;
    return new Uint8Array(await NodeFSP.readFile(cached));
  } catch {
    return null;
  }
}
