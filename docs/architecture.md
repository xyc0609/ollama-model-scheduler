# Local service architecture

The SwiftUI manager talks to the Node gateway over a mode-0600 Unix socket. Inference and Ollama-compatible APIs bind to IPv4 loopback. A single Ollama backend handles model runners. A verified legacy backend can remain in place during migration. New managed backends use a separate local port, a two-runner limit and disabled cloud features.

## Scheduling

1. Resolve the requested installed tag using Ollama's inventory and model metadata. Classify from capabilities, verified size and parameter count, with per-tag overrides. Only a selected, eligible completion model gets an independent lane. A model that shares a weight blob may have a different template or context. Per-tag settings and requests are retained. Identical manifests of the selected completion model share its protected runner.
2. Queue shared requests through the entire upstream stream. Use model affinity, age and configured priority. Warm completion can proceed during another model's initialization within the already loaded context. Cancellation removes waiters. Streams and forwarded management requests count as active until completion or disconnect.
3. Estimate cold admission using host pressure, available memory, file size, context and prior residency. Request native unload, verify disappearance from the running inventory, and check memory again before dispatch. Embeddings use this lane too and yield after use.
4. Override inference keep-alive with 180 seconds, 900 seconds or an indefinite lease for the current work mode. Explicit native empty unload requests remain supported for unprotected tags. The dedicated completion model uses an indefinite lease. It is initialized at startup. Under elevated pressure a maintenance check releases idle managed main models and confirms the result with Ollama. Admission refuses new cold loads under pressure.
5. The UI reads actual running sizes and context from Ollama. The dashboard estimates used system memory from anonymous non-purgeable pages, wired pages and physical compressor pages. It shows used bytes divided by total bytes. Displayed available memory is total less used. The admission policy separately estimates availability from free and inactive pages. All interface capacities use decimal GB. When inventory times out the UI marks the reading as stale. Activity retains bounded history, rotation and internal correlation IDs. Stored fields exclude request text, headers, keys and model responses.

## Startup and service ownership

| Method | Lifecycle |
|---|---|
| Login | Per-user LaunchAgents start at login. The GUI window is independent. |
| Manual | Job definitions live outside the login LaunchAgents directory. Explicit start registers them for the current session. Stop drains tasks, releases owned models and unregisters jobs. |
| On demand | launchd reserves a loopback socket. A small Swift observer subscribes to NSWorkspace running-application changes (including accessory apps) and sends a local version request when an associated app opens. API connections also activate the gateway. A cold request waits for backend readiness. The observer reads association changes from the installation record, so edits reuse the running jobs. Managed helper executables use stable paths under Application Support. |

The on-demand gateway checks for safe idle shutdown every 30 seconds. It needs at least 60 seconds since the last activity or associated-app transition. Inference, downloads, management streams and both queues keep it alive. The observer remains registered and fail-safe behavior keeps the gateway available if observer state is unreadable. The Ollama backend has its own lifecycle. A standalone on-demand backend starts with the first activation and can remain idle afterward. Migration preserves the independently managed legacy backend. Direct connections to the backend and work performed entirely inside a client are outside the gateway's visibility.

## Settings and migration

The manager keeps settings, bounded logs, private control socket and installation records in its existing Application Support directory. Startup method and associated bundle IDs are separate from model policy. Login agents refer to private, versioned runtime copies. Manual mode keeps its definitions with the installation backup. Before service handover the installer checks original job identity, listener ownership and running tasks. Job definitions are hashed. Switching a registered installation stages the replacement before taking over and retains the original restore information.

New users start with Balanced and choose a completion model. Migration retains the selected tag, per-tag metadata, group limits, reserve and queue timeout. Old finite timeouts up to 180 seconds map to Eco, other old durations map to Balanced. Old main-model pin flags stay in the migration backup and configuration for reference. The 2.0 work mode governs actual main-model residency and permits switching. Settings writes are backed up before atomic replacement. The existing default ports are 11434 and 11435.
