// Run with three installed models and an optional fourth auxiliary model.
// Pressure levels are injected into real macOS readings on isolated ports.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createScheduler } from "../src/scheduler.mjs";
import { defaults, macMemory, runnerLimit, GiB } from "../src/policy.mjs";

const completion = process.env.ORS_COMPLETION;
const main = process.env.ORS_MAIN;
const embedding = process.env.ORS_EMBEDDING;
const helper = process.env.ORS_AUXILIARY;
const models = [main, completion, embedding, helper].filter(Boolean);
if (!main || !completion || !embedding || new Set(models).size !== models.length)
  throw Error("Set ORS_MAIN, ORS_COMPLETION and ORS_EMBEDDING to separate model tags");
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const backend = spawn("/Applications/Ollama.app/Contents/Resources/ollama", ["serve"], {
  env: { ...process.env, OLLAMA_HOST: "127.0.0.1:" + port, OLLAMA_NO_CLOUD: "1", OLLAMA_NOPRUNE: "1",
    OLLAMA_MAX_LOADED_MODELS: String(runnerLimit()), OLLAMA_KEEP_ALIVE: "-1", OLLAMA_CONTEXT_LENGTH: "4096" },
  stdio: "ignore",
});
const base = "http://127.0.0.1:" + port;
const config = { ...defaults(), workMode: "performance", idleSeconds: -1, autocomplete: completion,
  models: helper ? { [helper.toLowerCase()]: { group: "auxiliary", priority: 1 } } : {} };
const releases = [];
let pressure = "normal";
const gateway = createScheduler({ upstream: base, store: {get: () => config},
  backendConfig: { managed: true, context: 4096 },
  memory: async fresh => {
    const host = await macMemory(fresh);
    return pressure === "normal" ? host : { ...host, pressure };
  },
  log(line) {
    const event = JSON.parse(line);
    if (event.event === "unloaded" && ["memory-pressure", "memory-budget"].includes(event.reason))
      releases.push(...event.models);
  },
});
try {
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  await gateway.initialize();
  const request = async (path, body) => fetch("http://127.0.0.1:" + gateway.address().port + path,
    {method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify(body)});
  const generation = {model: main, prompt: "List 200 tree species one at a time and give a sentence about each.",
    stream: true, think: false, options: {num_ctx: 2048, num_predict: 512}};
  const warmed = await request("/api/generate", {...generation, stream: false,
    options:{...generation.options, num_predict:4}});
  assert.equal(warmed.status, 200, await warmed.text());
  await gateway.control["POST /model"]({model: embedding, action: "load"});
  if (helper) await gateway.control["POST /model"]({model: helper, action: "load"});
  const inventory = async () => (await (await fetch(base + "/api/ps")).json()).models.map(m => m.name).sort();
  assert.deepEqual(await inventory(), models.sort());

  const measured = await macMemory(true);
  assert.equal(measured.pressure, "normal");
  const oldReserve = config.reserveGiB;
  config.reserveGiB = Math.ceil(measured.total / GiB);
  await gateway.maintain();
  assert.deepEqual(await inventory(), [completion]);
  assert.deepEqual(releases, [helper, embedding, main].filter(Boolean));
  console.log(JSON.stringify({ reserveGiB: config.reserveGiB, host: measured, released: releases.slice(),
    remaining: [completion] }));

  config.reserveGiB = oldReserve;
  await delay(15_100);
  const restoredMain = await request("/api/generate", {...generation, stream: false,
    options: {...generation.options, num_predict: 4}});
  assert.equal(restoredMain.status, 200, await restoredMain.text());
  await gateway.control["POST /model"]({model: embedding, action: "load"});
  releases.length = 0;
  const active = await request("/api/generate", generation);
  assert.equal(active.status, 200);
  const reader = active.body.getReader();
  const first = await reader.read();
  assert.ok(!first.done && first.value.byteLength > 0);
  pressure = "warning";
  await gateway.maintain();
  assert.deepEqual(await inventory(), [completion, main].sort());
  assert.deepEqual(releases, [embedding]);
  while (!(await reader.read()).done) { /* Confirm the stream can finish. */ }

  pressure = "critical";
  await gateway.maintain();
  assert.deepEqual(await inventory(), []);
  assert.deepEqual(releases, [embedding, main, completion]);

  pressure = "normal";
  await gateway.maintain();
  for (let attempt = 0; attempt < 100 && !(await inventory()).includes(completion); attempt++)
    await delay(200);
  assert.deepEqual(await inventory(), [completion]);
  console.log(JSON.stringify({ pressureInput: "injected warning and critical", protectedActiveStream: true,
    released: releases, restored: completion }));
} finally {
  gateway.closeAllConnections();
  gateway.close();
  if (backend.exitCode === null) {
    backend.kill("SIGTERM");
    await Promise.race([once(backend,"exit"),delay(5000,undefined,{ref:false})]);
  }
}
