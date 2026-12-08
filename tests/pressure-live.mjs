// Run on an Apple Silicon Mac with two installed models. Only the isolated backend
// receives the injected pressure reading. Its runner inventory and unloads are real.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createScheduler } from "../scheduler.mjs";
import { defaults, macMemory } from "../policy.mjs";

const completion = process.env.ORS_COMPLETION;
const main = process.env.ORS_MAIN;
if (!main || !completion || main === completion) throw Error("Set ORS_MAIN and ORS_COMPLETION");
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const backend = spawn("/Applications/Ollama.app/Contents/Resources/ollama", ["serve"], {
  env: { ...process.env, OLLAMA_HOST: "127.0.0.1:" + port, OLLAMA_NO_CLOUD: "1", OLLAMA_MAX_LOADED_MODELS: "2" },
  stdio: "ignore",
});
const base = "http://127.0.0.1:" + port;
const config = { ...defaults(), workMode: "performance", idleSeconds: -1, autocomplete: completion };
let pressure = "normal";
const gateway = createScheduler({ upstream: base, store: {get: () => config},
  memory: async () => ({ ...await macMemory(), pressure }), log() {} });
try {
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  await gateway.initialize();
  await gateway.control["POST /model"]({model: main, action: "load"});
  const inventory = async () => (await (await fetch(base + "/api/ps")).json()).models.map(m => m.name).sort();
  assert.deepEqual(await inventory(), [main, completion].sort());
  pressure = "critical";
  await gateway.maintain();
  assert.deepEqual(await inventory(), [completion]);
  console.log(JSON.stringify({pressureInput: "injected critical", verifiedRealRelease: main, remaining: await inventory()}));
} finally {
  gateway.closeAllConnections();
  gateway.close();
  if (backend.exitCode === null) {
    backend.kill("SIGTERM");
    await Promise.race([once(backend,"exit"),delay(5000,undefined,{ref:false})]);
  }
}
