# Ollama Model Scheduler

[中文使用说明](README.zh-CN.md)

Lightweight Ollama model scheduler with automatic LLM switching, memory management, and concurrent code completion. OpenCode can switch between large models while Continue uses a dedicated completion model. A SwiftUI window and menu bar show what is loaded, which requests are waiting, and why a load was refused.

![macOS Dashboard](docs/dashboard-macos.png)

## Install and use

1. Install Ollama.app in Applications and Node.js 22 or later. The manager finds Node in Homebrew’s standard locations or its launch environment. The DMG contains the manager and the service scripts. Ollama, model weights and Node are external.
2. The v0.1.0-rc.1 app bundle retains the name **Ollama Residency Scheduler.app**. Drag it from the arm64 DMG to Applications. Open **Settings**, configure the proxy and backend ports, then select **Enable at login** while clients are idle. The default client endpoint is `http://127.0.0.1:11434`. For the default port, the installer recognizes the official Ollama Squirrel background login job and suspends it during managed operation. If you separately configured an Ollama launcher, disable that launcher yourself to avoid a port conflict.
3. Select the completion model in **Models**. The initial selection is `qwen2.5-coder:7b-base`. Other local models are discovered on demand. A group switch enables or disables one slot. All groups share the configured global limit.
4. Close the window or quit the manager to leave the background service running. To uninstall, choose **Disable and restore previous service** before removing the app. Keep the installation backup until the original client connection has been verified. The installer re-enables the official background job if it suspended it. Restore any custom launcher you disabled yourself.

This preview is ad-hoc signed and has not been notarized by Apple. macOS may require an explicit first-open approval in Privacy & Security. The platform tested so far is Apple Silicon macOS. The service is per user and starts at login.

## Configuration, APIs and evidence

- [Architecture and configuration](docs/architecture.md)
- [API compatibility and limitations](docs/compatibility.md)
- [Hardware test results and benchmark procedure](docs/validation.md)
- [Release history](CHANGELOG.md) and [contributing](CONTRIBUTING.md)

## Build and test

On an Apple Silicon Mac with Apple Command Line Tools, run:

```sh
node --test scheduler.test.mjs tests/policy.test.mjs
bash scripts/build-macos.sh
```

Build products appear in `dist/`. The GUI can be launched directly from the built app. For a terminal installation, use `node service.mjs install`, `node service.mjs status`, and `node service.mjs remove`. Optional install arguments are the proxy and backend ports, in that order.

## License

MIT, covering the files in this project. The reference proxy is used only for external benchmark comparison. The application uses Apple system frameworks, Node built-in modules and the separately installed Ollama service. No reference proxy, Node binary, Ollama binary or model weights are included in the DMG.

[Open-source comparison and license review (Chinese)](docs/research.zh-CN.md)
