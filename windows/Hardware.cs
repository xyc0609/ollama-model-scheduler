using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Management;
using System.Net;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace Residency {
    internal static class Hardware {
        [DllImport("iphlpapi.dll")]
        static extern int GetExtendedTcpTable(IntPtr table, ref int length, bool sort, int family, int kind, int reserved);
        public static int Listener(int port) {
            int length = 0;
            GetExtendedTcpTable(IntPtr.Zero, ref length, false, 2, 3, 0);
            if (length < 4) return -1;
            IntPtr pointer = Marshal.AllocHGlobal(length);
            try {
                if (GetExtendedTcpTable(pointer, ref length, false, 2, 3, 0) != 0) return -1;
                int count = Marshal.ReadInt32(pointer);
                for (int i = 0; i < count; i++) {
                    int pos = 4 + i * 24;
                    int address = Marshal.ReadInt32(pointer, pos + 4);
                    int local = (ushort)IPAddress.NetworkToHostOrder(Marshal.ReadInt16(pointer, pos + 8));
                    if (local == port && address == 0x0100007f) return Marshal.ReadInt32(pointer, pos + 20);
                }
                return 0;
            } finally { Marshal.FreeHGlobal(pointer); }
        }

        [DllImport("kernel32.dll")] static extern IntPtr CreateMemoryResourceNotification(int type);
        [DllImport("kernel32.dll")] static extern bool QueryMemoryResourceNotification(IntPtr handle, out bool state);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
        [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid iid, out IntPtr factory);
        [DllImport("d3d12.dll")] static extern int D3D12CreateDevice(IntPtr adapter, uint level, ref Guid iid, out IntPtr device);
        [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
        struct Description {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string Name;
            public uint Vendor, Device, Subsystem, Revision;
            public UIntPtr Dedicated, System, Shared;
            public uint Low, High, Flags;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Architecture { public int Node, TileBased, Unified, Coherent; }
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        delegate int Enumerate(IntPtr self, uint index, out IntPtr adapter);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        delegate int Describe(IntPtr self, out Description desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        delegate int Feature(IntPtr self, int feature, ref Architecture data, int size);
        static T Method<T>(IntPtr pointer, int slot) where T : class {
            IntPtr address = Marshal.ReadIntPtr(Marshal.ReadIntPtr(pointer), slot * IntPtr.Size);
            return (T)(object)Marshal.GetDelegateForFunctionPointer(address, typeof(T));
        }

        static object UnifiedMemory(IntPtr adapter) {
            var iid = new Guid("189819f1-1db6-4b57-be54-1821339b85f7");
            IntPtr device;
            try {
                if (D3D12CreateDevice(adapter, 0xb000, ref iid, out device) < 0) return null;
                try {
                    // ID3D12Device.CheckFeatureSupport, D3D12_FEATURE_ARCHITECTURE.
                    var data = new Architecture();
                    if (Method<Feature>(device, 13)(device, 1, ref data, Marshal.SizeOf(data)) < 0) return null;
                    return data.Unified != 0;
                } finally { Marshal.Release(device); }
            } catch (DllNotFoundException) { return null; }
        }

        static void Query(string query, Action<ManagementObject> collect, string scope = @"root\CIMV2") {
            try {
                var options = new EnumerationOptions { Timeout = TimeSpan.FromSeconds(3), Rewindable = false };
                using (var search = new ManagementObjectSearcher(scope, query, options))
                using (var results = search.Get()) {
                    foreach (ManagementObject row in results) using (row) collect(row);
                }
            } catch (ManagementException) { }
              catch (COMException) { }
              catch (UnauthorizedAccessException) { }
        }
        static List<Map> Adapters() {
            // IDXGIFactory1.EnumAdapters1 and IDXGIAdapter1.GetDesc1. Adapter
            // capacities are 64-bit, unlike Win32_VideoController.AdapterRAM.
            var result = new List<Map>();
            var iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
            IntPtr factory;
            if (CreateDXGIFactory1(ref iid, out factory) < 0) return null;
            try {
                for (uint index = 0; index < 64; index++) {
                    IntPtr adapter;
                    if (Method<Enumerate>(factory, 12)(factory, index, out adapter) < 0) break;
                    try {
                        Description desc;
                        if (Method<Describe>(adapter, 10)(adapter, out desc) < 0 || (desc.Flags & 2) != 0) continue;
                        result.Add(new Map {
                            {"name", desc.Name}, {"dedicated", desc.Dedicated.ToUInt64()},
                            {"shared", desc.Shared.ToUInt64()}, {"unified", UnifiedMemory(adapter)},
                            {"key", String.Format("luid_0x{0:x8}_0x{1:x8}_", desc.High, desc.Low)}
                        });
                    } finally { Marshal.Release(adapter); }
                }
            } finally { Marshal.Release(factory); }
            Query("SELECT Name,DriverVersion FROM Win32_VideoController", row => {
                foreach (var card in result)
                    if (String.Equals((string)card["name"], Convert.ToString(row["Name"]), StringComparison.OrdinalIgnoreCase))
                        card["driver"] = row["DriverVersion"];
            });
            return result;
        }

        // Optional, read-only telemetry from a provider already present on
        // the PC. No sensor service, driver or privilege change is installed.
        static DateTime nextSensorProbe;
        static void Temperatures(List<Map> cards, Map power) {
            if (DateTime.UtcNow < nextSensorProbe) return;
            var cpu = new List<double>();
            var gpu = new Dictionary<string,double>();
            Query("SELECT Identifier,SensorType,Value FROM Sensor WHERE SensorType='Temperature'", row => {
                if (row["Value"] == null) return;
                double c = Convert.ToDouble(row["Value"]);
                if (!(c > 0 && c < 150)) return;
                string id = Convert.ToString(row["Identifier"]).ToLowerInvariant();
                int index = id.IndexOf("/temperature/", StringComparison.Ordinal);
                if (index <= 0) return;
                var source = id.Substring(0,index);
                if (source.StartsWith("/intelcpu/") || source.StartsWith("/amdcpu/") || source.StartsWith("/cpu/"))
                    cpu.Add(c);
                if (source.StartsWith("/gpu-")) {
                    double previous;
                    gpu.TryGetValue(source, out previous);
                    gpu[source] = Math.Max(previous,c);
                }
            }, @"root\LibreHardwareMonitor");
            if (cpu.Count == 0 && gpu.Count == 0) {
                nextSensorProbe = DateTime.UtcNow.AddMinutes(5);
                return;
            }
            if (cards.Count == 1 && gpu.Count == 1) cards[0]["temperature"] = Math.Round(gpu.Values.First(),1);
            if (cpu.Count > 0) power["cpuCelsius"] = Math.Round(cpu.Max(),1);
            // Policy thresholds are advisory, never presented as OS readings.
            double hottest = cpu.Concat(gpu.Values).Max();
            if (hottest >= 95) power["thermal"] = "critical";
            else if (hottest >= 85) power["thermal"] = "serious";
            else if (cpu.Count > 0 && cards.All(c => c.ContainsKey("temperature") || Object.Equals(c["unified"], true)))
                power["thermal"] = hottest >= 70 ? "fair" : "nominal";
        }
        static int cores;
        static List<Map> inventory;
        static DateTime refreshed;
        public static Map Read(bool wake) {
            var output = new Map();
            var power = SystemInformation.PowerStatus;
            var supply = power.PowerLineStatus == PowerLineStatus.Online ? "ac" :
                         power.PowerLineStatus == PowerLineStatus.Offline ? "battery" : "unknown";
            var powerInfo = new Map {{"source", supply}, {"thermal","unknown"}};
            if (power.BatteryChargeStatus != BatteryChargeStatus.NoSystemBattery &&
                power.BatteryChargeStatus != BatteryChargeStatus.Unknown &&
                power.BatteryLifePercent >= 0 && power.BatteryLifePercent <= 1)
                powerInfo["percent"] = Math.Round(power.BatteryLifePercent * 100);
            output["power"] = powerInfo;
            var memory = CreateMemoryResourceNotification(0);
            if (memory != IntPtr.Zero) {
                bool low;
                if (QueryMemoryResourceNotification(memory, out low)) output["lowMemory"] = low;
                CloseHandle(memory);
            }
            using (var self = Process.GetCurrentProcess()) {
                var apps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var process in Process.GetProcesses()) using (process) {
                    try {
                        if (process.SessionId == self.SessionId) apps.Add(process.ProcessName.ToLowerInvariant() + ".exe");
                    } catch (InvalidOperationException) { } catch (System.ComponentModel.Win32Exception) { }
                }
                output["apps"] = apps.ToArray();
            }
            try {
                if (wake || inventory == null || (DateTime.UtcNow - refreshed).TotalMinutes >= 5) {
                    cores = 0;
                    Query("SELECT NumberOfCores FROM Win32_Processor", row => cores += Convert.ToInt32(row["NumberOfCores"]));
                    inventory = Adapters();
                    refreshed = DateTime.UtcNow;
                }
                if (cores > 0) output["cores"] = cores;
                if (inventory == null) return output;
                var cards = inventory.Select(card => new Map(card)).ToList();
                Query("SELECT Name,DedicatedUsage,SharedUsage FROM Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory", row => {
                    var name = Convert.ToString(row["Name"]).ToLowerInvariant();
                    foreach (var card in cards) {
                        if (!name.Contains((string)card["key"]) || !name.EndsWith("_phys_0")) continue;
                        if (row["DedicatedUsage"] != null) card["used"] = Convert.ToUInt64(row["DedicatedUsage"]);
                        if (row["SharedUsage"] != null) card["sharedUsed"] = Convert.ToUInt64(row["SharedUsage"]);
                    }
                });
                var engines = new Dictionary<string, double>();
                Query("SELECT Name,UtilizationPercentage FROM Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine", row => {
                    var name = Convert.ToString(row["Name"]).ToLowerInvariant();
                    int offset = name.IndexOf("luid_", StringComparison.Ordinal);
                    if (offset < 0 || row["UtilizationPercentage"] == null) return;
                    name = name.Substring(offset);
                    double total;
                    engines.TryGetValue(name, out total);
                    engines[name] = total + Convert.ToDouble(row["UtilizationPercentage"]);
                });
                foreach (var card in cards) {
                    var values = engines.Where(kv => kv.Key.StartsWith((string)card["key"])).Select(kv => kv.Value).ToList();
                    if (values.Count > 0) card["load"] = Math.Min(100, values.Max());
                }
                output["adapters"] = cards;
                try { Temperatures(cards, powerInfo); } catch (Exception) { }
            } catch (Exception) { output.Remove("adapters"); }
            return output;
        }
    }
}
