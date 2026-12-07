# Changelog

## 0.1.0-rc.1

- Added local model classification, configurable groups, a protected completion lane, memory admission, request priorities, wait timeouts and bounded activity logs.
- Added a bilingual native management window, menu bar commands and an owner-only Unix management socket.
- Added reversible launchd installation, preservation of the existing backend during verified migrations, an arm64 app build and a DMG.
- Wait for native backend readiness at login, reserve unused gateway ports with launchd, and restore the recognized Ollama background login job after migration.
- Added real-host comparison and explicit compatibility and release gates.

## Initial local implementation

Shared FIFO inference, confirmed native unloading, warm autocomplete and temporary embeddings; installed as two per-user LaunchAgents.
