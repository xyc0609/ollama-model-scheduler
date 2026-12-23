# Cross-platform validation

## 3.0.0-rc.1

Local verification on 2026-12-22 and 2026-12-23 covered the cross-platform release candidate. The installed macOS 2.3.0 build 13 and its disk image remained in place throughout testing.

### Automated checks

Both Apple Silicon (Node 26.13.1) and the Windows 11 ARM64 guest (Node 22.24.0) passed all 44 tests, with zero skipped. Both ran the same Node suite. These are controlled tests, including local HTTP fixtures. They exercise single-main switching, warm overlap and serial fallback, queue aging, cancellation, cold allocation barriers, load timeouts, failed-load cleanup, inherited runner protection, timers, memory guards, configuration backup rotation, pressure recovery, wake notification handling and API compatibility. The new tests include stale GPU data, UMA, partial multi-card readings, VRAM exhaustion, port-conflict rollback, paused backend recovery and simultaneous on-demand connections.

```sh
node --test --test-timeout=30000 tests/scheduler.test.mjs tests/policy.test.mjs tests/cross-platform.test.mjs
```

After the source tree moved under `src/`, all 44 tests passed again on macOS. A separate macOS build passed signature and disk image verification. The runtime and platform source files matched the tested candidate byte for byte.

[GitHub Actions](https://github.com/xyc0609/ollama-model-scheduler/actions/workflows/check.yml) builds each OS separately, checks the three artifact names against the common source version and calculates SHA-256 hashes. The workflow prepares a draft only on a manual request for a matching tag.

### Apple Silicon live tests

M4 Max with 128 GiB unified memory, Ollama 0.40.22. The comparison used isolated loopback ports, the same model files and separate profiles. Each median below has five warm observations. First-token timing measures the first content or thinking field in a real stream. Embedding timing covers the whole request.

| Path | Main first token | Completion first token | BGE-M3 response | Both helpers finished before main stream ended |
|---|---:|---:|---:|---:|
| Native Ollama | 50.50 ms | 12.33 ms | 8.06 ms | 3/3 |
| 2.3.0 | 47.34 ms | 14.82 ms | 9.88 ms | 3/3 |
| 3.0.0-rc.1 | 47.64 ms | 14.39 ms | 9.53 ms | 3/3 |

The single switch to Muse Glimmer took 7520.04, 3458.87 and 3405.31 ms to first output in that order. Cache state and run order were uncontrolled. These small samples cannot demonstrate a general speed advantage. Four idle samples averaged 95.5 MiB RSS for the baseline gateway and 94.1 MiB for the candidate. Each averaged 0.125% CPU over that short interval.

- Qwen4, Qwen2.5-Coder and BGE-M3 coexisted. Both helpers remained resident across the main switch. The native reference explicitly released its prior main before switching.
- Qwen3-Coder-Next 80B ran with a requested and reported context of 262,144 tokens. The prompt was short and the response generated two tokens. This checks context allocation and inference. A fully populated 262,144-token input remains untested. Ollama reported 59.53 GB for the runner. The forecast was 62.40 GB, about 4.82% above the runner value. The predicted peak of 66.15 GB was not measured.
- Real models and macOS memory readings were used with a controlled high reserve and injected warning and critical pressure levels. An active stream survived. The eviction order was BGE, idle main, then protected completion. Recovery restored completion. No physical out-of-memory event or forced machine sleep was attempted.
- An isolated launchd profile validated a failed upgrade with rollback, then a 2.3.0 to candidate upgrade with identical saved settings, the same backend PID and a resident BGE runner. Separate gateway and backend exits recovered. A subsequent embedding had 1,024 dimensions. The final package repeated the lifecycle check, including configuration transfer, caller-key privacy, pause, release, resume, manual start and stop and on-demand exit after 60.45 seconds. The test found no change to the daily service files.
- With the final packaged gateway, an isolated OpenCode CLI run returned a two-character response. A temporary workspace in the installed AnythingLLM backend returned a 19-character reply. VS Code with Continue returned HTTP 200 and six generated characters on the wire. No inline acceptance was observed. Ollama CLI inventory matched both resident runners. The desktop chat windows of OpenCode and AnythingLLM were outside this test.
- On 2026-12-23, the packaged SwiftUI manager ran against a separate local profile and a real BGE-M3 request. Window captures were reviewed for Home in Chinese light mode, Models in English dark mode, Settings in Chinese dark mode and Activity in English light mode. Home and Models agreed on one 0.7 GB resident embedding runner. Models distinguished the 1.2 GB file from its running allocation. Activity showed a completed request. The test exercised the four initial views, without exhaustive interaction or animation checks.

The latency comparison and pressure test preceded final platform qualification and packaging adjustments. The final package ran the client and lifecycle checks. The table is a candidate development measurement, not a second full benchmark of the final checksum.

### Windows 11 ARM64 guest

The Parallels guest reported four CPU cores, 34.4 GB of physical memory and a virtual WDDM display adapter with zero dedicated VRAM. Native .NET Framework 4.8.1, a private Node 22.24.0 runtime and the verified Windows ARM64 Ollama 0.40.25 distribution were used. No global PATH or driver changes were needed.

- The installed gateway served native and OpenAI-compatible BGE requests, each returning 1,024 dimensions. Qwen2.5-Coder 7B and BGE-M3 remained CPU-resident at 5,069,917,388 and 1,244,166,879 bytes, respectively. Ollama CLI confirmed both models. Pause returned 503, resume succeeded and release with no pin left an empty inventory.
- Without a fresh hardware sample the gateway used serial dispatch. With measured readings and two eligible CPU runners, one 24-token generation ended at 1,613 ms. An embedding sent 100 ms into that run ended at 133 ms from the common start. The gateway recorded overlapping work. This was one functional test, with no Windows native speed comparison.
- Setup verified the installed program and supported an upgrade while the tray was open. The tray exited, the test appearance file retained its hash and the previous directory was removed. The final package exercised WPF layout for four pages in both languages and both themes at 740 × 510 and 1150 × 870, with a real resident BGE runner. These were programmatic, offscreen layout checks. Physical display scaling and interactive usability need review.
- On the final package, terminating only the test Ollama child led to a replacement PID and a successful version probe. Terminating only the owned gateway did the same. Tray exit released the isolated port. Identifying and restoring a disposable standalone Ollama listener on port 11434 returned version 0.40.25. The official desktop tray, custom CLI flags, actual logon and physical sleep remain unqualified.
- Uninstall removed the app, Start menu shortcut, uninstall registration and temporary uninstaller. The test configuration was byte-identical and was removed separately with the isolated fixtures. An early diagnostic build left one locked executable in the guest temporary folder after a failed console-encoding probe. The probe now uses an explicit output stream. The installer now deletes markers last and retries locked files. The original zero-thread process record remained at the last check. No system restart or unrelated process termination was performed.
- The Windows x64 package compiled and its architecture check refused installation on ARM64. Native x64, physical ARM64, Windows 10, vendor GPUs, real VRAM pressure, multi-GPU placement and optional sensor readings remain open. See the [hardware matrix](hardware.md).

### Repeatable integration checks

Build to a separate directory and specify both macOS package paths with `ORS_BASELINE` and `ORS_CANDIDATE`. The following tests require local models. Inspect the selected tags before running. Use a test system with sufficient measured headroom.

```sh
python3 tests/upgrade-live.py
ORS_SAMPLES=5 ORS_LIVE_LONG=1 python3 tests/intelligent-live.py
ORS_MAIN=qwen4:35b-a3b-nvfp4 ORS_COMPLETION=qwen2.5-coder:7b-base ORS_EMBEDDING=bge-m3:latest node tests/pressure-live.mjs
```

On a disposable Windows account, make Node and Ollama available on PATH and set `OLLAMA_MODELS` to a private directory with BGE-M3 and Qwen2.5-Coder 7B Base. Build with `node scripts/build-windows.mjs arm64 --verify` or use x64 on a matching OS. Run `tests/windows-install.ps1 -Installer <path> -DisposableAccount` only on a clean test profile. The script consolidates the individual install, layout, live-request, upgrade and uninstall checks used in the VM. Its PowerShell syntax was checked separately. A combined run of the new wrapper remains outstanding.

### Distribution

The Mac image passed hdiutil verification and the staged app passed local code-signature checks. The Mac binary is ad-hoc signed without Apple notarization. Windows packages are unsigned. The hashes below identify the tested [candidate packages](https://github.com/xyc0609/ollama-model-scheduler/releases/tag/v3.0.0-rc.1). Separate builds can have different hashes.

| Artifact | SHA-256 |
|---|---|
| macOS ARM64 DMG | `a555f153660c24be89e2dd65aee4e59d8c6dd6649c667d42021001d6b9c54202` |
| Windows ARM64 setup | `ae3198b3fc88cdfca092a60ab207aa750cc7a693746cdd68dd1693683e942145` |
| Windows x64 setup | `98160602ecd8ea573716e87abad0578c539ad3c2dc2d4e67a7cf90aa74c30e1d` |

## 2.3.0 verification

Testing used the same Apple Silicon Mac with 128 GiB of unified memory, Ollama 0.40.22 and Node 26.13.1. The Apple Silicon DMG passed checksum and local signature verification. The app uses an ad-hoc signature.

- All 35 Node tests passed. Coverage includes concurrent warm inference, single-main switching, independent load timeouts, stream cancellation, priority aging, serial fallback, bounded backups, Adaptive debounce, caller registration, safe context recommendations and preloading without replacing an existing main model.
- An isolated launchd upgrade from the stabilized 2.2.0 build preserved the backend PID, resident BGE runner and exact settings bytes. A candidate that failed its diagnostic health check rolled back and continued returning 1024-dimensional embeddings. Killing the isolated Gateway and Ollama backend separately established recovery with new PIDs. On-demand idle stop took 60.42 seconds. Manual start and stop passed.
- The isolated 2.3.0 service imported and restored user settings and associated apps, rejected an invalid schema, exported settings without caller keys and honored pause, release and resume. It recorded real BGE request statistics and reported external power, nominal thermal state and 87% battery via local macOS APIs.
- The in-place installation of 2.3.0 build 13 retained the existing settings, on-demand startup mode, ports, backend PID and completion runner. The installed app passed strict signature verification and opened to the live dashboard. The Home resource menu, Adaptive Mode settings and Activity performance panel were visible. An installed Gateway request generated three completion tokens, and `/api/ps` reported the existing `qwen2.5-coder:7b-base` runner at 6.61 GB.
- Real runners were tested with measured macOS headroom and injected warning and critical pressure states. Warning released idle BGE while the Qwen4 stream completed. Critical pressure released the now-idle Qwen4, then the dedicated completion runner. Completion was warmed again after recovery. The test used injected signals and avoided intentional RAM exhaustion.
- Qwen3-Coder-Next 80B Q4_K_M completed inference with the requested and reported context of 262,144 tokens. Ollama reported 59.53 GB of runner memory. The predicted runtime was 62.40 GB, about 2.87 GB above the measurement, and the predicted load peak was 66.15 GB. The latter is an estimate. The request generated two tokens and did not fill the entire context with a prompt.

### Native, 2.2.0 and 2.3.0 performance

The sequential runs used one isolated native backend and the same Qwen4, Qwen2.5 Coder and BGE weights. Qwen4 used a 2,048-token context and completion used 4,096 tokens. Cold switch used Muse Glimmer with the previous main released first. The three warm series are 12 requests each, shown in milliseconds as mean / P50 / P95. The cold switch is one first-token sample per path and is sensitive to file cache and run order. Idle resource figures use four OS process samples.

| Client path | Main first token | Completion first token | Embedding total | Switch first token | Gateway RSS / CPU |
|---|---:|---:|---:|---:|---:|
| Native Ollama | 34.20 / 31.81 / 57.28 | 12.76 / 12.51 / 15.63 | 8.15 / 8.16 / 9.34 | 7.92 s | — |
| Stabilized 2.2.0 | 48.97 / 46.81 / 77.45 | 19.74 / 14.25 / 79.45 | 9.44 / 9.15 / 11.80 | 3.21 s | 93.3 MiB / 0.30% |
| 2.3.0 candidate | 48.52 / 47.08 / 73.87 | 19.26 / 14.20 / 73.54 | 9.55 / 9.42 / 11.51 | 3.18 s | 95.0 MiB / 0.23% |

In each of three batches per path, BGE and completion returned before the 384-token main response finished. Median embedding latency during generation was 22.37 ms, 23.08 ms and 23.37 ms respectively. Average batch throughput was 0.585, 0.651 and 0.677 completed tasks per second. The 2.3.0 rows measure the candidate before the final wake marker and import edge-case fixes. The final package was used for the upgrade and recovery tests.

Physical sleep/wake, reboot, long-duration battery impact and a full 262,144-token prompt remain unmeasured. The preload guard has an automated test with simulated app and power signals. Fresh desktop-client interactions and a separate clean-Mac installation have yet to be tested with 2.3.0.

## 2.2.0 verification

- The stabilization build passed 29 Node tests. Independent load and inference deadlines, fair warm dispatch and rotation were covered.
- The packaged service on isolated ports passed upgrade, injected failed-health rollback, Gateway and backend process recovery, manual start/stop and on-demand idle stop. The running backend and BGE resident survived upgrade.

## 2.1.3 verification

- The Apple Silicon app and DMG built successfully. The installed app opened with the existing settings and running service processes.
- The running gateway reported Qwen2.5 Coder resident at 6.6 GB and Muse Glimmer previously released. Home showed only the resident completion model. The release event remained available in activity history.

## 2.1.0 verification

Measured on Apple Silicon with 137.4 GB of unified memory, macOS 27.2.1 and Ollama 0.40.21.

- All 19 Node regression tests passed. The signed app and DMG built successfully.
- An isolated back end held Qwen4, Qwen2.5 Coder, BGE and MiniLM at the same time. The gateway restarted without unloading those runners. While a second main-model request waited, the existing main request finished and Ollama confirmed its runner had unloaded before Muse loaded. All three auxiliary runners stayed resident.
- During overlapping client checks, OpenCode CLI generated text, the AnythingLLM application backend returned a workspace chat response, and VS Code Continue received generated completion. Editor acceptance of the suggestion was outside the observation. Ollama still reported all four runners afterward.
- Raising the reserve in an isolated service while reading actual macOS headroom released MiniLM, BGE and Qwen4 in that order. Completion remained resident. Injecting a critical pressure reading separately verified that completion was released last and restored after recovery. The runner inventory and releases came from Ollama in both checks.
- Confirmed actual idle release of BGE after 180.06 seconds in Eco and 900.06 seconds in Balanced. In Performance, both embeddings retained their runners through the client checks and a gateway restart.
- The installed upgrade retained settings and ports 11434 and 11435. The managed Ollama process received a safety ceiling of eight runners. A real embedding request left BGE resident alongside Qwen4 and its dedicated completion model. macOS reported normal pressure and 57 GB used at that point.
- Ollama 0.40.21 returned 404 to the rerank capability probe. The gateway reported 501 without releasing any runner. Native reranking remains dependent on the installed Ollama version.

## 2.0.1 verification

Test host was an Apple Silicon Mac on macOS 27.2.1 with Ollama 0.40.21. The following results apply to the local 2.0.1 build.

- All 16 Node regression tests passed. The macOS app built successfully, and the installed app and DMG copy passed local signature verification. The build uses an ad-hoc signature.
- Real native and OpenAI-compatible requests exercised the shared lane. Ollama confirmed the previous main model had unloaded before the next main model loaded. The configured code completion runner stayed loaded throughout.
- System memory usage was 30.4 GB with completion only, 55.7 GB with the first main model, 63.3 GB after switching, and 27.5 GB after releasing the main model. Samples include other processes and system activity. The dashboard measures app, wired and compressed memory from public macOS statistics. Activity Monitor reported a different value in a spot check.
- Tested loopback activation, manual start and stop, and login job bootstrap. Association edits and repeat configuration kept both job PIDs, job file checksums and helper inodes in the isolated test profile. The installed upgrade preserved the startup mode, associations, settings and backend PID.
- Inspected the four pages at two window sizes in Chinese light and English dark appearances. Checked quick navigation, model and activity disclosure, clear confirmation, mode descriptions and the reduced-motion path. Simulated warning and critical pressure to inspect the yellow and red display states.

Physical memory-pressure stress, a reboot with this build, fresh OpenCode and VS Code end-to-end runs, and long-term notification observation were outside this check.

## 0.x validation

7 December 2026. Apple M4 Max, 128 GiB unified memory, macOS 27.2.1, Ollama 0.40.21 and Node 26.13.1. This is a local release candidate. All timings below are measurements from this host. The candidate was subsequently hardened for a completion-context change during initialization and for draining active requests before service handover. The table describes the measured core revision; final-package checks are recorded separately.

## Single-backend comparison

Native Ollama, Model Queue Proxy at commit `66fdbcc0da62411df512a4ccabd468558a16eadc`, and the residency gateway used the same backend, local weights and prompt sequences. Native and the reference proxy received explicit unload and confirmation between large models to maintain the machine's mutual-exclusion rule. Both proxies ran during the comparison. Quantization was BF16 for Qwen, MXFP8 for Muse and Q4_K_M for completion. All requests set a 2,048-token context and deterministic sampling. The large-model series was Qwen, Muse, Qwen, Muse; the first observation starts with an empty shared slot. Model weights can remain in the OS filesystem cache.

| Client path | Warm FIM first token, median / P95 | Cold large-model first token including handover, median / P95 | Proxy peak RSS | Proxy peak sampled CPU |
|---|---:|---:|---:|---:|
| Native Ollama | 13.2 / 14.4 ms | 9.60 / 13.84 s | No proxy | No proxy |
| Model Queue Proxy | 91.7 / 95.2 ms | 10.95 / 14.18 s | 27.7 MiB | 1.3% |
| Residency Scheduler | 43.2 / 50.6 ms | 10.86 / 14.35 s | 94.0 MiB | 7.6% |

Each path had ten warm completion calls and four cold large-model calls. P95 uses nearest rank; with four observations it is the largest observation. Run order was fixed. The controller observed 446 system process samples with a maximum gap of 389 ms. Every such sample retained the initial completion PID and contained at most one large MLX runner. Of 112 Ollama residency polls, 47 timed out during initialization. Both observations are retained because the API alone misses parts of the switch. Wired system memory ranged from 7.82 to 61.65 GiB. RSS and CPU figures refer to the proxy process only. The larger Node memory footprint and higher latency than native Ollama are tradeoffs. These samples cannot establish a universal speed advantage.

[Aggregate readings](benchmark-arm64.json) · [Reference implementation](https://github.com/megamen32/ollama-model-queue-proxy/tree/66fdbcc0da62411df512a4ccabd468558a16eadc)

## Reproduction

Use an exclusive test window. The benchmark loads and unloads the named test models and leaves the completion model warm. Start the native Ollama backend on 11435 with `OLLAMA_MAX_LOADED_MODELS=2`, the candidate on 11434 pointed at that backend, and the pinned reference Python program with `OLLAMA_QUEUE_LISTEN_PORT=18737` and `OLLAMA_UPSTREAM_URL=http://127.0.0.1:11435`. All three listeners must be on loopback. Make sure an existing daily service does not already own these ports. Use the user services installer for normal use.

```sh
BENCH_OUTPUT="$PWD/work/benchmark" python3 tests/benchmark.py
python3 scripts/summarize-benchmark.py work/benchmark
```

The script accepts `BENCH_NATIVE`, `BENCH_CANDIDATE`, `BENCH_REFERENCE`, `BENCH_Q`, `BENCH_M` and `BENCH_SMALL`. The published runner checks identify the macOS Ollama.app layout, the two large MLX runners and the llama.cpp completion model. Substituting a different backend family requires adapting that process monitor.

## Functional evidence

| Scenario | Result |
|---|---|
| Qwen ↔ Muse with warm completion | Both directions completed. Simultaneous requests for both large models and the completion model returned. No two large runners were observed. |
| Actual clients | OpenCode sent `xhigh` and completed. While OpenCode loaded Qwen, real Continue in VS Code received six generated characters in 48 ms in one observed run and 61 ms in another. Automated editor acceptance of the suggestion was not established. |
| Embedding and memory | Native embed and the installed opencode-mem embedding adapter returned 1,024 dimensions. BGE-M3 yielded the shared slot. Personal memory contents were not edited. |
| AnythingLLM | The backend shipped with the installed desktop app answered a real workspace chat using a disposable database. |
| Model discovery | The official create endpoint registered a unique local model based on BGE-M3; the candidate immediately identified the new manifest as embedding. The test removed only that fixture. No remote download was needed. |
| Low headroom | On the real 128 GiB host, a 200 GiB reserve produced HTTP 507 before loading Qwen. Only the warm completion model remained. This exercises the real admission path; physical critical-pressure / OOM stress was not induced. |
| Cancellation and reasoning | A real generation stream was closed after its first token. The next model completed. Native chat returned a nonempty thinking field and OpenAI chat returned the requested structured tool call. |
| Idle policy | OpenAI chat on this Ollama build released its shared model after configuring a two-second idle period. The completion model remained available. |
| Independent UI and service | Closing the native window and exiting the app left the service responsive. The captured dashboard uses a live Unix-socket status response. |
| Installation and recovery | The DMG was mounted read-only and its app copied into a clean installation directory. Migrating the legacy gateway retained its backend and completion model. After SIGKILL, launchd started a different gateway PID, the API answered, and uninstall restored the original gateway plist byte-for-byte. |

## Release gates

The app uses local ad-hoc signing. No Developer ID Application identity was available during the signing check. Apple notarization, an external clean-Mac install and a remote GitHub Actions run are outstanding. Intel Mac, Linux and Windows are unqualified. Native Ollama updates and future OpenCode versions require repeat qualification. The kernel recorded a 29-second sleep/wake cycle on this host. After wake the candidate served a real completion through port 11434, and the CLI listed the protected model. The final physical login and handover results are recorded below.


## Login startup ordering

During the first physical reboot, the per-user manager started before Ollama finished binding its backend port. The initial request returned HTTP 503. A shared startup check now waits up to 20 seconds for the read-only Ollama version endpoint. Inference requests are forwarded once. A real native Ollama process was then started four seconds after the candidate received its first embedding request; that request completed in 5.12 seconds, produced 1,024 dimensions, and released the temporary model. Run `python3 tests/delayed-backend.py` after building to reproduce this startup order on a Mac with BGE-M3 installed.

The arm64 app in the DMG and a clean copy were verified with `codesign --verify --strict`. A File Provider-managed Desktop can add FinderInfo to a loose application bundle after build, affecting strict metadata validation at that location. The mounted DMG is the distribution copy.

The second physical login exposed a separate event: the Ollama application's updater relaunched its own native listener while the managed backend restarted. Automatic recovery initially conflicted on port 11434. The original gateway was restored and checked. Fresh installations on unused ports now reserve their listening socket in launchd. An in-place migration uses a direct loopback listener and suspends the verified competing Ollama Squirrel login job. In a separate fresh-install launchd profile, 18 competing bind attempts failed while the gateway process restarted. After forcibly restarting that profile's real Ollama backend, the first embedding completed in 1.10 seconds with 1,024 dimensions. Reproduce this check using `python3 tests/launchd-recovery.py` with a built app and BGE-M3 installed.

## Final physical login and rollback

On 7 December 2026 at 01:01:50 UTC, the probe observed a new kernel boot session after FileVault unlock and graphical login. The gateway copied from the candidate DMG automatically served its first native generation request on port 11434, with the gateway response marker and 4 generated tokens. There was no probe retry. Both the API and the real Ollama CLI reported one resident, qwen2.5-coder:7b-base, with context 8,192 and 5,148,633,988 bytes reported by Ollama. The CLI reported 100% GPU.

The probe removed the candidate and restored the original services. After handover the two original LaunchAgents were running, port 11434 belonged to the Node gateway and port 11435 to native Ollama. The original Squirrel job was enabled again. Ten files, including both original LaunchAgents, the daily scheduler, OpenCode, Ollama and Continue configuration files, matched their pre-upgrade SHA-256 checksums. The one-shot verification job was removed. This login test covered this Mac and the in-place migration path.

Final disk image: `Ollama-Residency-Scheduler-0.1.0-rc.1-arm64.dmg` (SHA-256 `8c752daf5def5bafa2ceeee1450f7e0cc4d8e0686cf2e739a29919d319977b9c`). The same disk image was mounted read-only and its cleanly copied app passed strict local signature verification before this installation.
