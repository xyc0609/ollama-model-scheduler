using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace Residency {
    static class Paths {
        public const string Title = "Ollama Residency Scheduler";
        public static readonly string Program = AppDomain.CurrentDomain.BaseDirectory;
        public static readonly string Local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        public static readonly string Home = Path.Combine(Local, "Ollama Residency Scheduler", "Data");

        public static string Find(string file) {
            var dirs = new [] {
                Path.Combine(Local, "Programs", file == "node.exe" ? "nodejs" : "Ollama"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                    file == "node.exe" ? "nodejs" : "Ollama")
            };
            foreach (var folder in System.Linq.Enumerable.Concat(dirs, (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))) {
                try {
                    var path = folder.Trim().Trim('"');
                    if (path.Length < 3 || path[1] != ':' || path[2] != '\\') continue;
                    var full = Path.GetFullPath(Path.Combine(path, file));
                    if (File.Exists(full)) return full;
                } catch (Exception) { }
            }
            return null;
        }
        public static bool NodeReady(string exe) {
            if (exe == null) return false;
            var info = FileVersionInfo.GetVersionInfo(exe);
            return info.FileMajorPart >= 22;
        }
    }

    // A private Windows Job contains just this gateway and the processes it
    // creates. Closing its handle cannot terminate an existing Ollama instance.
    sealed class OwnedJob : IDisposable {
        [StructLayout(LayoutKind.Sequential)]
        struct JobLimits {
            public long UserTime, JobTime;
            public uint Flags;
            public UIntPtr Min, Max;
            public uint Active;
            public UIntPtr Affinity;
            public uint Priority, Scheduling;
            public ulong Reads, Writes, Other, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
        }
        [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr security, string name);
        [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits limits, uint length);
        [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
        IntPtr handle = CreateJobObject(IntPtr.Zero, null);
        public void Attach(Process process) {
            var limits = new JobLimits { Flags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (handle == IntPtr.Zero ||
                !SetInformationJobObject(handle, 9, ref limits, (uint)Marshal.SizeOf(limits)) ||
                !AssignProcessToJobObject(handle, process.Handle))
                throw new InvalidOperationException("job-unavailable");
        }
        public void Dispose() {
            var job = Interlocked.Exchange(ref handle, IntPtr.Zero);
            if (job != IntPtr.Zero) CloseHandle(job);
        }
    }

    sealed class Bridge : IDisposable {
        readonly Process process = new Process();
        readonly OwnedJob job = new OwnedJob();
        readonly ConcurrentDictionary<int, TaskCompletionSource<Map>> requests = new ConcurrentDictionary<int, TaskCompletionSource<Map>>();
        StreamWriter writer;
        int sequence;
        public bool Exited { get { return process.HasExited; } }
        public static JavaScriptSerializer Json() { return new JavaScriptSerializer { MaxJsonLength = 8388608 }; }
        public Bridge(string home) {
            string node = Paths.Find("node.exe");
            if (!Paths.NodeReady(node)) throw new InvalidOperationException("node-missing");
            var options = new ProcessStartInfo(node, "\"windows\\agent.mjs\"") {
                UseShellExecute = false, WorkingDirectory = Paths.Program, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = new UTF8Encoding(false)
            };
            options.EnvironmentVariables["ORS_HOME"] = home;
            options.EnvironmentVariables["ORS_OLLAMA"] = Paths.Find("ollama.exe") ?? "";
            options.EnvironmentVariables["ORS_MANAGER"] = Path.Combine(Paths.Program, "ResidencyManager.exe");
            options.EnvironmentVariables.Remove("NODE_OPTIONS");
            process.StartInfo = options;
            process.OutputDataReceived += Receive;
            process.ErrorDataReceived += (sender, args) => { }; // Do not forward backend output into local logs.
            process.EnableRaisingEvents = true;
            process.Exited += (sender, args) => {
                job.Dispose();
                foreach (var entry in requests) entry.Value.TrySetException(new IOException("gateway-exited"));
            };
            try {
                process.Start();
                job.Attach(process);
                writer = new StreamWriter(process.StandardInput.BaseStream, new UTF8Encoding(false)) { AutoFlush = true };
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
            } catch {
                try { process.Kill(); } catch { }
                job.Dispose();
                process.Dispose();
                throw;
            }
        }
        void Receive(object sender, DataReceivedEventArgs args) {
            if (String.IsNullOrEmpty(args.Data)) return;
            try {
                var row = Json().Deserialize<Map>(args.Data);
                TaskCompletionSource<Map> pending;
                if (!requests.TryRemove(Convert.ToInt32(row["id"]), out pending)) return;
                if (row.ContainsKey("error")) pending.TrySetException(new InvalidOperationException(Convert.ToString(row["error"])));
                else pending.TrySetResult(row.ContainsKey("result") ? row["result"] as Map : new Map());
            } catch (ArgumentException) { }
        }
        public void Sample(Map sample) { Send(0, "sample", sample); }
        void Send(int id, string action, object data) {
            string message = Json().Serialize(new {id, action, data});
            lock (writer) writer.WriteLine(message);
        }
        public async Task<Map> Call(string action, object data = null) {
            int id = Interlocked.Increment(ref sequence);
            var pending = new TaskCompletionSource<Map>(TaskCreationOptions.RunContinuationsAsynchronously);
            requests[id] = pending;
            try {
                Send(id, action, data ?? new Map());
                int wait = action == "status" ? 25000 : 420000;
                using (var timer = new CancellationTokenSource(wait))
                using (timer.Token.Register(() => pending.TrySetException(new TimeoutException("timeout"))))
                    return await pending.Task;
            } finally {
                TaskCompletionSource<Map> ignored;
                requests.TryRemove(id, out ignored);
            }
        }
        public void Dispose() {
            if (writer != null) {
                try { writer.Dispose(); } catch (IOException) { }
            }
            job.Dispose();
            process.Dispose();
        }
    }
}
