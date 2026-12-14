// Run on an Apple Silicon Mac with four installed models. The test raises the
// configured reserve, then injects the critical bit into real macOS memory samples.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createScheduler } from "../scheduler.mjs";
import { defaults, macMemory, runnerLimit, GiB } from "../policy.mjs";

const completion = process.env.ORS_COMPLETION;
const main = process.env.ORS_MAIN;
const embedding = process.env.ORS_EMBEDDING;
const helper = process.env.ORS_AUXILIARY;
if (new Set([main, completion, embedding, helper].filter(Boolean)).size !== 4)
  throw Error("Set ORS_MAIN, ORS_COMPLETION, ORS_EMBEDDING and ORS_AUXILIARY to separate model tags");
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const backend = spawn("/Applications/Ollama.app/Contents/Resources/ollama", ["serve"], {
  env: { ...process.env, OLLAMA_HOST: "127.0.0.1:" + port, OLLAMA_NO_CLOUD: "1", OLLAMA_MAX_LOADED_MODELS: String(runnerLimit()), OLLAMA_KEEP_ALIVE: "-1" },
  stdio: "ignore",
});
const base = "http://127.0.0.1:" + port;
const config = { ...defaults(), workMode: "performance", idleSeconds: -1, autocomplete: completion,
  models: { [helper.toLowerCase()]: { group: "auxiliary", priority: 1 } } };
const releases = [];
let pressure = "normal";
const gateway = createScheduler({ upstream: base, store: {get: () => config},
  memory: async fresh => {
    const host = await macMemory(fresh);
    return pressure === "normal" ? host : { ...host, pressure };
  },
  log(line) {
    const event = JSON.parse(line);
    if (event.event === "unloaded" && event.reason === "memory-pressure") releases.push(...event.models);
  },
});
try {
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  await gateway.initialize();
  await gateway.control["POST /model"]({model: main, action: "load"});
  await gateway.control["POST /model"]({model: embedding, action: "load"});
  await gateway.control["POST /model"]({model: helper, action: "load"});
  const inventory = async () => (await (await fetch(base + "/api/ps")).json()).models.map(m => m.name).sort();
  assert.deepEqual(await inventory(), [main, completion, embedding, helper].sort());

  const measured = await macMemory(true);
  assert.equal(measured.pressure, "normal");
  const oldReserve = config.reserveGiB;
  config.reserveGiB = Math.ceil(measured.total / GiB);
  await gateway.maintain();
  assert.deepEqual(await inventory(), [completion]);
  assert.deepEqual(releases, [helper, embedding, main]);
  console.log(JSON.stringify({ reserveGiB: config.reserveGiB, host: measured, released: releases.slice(),
    remaining: [completion] }));

  config.reserveGiB = oldReserve;
  await gateway.control["POST /model"]({model: embedding, action: "load"});
  releases.length = 0;
  pressure = "critical";
  await gateway.maintain();
  assert.deepEqual(await inventory(), []);
  assert.deepEqual(releases, [embedding, completion]);

  pressure = "normal";
  await gateway.maintain();
  for (let attempt = 0; attempt < 100 && !(await inventory()).includes(completion); attempt++)
    await delay(200);
  assert.deepEqual(await inventory(), [completion]);
  console.log(JSON.stringify({ pressureInput: "injected critical", released: releases, restored: completion }));
} finally {
  gateway.closeAllConnections();
  gateway.close();
  if (backend.exitCode === null) {
    backend.kill("SIGTERM");
    await Promise.race([once(backend,"exit"),delay(5000,undefined,{ref:false})]);
  }
}
