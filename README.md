<p align="center">
  <img src="docs/assets/app-icon.png" width="104" height="104" alt="">
</p>

<h1 align="center">Ollama Residency Scheduler</h1>

<p align="center">
  Manage local Ollama models on macOS and Windows.<br>Keep one chat model, code completion and embeddings in memory together.
</p>

<p align="center">
  <a href="README.zh-CN.md">简体中文</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="#work-modes">Work modes</a> &nbsp;·&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  <strong>Download 3.0.0-rc.1</strong> &nbsp;·&nbsp; <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/tag/v3.0.0-rc.1">Pre-release</a> &nbsp;·&nbsp; <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/SHA256SUMS">SHA-256</a>
</p>

<p align="center">
  <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-arm64.dmg"><img src="docs/assets/download-macos.svg" height="38" alt="Download macOS for Apple Silicon (DMG)"></a>
  <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-windows-x64-setup.exe"><img src="docs/assets/download-windows-x64.svg" height="38" alt="Download Windows x64 (EXE)"></a>
  <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-windows-arm64-setup.exe"><img src="docs/assets/download-windows-arm64.svg" height="38" alt="Download Windows ARM64 (EXE)"></a>
</p>

<p align="center">
  <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/download/v2.3.0/Ollama-Residency-Scheduler-2.3.0-arm64.dmg">Stable macOS 2.3.0 · Apple Silicon</a> &nbsp;·&nbsp; <a href="https://github.com/xyc0609/ollama-model-scheduler/releases">All releases</a>
</p>

<p align="center">
  <a href="docs/assets/home-en.png"><img src="docs/assets/home-en.png" width="760" alt="Ollama Residency Scheduler on macOS showing Qwen4, Qwen2.5 Coder and BGE-M3 loaded together in Adaptive mode"></a>
  <br><sub>macOS · 3.0.0-rc.1 &nbsp;|&nbsp; Qwen4 for chat, Qwen2.5 Coder for completion and BGE-M3 for embeddings.</sub>
</p>

## Quick start

Install **Node.js 22 or later**, **Ollama** and at least one local model first. The scheduler uses the models you already have. Its installers do not bundle model weights or drivers.

| Download | Requirements | First launch |
| --- | --- | --- |
| **macOS** · Apple Silicon | macOS 14 or later, Ollama.app in Applications | Open the DMG and drag the app into Applications. In **Settings**, select a startup method and choose **Enable AI service** once your clients are idle. |
| **Windows** · x64 | Windows 10 22H2 or Windows 11, .NET Framework 4.8 | Run the x64 installer for your account. Choose **Start** on Home. |
| **Windows** · ARM64 | Windows 11, .NET Framework 4.8.1 | Use ARM64 versions of Node.js, Ollama and the installer. Choose **Start** on Home. |

