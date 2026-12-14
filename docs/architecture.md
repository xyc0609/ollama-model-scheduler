# Local service architecture

The SwiftUI manager talks to the Node gateway over a mode-0600 Unix socket. Inference and Ollama-compatible APIs bind to IPv4 loopback. A single Ollama backend handles model runners. A single managed Ollama service uses the configured backend port. Its safety ceiling is four runners at up to 32 GiB, six at up to 64 GiB and eight above that. The gateway separately applies memory admission and the one-main policy.

## Scheduling

1. Resolve the installed model tag with Ollama inventory, capabilities and scalar metadata. Size, metadata, route and per-tag configuration inform admission. Models with an unverified lightweight role count toward the one-main limit. Code completion, embeddings, rerankers and explicitly classified lightweight helpers can share memory with the main model.
2. Serialize main and auxiliary execution through its complete upstream stream. Warm completion can proceed on its own queue within its verified context. The gateway confirms the prior main runner disappears from `/api/ps` before sending another main-model load.
3. Estimate memory from weight size, context-dependent KV overhead and observed runner allocations. Read macOS unified memory and real pressure, account for the configured reserve and reread headroom after releasing a runner. Normal eviction orders idle helpers before embeddings and rerankers, then the main model. A designated completion model is eligible only under critical pressure and reloads after recovery if memory permits.
4. Per-model idle deadlines apply the selected work mode across native and OpenAI-compatible routes. The installed Ollama backend keeps leases open and the gateway enforces 180 seconds in Eco, 900 seconds in Balanced and indefinite residency in Performance. Active work postpones idle maintenance. A restart reconciles against `/api/ps` and recovers timing from the bounded activity history when available.
5. UI runner memory comes from Ollama. The separate dashboard gauge estimates macOS system usage from anonymous non-purgeable, wired and compressor pages. Interface capacities use decimal GB.

## Startup and service ownership

| Method | Lifecycle |
|---|---|
| Login | Per-user LaunchAgents start at login. The GUI window is independent. |
| Manual | Job definitions live outside the login LaunchAgents directory. Explicit start registers them for the current session. Stop drains tasks, releases owned models and unregisters jobs. |
| On demand | launchd reserves a loopback socket. A small Swift observer subscribes to NSWorkspace running-application changes (including accessory apps) and sends a local version request when an associated app opens. API connections also activate the gateway. A cold request waits for backend readiness. The observer reads association changes from the installation record, so edits reuse the running jobs. Managed helper executables use stable paths under Application Support. |

The on-demand gateway checks for safe idle shutdown every 30 seconds. It needs at least 60 seconds since the last activity or associated-app transition. Inference, downloads, management streams and both queues keep it alive. The observer remains registered and fail-safe behavior keeps the gateway available if observer state is unreadable. The Ollama backend has its own lifecycle. A standalone on-demand backend starts with the first activation and can remain idle afterward. Migration records the verified legacy backend definition, replaces it while the gateway is idle and supports restoration from the original plist. Direct connections to the backend and work performed entirely inside a client are outside the gateway's visibility.

## Settings and migration

The manager keeps settings, bounded logs, private control socket and installation records in its existing Application Support directory. Startup method and associated bundle IDs are separate from model policy. Login agents refer to private, versioned runtime copies. Manual mode keeps its definitions with the installation backup. Before service handover the installer checks original job identity, listener ownership and running tasks. Job definitions are hashed. Switching a registered installation stages the replacement before taking over and retains the original restore information.

New users start with Balanced and choose a completion model. Migration retains the selected tag, per-tag metadata, reserve and queue timeout. Existing category switches are preserved and the two new categories default to enabled. The obsolete numeric resident setting remains readable for rollback. Old finite timeouts up to 180 seconds map to Eco, other old durations map to Balanced. Old main-model pin flags stay in the migration backup and configuration for reference. The 2.0 work mode governs actual main-model residency and permits switching. Settings writes are backed up before atomic replacement. The existing default ports are 11434 and 11435.
