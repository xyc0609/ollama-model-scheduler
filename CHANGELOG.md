# Changelog

## 3.0.0-rc.1

- Share the local scheduler, API gateway, priorities, memory forecasts, portable settings and performance history across macOS and Windows.
- Add a Windows WPF manager with tray controls, per-user setup, on-demand activation, supervised Ollama processes and cooperative handover. Retain the native SwiftUI and launchd paths on macOS.
- Separate physical RAM, dedicated VRAM and shared GPU memory. Include execution placement, device-aware history, task filters and estimates at multiple context lengths.
- Protect long inference from implicit transport timeouts. Restrict warm concurrency to qualified backends with measured evidence. Reclaim a failed cold runner without unloading an existing one.
- Validate candidate artifacts independently on each platform and collect them in one workflow. Release drafts require an explicit tagged invocation.
- Qualification remains open for native Windows x64, vendor GPUs, physical suspend/resume and distributor signing. See [validation](docs/validation.md#300-rc1).

## 2.3.0

- Add Adaptive mode with measured memory and power inputs, hysteresis and model-use history.
- Add queue priorities for registered local callers and workload types, plus pause, resume and scoped release controls.
- Add privacy-preserving performance history, safe context recommendations and opt-in preloading for learned associated-app usage.
- Add validated configuration import, export and restoration. Keep the installed app link outside the build destination.

## 2.2.0 — Intelligent Scheduling

- Dispatch verified warm runners across five task lanes. Serialize allocation changes and retain the one-main invariant.
- Protect active work during memory reclamation. Add native pressure notifications, bounded allocation recovery and completion recovery after pressure stabilizes.
- Learn bounded, local memory profiles by model digest, quantization, context and backend configuration. Support per-model idle and retention rules.
- Show running and waiting tasks alongside live residency. Add model forecasts and grouped scheduling events.
- Diagnose the service with a redacted local export and check GitHub Releases from Settings.
- Separate queue, load and optional inference deadlines. Release a cold allocation only with backend evidence and let waiting model switches yield to eligible warm tasks.
- Qualify warm-runner concurrency from Ollama's inventory and observed responses. Refresh readiness after a system pause and rotate scheduler-owned snapshots and logs.

## 2.1.3

- Show only models currently resident in Ollama on Home. Release history remains in Activity.

## 2.1.2

- Sort resident models on Home by runtime memory use, largest first.
- Separate resident model rows with visible dividers.

## 2.1.1

- Show “On standby” on Home for models released after idling. Keep the release reason in Activity.

## 2.1.0

- Keep one main model and multiple verified lightweight models resident according to measured memory and pressure.
- Apply independent idle deadlines to normal runners and restore the designated completion model when pressure clears.
- Display live resident types, memory, priority, lifetime and release reasons.
- Upgrade the Ollama LaunchAgent's runner and keep-alive settings with an original-service rollback.

## 2.0.2

- Show confirmed model releases in grouped activity summaries.
- Offer a dedicated completion action for eligible coding models and identify embeddings that use the shared model slot.
- 运行记录直接显示已释放的模型，模型列表提供常驻补全入口并标明向量模型的共享位置。

## 2.0.1

- Report used, available and total system memory in decimal GB. The Home gauge shows used memory and follows the macOS pressure level.
- Add model search and loaded-first ordering, contextual Settings descriptions and a larger Activity timeline with event icons. Native transitions respect Reduce Motion.
- Reuse stable launchd helper paths. Updates to associated apps reach the existing observer without re-registering the gateway.
- 首页统一显示十进制 GB，并用已用内存计算进度条。模型支持搜索和已加载优先，设置按当前选项更新说明。关联应用列表更新复用已运行的后台组件。

## 2.0.0

- Add Eco (3 minutes), Balanced (15 minutes) and Performance residency policies. Inference uses the chosen policy across native and OpenAI clients. A selected completion runner stays available and temporary embeddings share the main slot.
- Add independent manual, login and on-demand startup, native application observation, loopback socket activation, safe draining and idle shutdown.
- Redesign Home, Models, Settings and Activity in Chinese and English. Add editable labels, model weight relationships, runtime memory, local-time request groups and confirmed recovery actions.
- Back up and migrate legacy settings. Preserve the application identifier, loopback endpoints, existing icon and reversible installer.
- 新增三种驻留模式及可自由组合的启动方式，支持关联应用唤醒、排队保护与空闲停止。重做四个原生页面，增加易读模型名称、共享权重信息、运行记录筛选与恢复确认。

## 0.1.0-rc.1

- Added local model classification, configurable groups, a protected completion lane, memory admission, request priorities, wait timeouts and bounded activity logs.
- Added a bilingual native management window, menu bar commands and an owner-only Unix management socket.
- Added reversible launchd installation, preservation of the existing backend during verified migrations, an arm64 app build and a DMG.
- Wait for native backend readiness at login, reserve unused gateway ports with launchd, and restore the recognized Ollama background login job after migration.
- Added real-host comparison and explicit compatibility and release gates.

## Initial local implementation

Shared FIFO inference, confirmed native unloading, warm autocomplete and temporary embeddings; installed as two per-user LaunchAgents.
