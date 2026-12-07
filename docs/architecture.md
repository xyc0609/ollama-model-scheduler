# Architecture and settings

## Ownership of requests

Clients connect to a loopback Node HTTP gateway. A single Ollama server owns all model runners. In a verified migration from the earlier scheduler, the original Ollama backend stays running and the installer replaces only its gateway. The manager saves the original LaunchAgent plist before making the handover. Standalone mode starts the official Ollama executable with a separate loopback backend port, two loaded models maximum and cloud features disabled. Clients that connect directly to the backend bypass the scheduler.

The SwiftUI window and menu bar communicate over a mode-0600 Unix socket in the user's Application Support directory. Administrative routes are available on that socket only. There is no telemetry, cloud classifier or remote management service. Streaming bodies flow through the gateway; request contents, authorization headers and responses are excluded from activity logs. Logs include local model identifiers, bounded in-memory history, and two rotating event files of approximately 512 KiB each.

## Dispatch

1. Resolve the exact installed tag against Ollama's inventory. Cache scalar metadata by name and digest. An unknown tag returns 404 before eviction.
2. Apply explicit group assignments or classify using capabilities, file size and parameter count. The selected dedicated completion model must report completion capability, a known positive parameter count up to 14 billion and a file size up to 12 GiB. Additional small models run on the shared lane. A custom name cannot create another large-model lane.
3. Serialize shared work through the complete upstream stream. The independent completion lane can continue on its verified warm runner during another model's initialization. Queue selection considers model priority, age and bounded affinity. The queue removes disconnected or expired waiters.
4. Before changing the shared resident, check the modeled budget including reclaimable old-model memory. Request unload using native Ollama, wait for the old tag to disappear from `/api/ps`, re-read host memory and re-check the budget. Failure prevents dispatch. A cold completion load also goes through admission.
5. Account for model bytes, context-dependent KV estimates, observed residency and headroom. The macOS adapter reads `vm_stat` and system memory pressure on demand. Available memory is an estimate from free plus inactive pages; Ollama's runner size, process RSS and wired unified memory are separate measurements. A warm request within its resident context can finish when new cold loads would be refused.
6. Embedded inputs use the exclusive lane and release it after the response. Pinning a shared model prevents automatic replacement until explicitly unloaded. The protected completion model rejects explicit unload through the proxy. Models are revalidated from Ollama after a restart.

## Configuration

Settings are saved atomically with a backup before replacement. The default settings file is `~/Library/Application Support/Ollama Residency Manager/settings.json`. Use the Models and Settings screens or submit a full validated settings document to the Unix socket. Enabled groups each allow one resident, subject to the global and shared-lane limits.

| Field | Default | Meaning |
|---|---:|---|
| maxResident | 2 | Global limit of 1 or 2. A limit of 1 combined with a warm protected completion model prevents a second model from loading. |
| reserveGiB | 8 | Estimated minimum available memory after admission. |
| idleSeconds | 300 | Default idle residency requested for shared inference. Explicit native caller durations are retained unless a pin or temporary embedding rule applies. |
| queueTimeoutSeconds | 180 | Maximum wait before dispatch. Streams have a separate 30-minute request deadline. |
| autocomplete | qwen2.5-coder:7b-base | Exact selected tag for the dedicated lane. |
| groups | llm, autocomplete, embedding | Named groups with a limit of 0 or 1. Zero disables new work. |
| models | empty object | Per canonical tag: optional group, pinned flag and priority from 0 to 9. |

The inference API binds only to IPv4 loopback. Default ports are 11434 and 11435. Change ports while disabled. Settings changes during active requests are refused. With a standalone native install on a custom port, point the client at that port. Login startup belongs to the current user's graphical session. Each LaunchAgent is supervised by launchd; the UI can be quit independently. On platforms other than macOS the memory provider needs an implementation and real tests.

## Related implementations

The official Ollama scheduler supplies load, unload, runner inventory and a global cap. The Model Queue Proxy uses a single model-affine Python worker. Its fixed inference path list at the tested revision omits modern native embedding and Responses paths. llama-swap provides process-level groups and matrices. ollamaMQ provides multi-backend routing and fair queuing. This project keeps a single Ollama backend and separates warm completion from large-model switching. No third-party scheduling source is bundled. [Ollama](https://github.com/ollama/ollama/blob/v0.40.21/server/sched.go) · [Model Queue Proxy](https://github.com/megamen32/ollama-model-queue-proxy/tree/66fdbcc0da62411df512a4ccabd468558a16eadc) · [llama-swap](https://github.com/mostlygeek/llama-swap) · [ollamaMQ](https://github.com/Chleba/ollamaMQ)

On a fresh installation on unused ports the managed LaunchAgent registers the IPv4 loopback listening socket with launchd. The bundled native helper takes that descriptor and replaces itself with the existing Node gateway. This keeps the port reserved across gateway process restarts without adding a daemon. A live migration on a previously occupied port keeps the existing Node binding method. When taking port 11434, the installer recognizes the official Ollama Squirrel login job by its bundle and program identity, records its enabled state, and temporarily suppresses that competing launch. Disabling or uninstalling the manager restores its previous enabled state. A manually started development gateway binds its own port. A first request waits for native Ollama readiness; interrupted reads of the installed or running model inventory can be retried. Inference and unload operations are never automatically replayed. [Apple socket activation API](https://developer.apple.com/documentation/xpc/launch_activate_socket)
