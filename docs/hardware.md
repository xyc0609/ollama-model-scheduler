# Hardware compatibility · 硬件兼容性

## 3.0.0-rc.1

“已验证”只表示表中写明的环境和路径通过检查。“理论兼容”表示有对应的系统接口和适配代码。“暂未验证”表示缺少所列设备或实际操作记录。“暂不支持”表示当前没有相应交付包或实现。

| Environment | Status | Evidence and remaining checks |
|---|---|---|
| Apple Silicon, M4 Max, 128 GiB | 已验证 · tested | Native inference, mixed workloads, long context allocation, load protection and isolated launchd upgrade. |
| Windows 11 ARM64, Parallels, 4 cores, 34.4 GB RAM | 已验证 · tested in VM | Per-user installation, WPF layout, tray, CPU inference with two runners, CLI, local handover recovery and removal. The virtual display adapter supplied no dedicated VRAM. |
| Windows 11 ARM64 physical device, including Qualcomm | 暂未验证 · unverified | Check the native .NET runtime, Ollama CPU support, power, sleep and driver availability on each device. |
| Windows 10 22H2 and Windows 11 x64 CPU | 理论兼容 · expected | x64 installer built. Windows ARM64 rejected that installer. Native x64 installation, CPU inference and baseline measurements remain open. |
| Windows x64 + NVIDIA | 暂未验证 · unverified | Check actual offload, driver availability, dedicated memory counters and recovery after a large allocation. |
| Windows x64 + AMD | 暂未验证 · unverified | Check supported Ollama acceleration, CPU fallback, allocation and pressure on the target driver. |
| Windows x64 + Intel GPU | 暂未验证 · unverified | Verify backend support, UMA reporting, GPU engine readings and CPU fallback. |
| Integrated or shared-memory GPU | 理论兼容 · expected | Regression tests reject double counting. Physical iGPU acceleration and memory pressure remain open. |
| Multiple physical GPUs | 暂未验证 · unverified | Synthetic tests cover an exhausted adapter, missing telemetry and a zero multi-card admission credit. Hardware placement requires machine tests. |
| Windows 32-bit, Intel Mac, Linux desktop installer | 暂不支持 · unavailable | No installer in this candidate. |

### How to interpret the readings

- One GB is 1,000,000,000 bytes. Configuration fields ending in `GiB` retain their existing binary definition of 1,073,741,824 bytes. The 128 GiB Mac therefore shows about 137.4 GB.
- On macOS the memory gauge and scheduler headroom have separate calculations. System memory includes unified graphics allocations. Adding GPU allocations a second time would overstate usage.
- On Windows the host reads physical RAM and the low-memory resource notification. Warning and critical thresholds use remaining physical RAM fractions. DXGI reports adapters and capacity. D3D12 architecture data identifies UMA when available. Per-adapter and per-engine counters use the adapter LUID. GPU utilization shows the busiest observed engine. The system tracks WDDM dedicated and shared usage separately.
- The system never adds shared GPU memory, pagefile space or disk capacity to RAM. It never sums multiple cards for placement. Only one verified discrete adapter with measured free space and a matching past runner can reduce a RAM estimate. A new placement starts with a full RAM estimate. This can defer a GPU-heavy workload that would fit with a known placement.
- Device placement is inferred from valid Ollama `size` and `size_vram` counters. Zero VRAM means CPU, partial VRAM means mixed, and full allocation means GPU. Inconsistent or absent readings are unknown. This does not identify a particular compute API or prove actual kernel utilization. Ollama selects the backend.
- Windows reads optional temperature sensors from an existing LibreHardwareMonitor WMI provider. Missing or ambiguous data stays unknown. Preloading requires trustworthy power and thermal information. No additional driver, vendor service or hardware-monitor package is installed.
- Windows uses the built-in .NET Framework compiler and WPF. x64 targets .NET Framework 4.8 and ARM64 uses portable IL with native .NET Framework 4.8.1. The setup checks the OS build, native architecture, Node and Ollama. The OS edition and CPU brand are unrestricted. The target Windows build and Ollama distribution must themselves support the hardware.

[Windows runtime requirements](https://learn.microsoft.com/en-us/dotnet/framework/get-started/system-requirements) · [Ollama for Windows](https://docs.ollama.com/windows) · [Ollama GPU support](https://docs.ollama.com/gpu) · [Test report](validation.md#300-rc1)
