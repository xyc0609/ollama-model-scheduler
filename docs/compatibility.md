# API and client compatibility

## 3.0.0-rc.1

On macOS, the local OpenCode CLI completed a Qwen4 turn through the OpenAI-compatible route. An isolated AnythingLLM bundled backend returned a chat reply. The installed Continue extension made a successful generation request from a VS Code extension test host. The editor acceptance step was unobserved. Ollama CLI listed the same two runners as the backend. On Windows 11 ARM64, the Ollama CLI, generation, native embeddings and OpenAI-compatible embeddings were exercised with real local models. Windows desktop client UIs remain untested. [See measurements](validation.md#300-rc1).

Both platforms default to IPv4 loopback at `127.0.0.1:11434`. The OpenAI base URL ends in `/v1`. A Windows user who chooses another port must update each client. Client-supplied context, inference parameters and model selection are preserved. The scheduler manages model lifetime using Ollama keep-alive and explicit unload requests.

## Earlier evidence

The 2.3.0 verification used native chat, native generation, native embeddings and OpenAI-compatible embeddings on Ollama 0.40.22. Three concurrent batches completed BGE and code completion before the main stream ended. The Qwen3-Coder-Next test retained the explicit 262,144-token context. Application priority applies only to a client that supplies a registered local caller key. The gateway preserves ordinary client authorization headers and uses model or task priority when no registration matches. [2.3.0 evidence](validation.md#230-verification)

The table below records 0.x client qualification. See the [2.0.1 verification](validation.md#201-verification) for current checks.

Test host: Apple M4 Max, 128 GiB, Ollama 0.40.21. Inference clients use the same IPv4 loopback base URL as native Ollama. The OpenAI base path is `/v1`. Passing through fields does not add backend capabilities. Clients using IPv6 localhost must also be able to reach IPv4 loopback.

| Client or route | Evidence on this host |
|---|---|
| OpenCode | Real isolated OpenCode server, session model selection and inference. The existing reasoning plugin exposed variants; an outgoing Qwen request carried `reasoning_effort=xhigh`. |
| VS Code Continue | The installed Continue extension ran in a real VS Code extension host. Its native generation request returned a nonempty completion during an OpenCode Qwen load. See the validation report for the separate editor-acceptance outcome. |
| AnythingLLM | A fresh instance of the backend shipped in the installed macOS application created a test workspace and answered a real chat through the scheduler. The desktop chat UI and the user's database were outside that test. |
| Long-term memory | The installed opencode-mem embedding adapter used the OpenAI embeddings route with BGE-M3 and returned 1,024 dimensions. The test did not insert or alter a personal memory. |
| CLI | Real `ollama ps` and native model management against the unchanged client port. A newly registered local manifest was recognized as an embedding model from its capabilities. |
| Native chat and generation | Verified native thinking, streamed content, cancellation and concurrent requests. An existing runner may retain a larger context than a new request asks for. |
| OpenAI chat | Real structured tool call, a reasoning effort request, and idle expiry on the tested Ollama version. |
| Native / OpenAI embeddings | Transient occupancy and release verified. |
| Responses, legacy embeddings, rerank and Messages | The listed routes enter scheduling and forward to the local backend. End-to-end support depends on the particular Ollama version and model; this candidate has no client qualification for these routes. |

The gateway forwards JSON fields including `tools`, `tool_choice`, `think`, `reasoning_effort`, `options.num_ctx`, `stream` and input data. In 2.0 scheduling owns inference `keep_alive` for all managed models. An explicit empty native unload request still releases a non-protected model. Streams are forwarded incrementally. Client disconnects abort the upstream request. Unknown inference POST routes return 501 pending classification. Management data and CLI inventory pass through. The private administration socket is separate from these client APIs.

Effective resident size and context come from `/api/ps`. Disk size, virtual context capacity, RSS and Metal memory describe different things. Estimates depend on available metadata, quantization, context, runner and system load. Direct backend requests and other software that starts a second Ollama service fall outside the gateway's controls.
