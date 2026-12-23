using Microsoft.Win32;
using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace Residency {
    static class Setup {
        const string RegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\OllamaResidencyScheduler";
        const string RunPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string Marker = "org.ollama-residency.manager";
        static readonly string Home = Path.Combine(Paths.Local, "Programs", "OllamaResidencyScheduler");
        static readonly string App = Path.Combine(Home, "app");
        static readonly string Manager = Path.Combine(App, "ResidencyManager.exe");
        static readonly string Link = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Paths.Title + ".lnk");
        static string Self { get { return Assembly.GetExecutingAssembly().Location; } }
        static bool Chinese { get { return System.Globalization.CultureInfo.CurrentUICulture.Name.StartsWith("zh"); } }
        static string Text(string english, string chinese) { return Chinese ? chinese : english; }
        static bool Confirm(string message) {
            return MessageBox.Show(message, Paths.Title, MessageBoxButtons.OKCancel, MessageBoxIcon.Question) == DialogResult.OK;
        }
        [DllImport("kernel32.dll")] static extern bool IsWow64Process2(IntPtr process, out ushort processMachine, out ushort nativeMachine);
        static void CheckPlatform() {
            ushort process, machine;
            if (!IsWow64Process2(Process.GetCurrentProcess().Handle, out process, out machine) ||
                machine != (Build.Arch == "arm64" ? 0xaa64 : 0x8664))
                throw new Exception(Text("Use the setup package for this PC's architecture.", "请使用与当前电脑架构匹配的安装包。"));
            var os = Convert.ToInt32(Registry.GetValue(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion", "CurrentBuildNumber", "0"));
            var net = Convert.ToInt32(Registry.GetValue(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full", "Release", 0));
            if (os < 19045 || net < (Build.Arch == "arm64" ? 533320 : 528040))
                throw new Exception(Text("Requires Windows 10 22H2+ and .NET Framework 4.8 (4.8.1 on ARM64).",
                    "需要 Windows 10 22H2 及以上，.NET Framework 4.8，ARM64 需要 4.8.1。"));
        }
        static void ValidateOwner(string folder) {
            if (!Directory.Exists(folder)) return;
            if ((File.GetAttributes(folder) & FileAttributes.ReparsePoint) != 0 ||
                !File.Exists(Path.Combine(folder, Marker)) || File.ReadAllText(Path.Combine(folder, Marker)) != Marker)
                throw new IOException("Unrecognized installation folder. " + folder);
        }
        // Delete only the contents of our own payload. A recently exited
        // executable can still be mapped, so remove the marker last and keep
        // a recoverable directory for retry when Windows holds a file lock.
        static void DeleteOwned(string folder) {
            ValidateOwner(folder);
            if (!Directory.Exists(folder)) return;
            var names = Assembly.GetExecutingAssembly().GetManifestResourceNames()
                .Where(id=>id.StartsWith("payload.")).Select(id=>id.Substring(8)).ToList();
            names.Add("Setup.exe");
            string windows = Path.Combine(folder,"windows");
            foreach (var entry in Directory.GetFileSystemEntries(folder)) {
                if ((File.GetAttributes(entry) & FileAttributes.ReparsePoint)!=0) throw new IOException("Unexpected link");
                if (entry==windows && Directory.Exists(entry)) {
                    if (Directory.GetFileSystemEntries(entry).Any(f=>Path.GetFileName(f)!="agent.mjs" ||
                        (File.GetAttributes(f) & (FileAttributes.Directory|FileAttributes.ReparsePoint))!=0))
                        throw new IOException("Unexpected platform files");
                } else if (Directory.Exists(entry) || (!names.Contains(Path.GetFileName(entry)) && Path.GetFileName(entry)!=Marker))
                    throw new IOException("Unexpected file: " + entry);
            }
            string marker = Path.Combine(folder,Marker);
            for(int attempt=0;;attempt++) {
                try {
                    foreach(var name in names.OrderByDescending(n=>n.EndsWith(".exe")))
                        File.Delete(Path.Combine(name=="agent.mjs" ? windows : folder,name));
                    if (Directory.Exists(windows)) Directory.Delete(windows);
                    File.Delete(marker);
                    Directory.Delete(folder);
                    return;
                } catch (Exception e) {
                    if (Directory.Exists(folder) && !File.Exists(marker)) File.WriteAllText(marker,Marker);
                    if (attempt>=15 || (!(e is IOException) && !(e is UnauthorizedAccessException))) throw;
                    Thread.Sleep(150);
                }
            }
        }
        static void RepairRegistration() {
            using (var key = Registry.CurrentUser.CreateSubKey(RegistryPath)) {
                key.SetValue("DisplayName", Paths.Title);
                key.SetValue("DisplayVersion", Build.Version);
                key.SetValue("DisplayIcon", Manager);
                key.SetValue("InstallLocation", App);
                key.SetValue("UninstallString", "\"" + Path.Combine(App,"Setup.exe") + "\" --uninstall");
            }
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic shortcut = shell.CreateShortcut(Link);
            shortcut.TargetPath = Manager;
            shortcut.WorkingDirectory = App;
            shortcut.IconLocation = Manager + ",0";
            shortcut.Save();
        }
        static void StopManager() {
            EventWaitHandle request;
            if (!EventWaitHandle.TryOpenExisting("Local\\" + Marker + ".quit", out request)) return;
            using (request) request.Set();
            for (int i = 0; i < 200; i++) {
                Mutex running;
                if (!Mutex.TryOpenExisting("Local\\" + Marker, out running)) return;
                running.Dispose();
                Thread.Sleep(100);
            }
            throw new IOException(Text("Wait for active tasks and exit the tray app first.", "请等待任务结束后从托盘退出，再试一次。"));
        }
        static void Extract(string stage) {
            Directory.CreateDirectory(stage);
            Directory.CreateDirectory(Path.Combine(stage,"windows"));
            var assembly = Assembly.GetExecutingAssembly();
            foreach (var id in assembly.GetManifestResourceNames()) {
                if (!id.StartsWith("payload.")) continue;
                string name = id.Substring(8);
                var target = name == "agent.mjs" ? Path.Combine(stage, "windows", name) : Path.Combine(stage, name);
                using (var source = assembly.GetManifestResourceStream(id))
                using (var output = new FileStream(target, FileMode.CreateNew)) source.CopyTo(output);
            }
            File.Copy(Self, Path.Combine(stage, "Setup.exe"));
            File.WriteAllText(Path.Combine(stage, Marker), Marker);
        }
        static void Smoke(string stage) {
            using (var child = Process.Start(new ProcessStartInfo(Path.Combine(stage,"ResidencyManager.exe"), "--verify") {
                UseShellExecute=false, WorkingDirectory=stage
            })) {
                if (!child.WaitForExit(45000) || child.ExitCode != 0)
                    throw new IOException(Text("The new manager failed its startup check.", "新版未通过启动检查。"));
            }
        }
        static int Install(bool quiet, bool probe) {
            CheckPlatform();
            if (!Paths.NodeReady(Paths.Find("node.exe")))
                throw new Exception(Text("Install Node.js 22 or newer and reopen Setup.", "请安装 Node.js 22 或更高版本，然后重新打开安装程序。"));
            if (!probe && Paths.Find("ollama.exe") == null)
                throw new Exception(Text("Please install Ollama for Windows first.", "请先安装 Windows 版 Ollama。"));
            if (!quiet && !Confirm(Text("Install or update for this Windows account? Active tasks must finish first.",
                                         "为当前用户安装或更新？请先等待正在执行的任务完成。"))) return 1;
            if (Directory.Exists(Home) && (File.GetAttributes(Home) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Installation root is a link");
            ValidateOwner(App);
            string stage = Path.Combine(probe ? Path.GetTempPath() : Home, "ors-stage-" + Guid.NewGuid().ToString("N"));
            var previous = Path.Combine(Home, "previous");
            try {
                Extract(stage);
                Smoke(stage);
                if (probe) return 0;
                StopManager();
                if (Directory.Exists(previous)) {
                    ValidateOwner(previous);
                    if (!Directory.Exists(App)) Directory.Move(previous, App);
                    else DeleteOwned(previous);
                }
                if (Directory.Exists(App)) Directory.Move(App, previous);
                try {
                    Directory.Move(stage, App);
                    Smoke(App);
                    RepairRegistration();
                } catch {
                    if (Directory.Exists(App)) Directory.Move(App, stage);
                    if (Directory.Exists(previous)) Directory.Move(previous, App);
                    throw;
                }
                if (Directory.Exists(previous)) {
                    try { DeleteOwned(previous); }
                    catch (Exception error) {
                        // The new installation already passed verification.
                        if (quiet) Console.Error.WriteLine(error.Message);
                        else MessageBox.Show(Text("Upgrade complete. Previous files are locked. Run Setup again after exit.",
                            "更新已完成。旧文件仍被占用，请在进程退出后再次运行安装程序。"),Paths.Title);
                    }
                }
                if (!quiet) Process.Start(Manager);
                return 0;
            } finally {
                if (Directory.Exists(stage)) Directory.Delete(stage, true);
            }
        }
        static int Remove(bool quiet) {
            ValidateOwner(App);
            if (!Directory.Exists(App)) return 0;
            if (!quiet && !Confirm(Text("Remove the scheduler and its login entry? Models and settings are retained.",
                "卸载调度器并移除登录启动项？保留模型和用户配置。"))) return 1;
            StopManager();
            if (!quiet && Original.Recorded(Paths.Home) && Confirm(Text("Restore the original local Ollama now?",
                "现在恢复之前记录的本地 Ollama 服务？"))) Original.Restore(Paths.Home);
            // Work from a temporary copy to avoid deleting a running executable.
            if (String.Equals(Path.GetDirectoryName(Self), App, StringComparison.OrdinalIgnoreCase)) {
                var copy = Path.Combine(Path.GetTempPath(), "ors-remove-" + Guid.NewGuid().ToString("N") + ".exe");
                File.Copy(Self, copy);
                Process.Start(copy, "--remove-copy " + Process.GetCurrentProcess().Id);
                return 0;
            }
            DeleteOwned(Path.Combine(Home,"previous"));
            DeleteOwned(App);
            using (var key = Registry.CurrentUser.OpenSubKey(RunPath, true)) {
                if (key != null && Convert.ToString(key.GetValue(Marker)) == "\"" + Manager + "\" --tray")
                    key.DeleteValue(Marker, false);
            }
            if (File.Exists(Link)) {
                dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
                if (String.Equals((string)shell.CreateShortcut(Link).TargetPath, Manager, StringComparison.OrdinalIgnoreCase))
                    File.Delete(Link);
            }
            Registry.CurrentUser.DeleteSubKeyTree(RegistryPath,false);
            if (!Directory.EnumerateFileSystemEntries(Home).Any()) Directory.Delete(Home);
            return 0;
        }
        [STAThread] static int Main(string[] args) {
            bool quiet = args.Contains("--quiet") || args.Contains("--verify");
            try {
                bool cleanup = args.Length == 2 && args[0] == "--remove-copy";
                if (cleanup) {
                    Guid id;
                    var name = Path.GetFileNameWithoutExtension(Self);
                    if (!String.Equals(Path.GetDirectoryName(Self),Path.GetTempPath().TrimEnd(Path.DirectorySeparatorChar),StringComparison.OrdinalIgnoreCase)
                        || !name.StartsWith("ors-remove-") || !Guid.TryParseExact(name.Substring(11),"N",out id)) return 2;
                    try { using (var parent = Process.GetProcessById(Int32.Parse(args[1]))) parent.WaitForExit(15000); }
                    catch (ArgumentException) { }
                    // Wait for this copy to exit. The command text is fixed. The
                    // validated, literal file path never enters the interpreter.
                    var delete = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory,@"WindowsPowerShell\v1.0\powershell.exe"),
                        "-NoProfile -NonInteractive -Command \"Wait-Process -Id $env:ORS_REMOVE_PID -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $env:ORS_REMOVE_FILE\"") {
                            UseShellExecute=false,CreateNoWindow=true,WorkingDirectory=Environment.SystemDirectory
                        };
                    delete.EnvironmentVariables["ORS_REMOVE_PID"] = Process.GetCurrentProcess().Id.ToString();
                    delete.EnvironmentVariables["ORS_REMOVE_FILE"] = Self;
                    Process.Start(delete);
                }
                bool owner;
                using (var operation = new Mutex(true, "Local\\" + Marker + ".install", out owner)) {
                    if (!owner) return 3;
                    if (cleanup) return Remove(true);
                    if (args.Contains("--uninstall")) return Remove(quiet);
                    return Install(quiet, args.Contains("--verify"));
                }
            } catch (Exception error) {
                if (!quiet) MessageBox.Show(error.Message, Paths.Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
                else Console.Error.WriteLine(error.Message);
                return 2;
            }
        }
    }
}
