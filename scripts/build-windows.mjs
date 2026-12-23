import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const src = join(root, "src");
const architecture = process.argv[2] ?? process.arch;
if (process.platform !== "win32" || !["x64","arm64"].includes(architecture))
  throw Error("Build with Node.js 22+ on 64-bit Windows. Specify x64 or arm64.");
const framework = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319");
const output = resolve(process.env.ORS_BUILD_OUT ?? join(root,"dist"));
const version = readFileSync(join(src,"macos/Info.plist"),"utf8")
  .match(/CFBundleShortVersionString<\/key>\s*<string>([\w.-]+)<\/string>/)?.[1];
if (!version) throw Error("Missing application version");

// The ICNS and ICO containers can carry identical lossless PNG resources.
function windowsIcon() {
  const source = readFileSync(join(src, "macos/AppIcon.icns"));
  const images = [];
  for (let position = 8; position + 8 <= source.length;) {
    const kind = source.toString("ascii", position, position + 4);
    const size = source.readUInt32BE(position + 4);
    if (size < 8 || position + size > source.length) throw Error("Invalid ICNS resource");
    if (["ic08", "ic07", "ic12", "ic11"].includes(kind))
      images.push(source.subarray(position + 8, position + size));
    position += size;
  }
  if (!images.length) throw Error("Missing application icons");
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach((image, index) => {
    const at = 6 + index * 16;
    header[at] = image.readUInt32BE(16) % 256;
    header[at+1] = image.readUInt32BE(20) % 256;
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(image.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += image.length;
  });
  return Buffer.concat([header, ...images]);
}

const stage = mkdtempSync(join(tmpdir(), "ors-compile-"));
try {
  writeFileSync(join(stage,"App.ico"), windowsIcon());
  writeFileSync(join(stage,"Build.cs"), [
    "using System.Reflection;",
    '[assembly: AssemblyVersion("' + version.split("-")[0] + '.0")]',
    '[assembly: AssemblyInformationalVersion("' + version + '")]',
    '[assembly: AssemblyProduct("Ollama Residency Scheduler")]',
    'namespace Residency { static class Build {',
    '    public const string Version = "' + version + '";',
    '    public const string Arch = "' + architecture + '";',
    '} }',
  ].join("\n"));
  function compile(args) {
    // ARM64 uses the OS-native 4.8.1 CLR to JIT portable IL. Setup checks
    // IsWow64Process2 before it changes any installed files.
    const target = architecture === "x64" ? "x64" : "anycpu";
    execFileSync(join(framework, "csc.exe"), [
      "/nologo", "/target:winexe", "/optimize+", "/codepage:65001", "/utf8output",
      "/platform:" + target, "/win32icon:App.ico", "/r:System.Web.Extensions.dll",
      "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", "/r:System.Core.dll",
      "/r:Microsoft.CSharp.dll", "/r:System.Management.dll", ...args, join(src,"windows/Hardware.cs"),
      join(src,"windows/Original.cs"), "Build.cs", join(src,"windows/Bridge.cs")
    ], { cwd:stage, stdio:"inherit" });
  }
  compile(["/out:ResidencyManager.exe", "/r:System.Xaml.dll",
    ...["WindowsBase","PresentationCore","PresentationFramework"].map(name => "/r:" + join(framework,"WPF",name+".dll")),
    ...["Manager","Pages","Dashboard"].map(name => join(src,"windows",name+".cs"))]);
  const installer = "Ollama-Residency-Scheduler-" + version + "-windows-" + architecture + "-setup.exe";
  const files = ["scheduler.mjs","policy.mjs","queue.mjs","control.mjs","profiles.mjs","layouts.mjs",
    "adaptive.mjs","telemetry.mjs","resources.mjs","mac-platform.mjs","windows/agent.mjs","LICENSE"];
  compile(["/out:" + installer, "/resource:ResidencyManager.exe,payload.ResidencyManager.exe",
    ...files.map(name => "/resource:" + join(name === "LICENSE" ? root : src, name) + ",payload." + basename(name)), join(src,"windows/Setup.cs")]);
  const packaged = join(stage, installer);
  if (process.argv.includes("--verify")) execFileSync(packaged, ["--verify"], {timeout:65000, stdio:"inherit"});
  mkdirSync(output, { recursive:true });
  copyFileSync(packaged, join(output, installer));
  console.log(installer, createHash("sha256").update(readFileSync(packaged)).digest("hex"));
} finally { rmSync(stage, {recursive:true, force:true}); }
