using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Threading;

namespace Residency {
    // Cooperative handover. A user exits the original tray app themselves.
    // Never kill an external PID or execute a path read from a settings file.
    static class Original {
        static string Receipt(string home) { return Path.Combine(home, "original-ollama.txt"); }
        public static bool Recorded(string home) { return File.Exists(Receipt(home)); }
        static bool Matches(int pid, string exe) {
            if (pid <= 0 || exe == null) return false;
            try {
                using (var current = Process.GetCurrentProcess())
                using (var process = Process.GetProcessById(pid))
                    return process.SessionId == current.SessionId &&
                        String.Equals(process.MainModule.FileName,exe,StringComparison.OrdinalIgnoreCase);
            } catch (Exception) { return false; }
        }
        static string Launcher(string cli) {
            return Path.Combine(Path.GetDirectoryName(cli),"ollama app.exe");
        }
        static string Digest(string path) {
            using (var hash = SHA256.Create())
            using (var file = File.OpenRead(path))
                return Convert.ToBase64String(hash.ComputeHash(file));
        }
        public static bool IsOriginal() {
            return Matches(Hardware.Listener(11434),Paths.Find("ollama.exe"));
        }
        public static void Record(string home) {
            var cli = Paths.Find("ollama.exe");
            if (!Matches(Hardware.Listener(11434),cli)) throw new IOException("port-in-use");
            var tray = Launcher(cli);
            bool desktop = false;
            foreach (var app in Process.GetProcessesByName("ollama app"))
                using (app) if (Matches(app.Id,tray)) desktop = true;
            Directory.CreateDirectory(home);
            File.WriteAllLines(Receipt(home),new [] {desktop ? "desktop" : "serve", Digest(desktop ? tray : cli)});
        }
        public static void Restore(string home) {
            var file = Receipt(home);
            var saved = File.ReadAllLines(file);
            var cli = Paths.Find("ollama.exe");
            if (cli == null || saved.Length!=2 || (saved[0]!="desktop" && saved[0]!="serve"))
                throw new IOException("restore-changed");
            var exe = saved[0]=="desktop" ? Launcher(cli) : cli;
            if (!File.Exists(exe) || Digest(exe)!=saved[1]) throw new IOException("restore-changed");
            int owner = Hardware.Listener(11434);
            if (!Matches(owner,cli)) {
                if (owner!=0) throw new IOException("port-in-use");
                var options = new ProcessStartInfo(exe,saved[0]=="desktop" ? "" : "serve") {
                    WorkingDirectory=Path.GetDirectoryName(exe),UseShellExecute=false,CreateNoWindow=true
                };
                options.EnvironmentVariables["OLLAMA_HOST"]="127.0.0.1:11434";
                using (var app = Process.Start(options)) {
                    for (int i=0; i<80 && Hardware.Listener(11434)==0; i++) Thread.Sleep(150);
                }
                if (!IsOriginal()) throw new IOException("restore-unconfirmed");
            }
            File.Delete(file);
        }
    }
}
