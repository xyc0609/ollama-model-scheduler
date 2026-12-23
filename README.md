# Ollama Residency Scheduler

[简体中文](README.zh-CN.md)

Share local models across desktop apps. Manage memory, model residency and startup from a native macOS or Windows interface. Existing Ollama and OpenAI-compatible clients can keep their local address.

**Download 3.0.0-rc.1 · Pre-release** &nbsp; [Release notes](https://github.com/xyc0609/ollama-model-scheduler/releases/tag/v3.0.0-rc.1) · [SHA-256](https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/SHA256SUMS)

[![Download macOS for Apple Silicon (DMG)](docs/assets/download-macos.svg)](https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-arm64.dmg) [![Download Windows x64 (EXE)](docs/assets/download-windows-x64.svg)](https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-windows-x64-setup.exe) [![Download Windows ARM64 (EXE)](docs/assets/download-windows-arm64.svg)](https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-windows-arm64-setup.exe)

**Stable release** · [Download macOS 2.3.0 for Apple Silicon](https://github.com/xyc0609/ollama-model-scheduler/releases/download/v2.3.0/Ollama-Residency-Scheduler-2.3.0-arm64.dmg)

The candidate was tested on Apple Silicon and with CPU inference in a Windows 11 ARM64 VM. Native Windows x64 and dedicated GPUs still need testing. The Mac app is ad-hoc signed without notarization. Windows installers are unsigned. See [hardware support](docs/hardware.md) and [test results](docs/validation.md#300-rc1).

## Windows setup

1. Target Windows 10 22H2 or later on x64, or Windows 11 on x64 or ARM64. Use .NET Framework 4.8 on x64 or 4.8.1 on ARM64. Install a matching Node.js 22+ runtime, Ollama for Windows and your models separately. The installer downloads no drivers or models.
2. Choose the setup file ending in `windows-x64-setup.exe` or `windows-arm64-setup.exe`. It checks architecture, dependencies and startup before installing for the current user. Candidate packages are unsigned. Check the source and SHA-256 before installing.
3. Choose **Start** on Home. Manual startup is the default. If port 11434 is occupied, choose another loopback port and update your clients. When an existing local Ollama installation is recognized, **Hand over from Ollama** records it for later restoration. Wait for active tasks to finish, then close the original tray app when prompted. The manager never forcibly stops an external instance.
4. Settings offers sign-in, manual and on-demand startup. On demand, a local connection or a selected process such as `Code.exe` wakes the backend. Closing the window leaves the tray running. Use Home or the tray to switch modes, pause, resume or release idle models. Let active tasks finish before exiting.
5. Rerun the matching installer to upgrade. **Restore original Ollama** stops scheduling, returns to manual startup and uses the saved handover receipt. Remove the app from Windows Installed apps. Programs live in `%LOCALAPPDATA%\Programs\OllamaResidencyScheduler\app`. Settings and history remain in `%LOCALAPPDATA%\Ollama Residency Scheduler\Data`.

The dashboard uses decimal GB and separates dedicated and shared memory. Ollama runner measurements show actual placement. Missing readings stay unknown and may limit concurrency or preloading. Registered local keys identify app priority. Check associated apps after moving settings between devices. Windows matches executable names and macOS matches bundle IDs.

## macOS setup

1. On an Apple Silicon Mac running macOS 14 or later, install Ollama.app in Applications, Node.js 22 or later and at least one Ollama model. The disk image contains the manager and its service helpers. Node, Ollama and model weights are installed separately.
2. Open the arm64 disk image and drag **Ollama Residency Scheduler.app** into Applications. Open Settings and select a startup method. Choose **Enable AI service** when existing clients are idle. An older registered service offers an in-app upgrade.
3. Start with **Balanced**. Under **Models**, expand a model to edit its name, purpose or classification. To keep a dedicated coding model ready, select an eligible installed model in its editor. A fresh installation starts with no dedicated selection.
4. Use your AI apps normally. Home shows currently resident models in descending order of runtime memory and reports system memory in decimal GB. Closing the manager leaves the service independent. **Activity** shows release reasons, local times, filters and expandable request details.

## Model residency

One main model can share memory with several lightweight models, such as BGE embeddings and a dedicated code completion model. The gateway uses Ollama's reported inventory and live responses to verify concurrency for warm runners. It uses one task at a time when the backend lacks the required evidence or the user selects serial scheduling. Main-model switching confirms the previous runner has unloaded before the next one loads.

The scheduler tracks platform memory pressure, model weights, context, measured runner allocations and a system reserve. Pressure can release idle models while other tasks continue. General-purpose helpers go first, followed by embeddings and rerankers, then an idle main model. The dedicated completion model is released only as a last resort under critical pressure and is warmed again after memory stabilizes. Native reranking depends on the installed Ollama version.

| Work mode | Main and ordinary auxiliary models after their last task |
|---|---|
| Eco | Release after 3 minutes |
| Balanced | Release after 15 minutes |
| Performance | Keep ready while memory permits. A main-model switch can release the previous main model. |
| Adaptive | Adjust idle time using memory pressure and headroom, power, thermal state, recent use and load cost. |

Open a model's editor to set its own idle timeout, prefer retention within its eviction tier, release it after a task or keep an eligible lightweight model resident. The system memory protections, main-model limit and startup method apply to every model. Model profiles are stored locally and distinguish measured runner memory from predicted runtime and load peak.

Home, the Mac menu bar and the Windows tray offer scoped releases, pause and resume. Releases drain existing work and protect dedicated completion. Models show a conservative context recommendation based on current headroom. The gateway forwards the client's requested context and inference options.

Activity filters performance by model, task and time range, alongside system memory history. Turn on optional preloading in Adaptive mode to use recent, registered caller history when an associated app opens. Advanced settings include task and app priorities, separate queue and load deadlines, and an optional inference deadline. Inference has no deadline by default.

Choose **Start at login** for a background service without a window, **Start manually** for explicit start and stop, or **Start on demand** and select associated apps. Any mode can be paired with any startup method. On macOS, launchd owns the local socket and a small native observer watches the running application list. An API connection also wakes the service. After the last associated app exits and gateway work finishes, the service releases managed models and exits on an idle check (normally 60–90 seconds). The observer stays available. Separately owned Ollama services keep their own lifecycle.

## macOS installation and recovery

The default proxy and backend ports are **11434** and **11435**, both on IPv4 loopback. The installer recognizes a supported existing gateway or official Ollama app and checks ownership before handover. A port held by another service produces an error. Settings → Advanced → **Disable and restore original Ollama** requests confirmation and restores the recorded previous setup. **Release memory** keeps the model files on disk.

Follow macOS first-open prompts. Previous versions are available on [GitHub Releases](https://github.com/xyc0609/ollama-model-scheduler/releases).

Settings includes a read-only service diagnosis with a redacted JSON export. **Check for updates** reads GitHub Releases from the app and opens the public download page. Optional stable-release reminders run when the manager is in the foreground. Scheduling works offline.

Configuration files carry model rules, priorities, residency, work mode, advanced settings and associated apps. An import is validated and the previous configuration can be restored from Settings. App priorities use an optional local caller key that you enter in the client's API key field. Requests without a registered key use their model or task priority. Configuration exports omit those keys.

## Build and verify

On Windows use the system .NET Framework compiler. Run the matching command on each architecture.

```powershell
node scripts/build-windows.mjs x64 --verify
# On ARM64
node scripts/build-windows.mjs arm64 --verify
```

On an Apple Silicon Mac with Apple Command Line Tools and Node 22+, run the following in the project directory.

```sh
node --test --test-timeout=30000 tests/scheduler.test.mjs tests/policy.test.mjs tests/cross-platform.test.mjs
bash scripts/build-macos.sh
```

Fresh builds appear in `dist/`. If the app in `dist/` is a link to the installed copy, builds stage in `work/build/`. See the [cross-platform verification](docs/validation.md#300-rc1), [architecture](docs/architecture.md), [client coverage](docs/compatibility.md) and [changelog](CHANGELOG.md). MIT licensed.
