# Contributing

Use a feature branch in the existing repository. Keep the service independent from the desktop UI and keep model classification local. Reuse Ollama's native APIs. Changes to an inference route must preserve unknown JSON fields, streaming, cancellation and upstream status semantics.

Run `node --test --test-timeout=30000 tests/scheduler.test.mjs tests/policy.test.mjs tests/cross-platform.test.mjs` before submitting a change. Include a real-device check for changes involving residency, native memory or launchd. Document hardware, exact Ollama and model revisions, sampling gaps and prerequisites. Exclude private prompts, client configuration, secrets, unredacted logs, runtime data and build products from commits.

Build on a Mac with `bash scripts/build-macos.sh`. On Windows, use `node scripts/build-windows.mjs x64 --verify` or substitute `arm64` on ARM64. Signing credentials must stay outside the repository. Release assets are prepared locally; publishing a tag, repository or release is a separate maintainer decision.
