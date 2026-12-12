# Ollama Residency Scheduler 2.0.1

[简体中文](README.zh-CN.md)

A native Mac app for sharing local AI between your everyday tools. Choose how long AI stays ready and when the service starts. Existing Ollama and OpenAI-compatible clients can keep using their current local address.

![The English dark Home window showing system memory usage and local model status](docs/home-en.png)

## Getting started

1. On an Apple Silicon Mac running macOS 14 or later, install Ollama.app in Applications, Node.js 22 or later and at least one Ollama model. The disk image contains the manager and its service helpers. Node, Ollama and model weights are installed separately.
2. Open the arm64 disk image and drag **Ollama Residency Scheduler.app** into Applications. Open Settings and select a startup method. Choose **Enable AI service** when existing clients are idle. An older registered service offers an in-app upgrade.
3. Start with **Balanced**. Under **Models**, expand a model to edit its name, purpose or classification. To keep a dedicated coding model ready, select an eligible installed model in its editor. A fresh installation starts with no dedicated selection.
4. Use your AI apps normally. Home separates main and completion models and reports system memory in decimal GB. Closing the manager leaves the service independent. **Activity** shows local times, filters and expandable request details.

| Work mode | Main model after its last task |
|---|---|
| Eco | Release after 3 minutes |
| Balanced | Release after 15 minutes |
| Performance | Keep ready until a switch or memory pressure |

Choose **Start at login** for a background service without a window, **Start manually** for explicit start and stop, or **Start on demand** and select associated apps. Any mode can be paired with any startup method. On demand, launchd owns the local socket and a small native observer watches the running application list. An API connection also wakes the service. After the last associated app exits and gateway work finishes, the service releases managed models and exits on an idle check (normally 60–90 seconds). The observer stays available. Separately owned Ollama services keep their own lifecycle.

## Installation and recovery

The default proxy and backend ports are **11434** and **11435**, both on IPv4 loopback. The installer recognizes a supported existing gateway or official Ollama app and checks ownership before handover. A port held by another service produces an error. Settings → Advanced → **Disable and restore original Ollama** requests confirmation and restores the recorded previous setup. **Release memory** keeps the model files on disk.

The local arm64 build uses an ad-hoc signature. Apple Developer ID signing and notarization require a distribution identity. Follow macOS first-open prompts. Public downloads, when available, are listed on the repository’s [Releases page](https://github.com/xyc0609/ollama-model-scheduler/releases).

## Build and verify

On an Apple Silicon Mac with Apple Command Line Tools and Node 22+, run the following in the project directory.

```sh
node --test scheduler.test.mjs tests/policy.test.mjs
bash scripts/build-macos.sh
```

The app and DMG appear in `dist/`. Hardware and GUI checks and their limits appear in the [2.0.1 acceptance report](docs/validation.md#201-verification). See also the [architecture](docs/architecture.md), [client coverage](docs/compatibility.md), [open-source review](docs/research.zh-CN.md) and [changelog](CHANGELOG.md). MIT licensed.