**Pre-release notes** · The Mac app is ad-hoc signed and has no Apple notarization. Windows installers are unsigned. Inference was tested on Apple Silicon and in a Windows 11 ARM64 VM using the CPU. Physical Windows x64 and dedicated GPU inference remain unverified. See [hardware support](docs/hardware.md) and [test results](docs/validation.md#300-rc1).

### Connect your apps

| Client interface | Default base URL |
| --- | --- |
| Ollama | `http://127.0.0.1:11434` |
| OpenAI-compatible | `http://127.0.0.1:11434/v1` |

Clients already using the gateway address can keep it. If you change the port, update each client. The scheduler preserves the requested model, context length and inference options. Check [client compatibility](docs/compatibility.md) for OpenCode, Continue in VS Code, AnythingLLM and the Ollama CLI.

<details>
<summary><strong>Port 11434 is already in use</strong></summary>

- **macOS** checks ownership before taking over a supported installation. The default gateway and backend use loopback ports `11434` and `11435`. Check both ports in **Settings → Advanced** if setup stops.
- **Windows** can use another free loopback port. If Home recognizes the original Ollama installation, choose **Hand over from Ollama**, let active requests finish and close the original tray app when prompted. The scheduler saves the handover information for recovery.

</details>

## Work modes

Start with **Balanced**. For inline suggestions, open **Models** and choose an eligible model for dedicated code completion. A fresh install leaves this choice to you.

| Mode | When the main model and ordinary helpers are idle |
| --- | --- |
| **Eco** | Release after 3 minutes. |
| **Balanced** | Release after 15 minutes. |
| **Performance** | Keep models loaded while memory permits. |
| **Adaptive** | Adjust idle time using memory pressure, power, temperature, recent use and reload cost. |

**Startup is independent of the work mode.** Start at login, start manually or let a local request or associated app wake the service. Closing the Mac window leaves the service independent. On Windows the manager stays in the tray.

### How residency works

- **Switching models** · The scheduler waits for active work to finish and verifies that the previous main model has unloaded before loading the next. Lightweight helpers can stay resident.
- **Sharing memory** · Code completion, embeddings and rerankers can run alongside one main model. Requests to loaded models can overlap when the backend and memory checks permit it. Otherwise the scheduler runs them in sequence.
- **Reclaiming memory** · The scheduler releases idle general helpers first, then embeddings and rerankers, then the idle main model. Dedicated completion is the last to go under critical pressure and reloads after memory stabilizes.

<details>
<summary><strong>Model rules, performance and priorities</strong></summary>

**Models** separates file size from measured memory use and estimated load peaks. Set a timeout per model, prefer retention within a release tier, release after use or keep an eligible lightweight model ready. Context suggestions use current memory headroom. Native reranking depends on your Ollama version.

**Home**, the macOS menu bar and the Windows tray let you pause new work, resume or release idle models. Release actions wait for existing work. The dashboard uses decimal GB. On Windows, dedicated VRAM and shared memory are separate. Missing readings can limit concurrency and preloading.

**Activity** shows release reasons, memory history, queue and load times, time to first token, throughput and success rates. Filter by model, task or time range. Queue, load and inference deadlines are independent. Inference has no deadline by default.

**Advanced settings** let you prioritize waiting work and enable optional preloading in Adaptive mode. An app can identify itself with a registered local key in its API key field. Otherwise priority follows the model or task. On-demand startup uses bundle IDs on macOS and executable names such as `Code.exe` on Windows.

</details>

<details>
<summary><strong>Updates, settings and recovery</strong></summary>

- **Configuration** includes model names, roles, priorities, residency rules, associated apps and advanced settings. The scheduler validates imports and preserves a recovery copy. Exports omit local caller keys. Review app associations when moving between platforms.
- **macOS** can upgrade an older registered service from the app. **Settings → Advanced → Disable and restore original Ollama** restores the recorded setup. Diagnostics can export a redacted report. Update checks use GitHub Releases. Scheduling works offline.
- **Windows** upgrades use the matching installer. Choose **Restore original Ollama** after a recorded handover, then use Windows Installed apps to uninstall. The program lives in `%LOCALAPPDATA%\Programs\OllamaResidencyScheduler\app`. Settings and history remain in `%LOCALAPPDATA%\Ollama Residency Scheduler\Data`.
- **Release memory** keeps model files on disk. On macOS, the on-demand gateway normally stops 60–90 seconds after associated apps close and requests finish. The observer remains available. Independently managed Ollama services keep their own lifecycle.

</details>

## Development

[![Check and build](https://github.com/xyc0609/ollama-model-scheduler/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/xyc0609/ollama-model-scheduler/actions/workflows/check.yml)

[Architecture](docs/architecture.md) · [Hardware](docs/hardware.md) · [Client compatibility](docs/compatibility.md) · [Validation](docs/validation.md) · [Design research (中文)](docs/research.zh-CN.md) · [Contributing](.github/CONTRIBUTING.md) · [MIT license](LICENSE)

<details>
<summary><strong>Build and verify from source</strong></summary>

Run the shared tests from the repository root with Node.js 22 or later.

```sh
node --test --test-timeout=30000 tests/scheduler.test.mjs tests/policy.test.mjs tests/cross-platform.test.mjs
```

On an Apple Silicon Mac with Apple Command Line Tools, run the macOS build.

```sh
bash scripts/build-macos.sh
```

On Windows, use the system .NET Framework compiler. Run only the command for your architecture.

```powershell
node scripts/build-windows.mjs x64 --verify
node scripts/build-windows.mjs arm64 --verify
```

Builds go to `dist/`. If the Mac app there links to an installed copy, the macOS script stages the build in `work/build/`.

</details>
