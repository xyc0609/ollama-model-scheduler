import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defaults } from "../src/policy.mjs";
import { createScheduler } from "../src/scheduler.mjs";

const small = "autocomplete:7b";
const first = "chat:27b";
const second = "new-model:30b";
const embed = "embed:latest";
const smallAlias = "completion-alias:latest";
const auxiliary = "helper:latest";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, { vram = () => undefined, graphics = () => undefined, stalled = false, failNewRunner = false, delayNewRunner = false, version = "0.40.22",
  pressure = () => "normal", available = () => 120 * 1024 ** 3, options = {} } = {}) {
  const loaded = new Set([small, first]);
  const events = [];
  const active = new Set();
  let releaseOld;
  const streamGate = new Promise((resolve) => {
    releaseOld = resolve;
  });
  let initializing = false;
  let markInitializing;
  const newRunner = new Promise((resolve) => {
    markInitializing = resolve;
  });
  t.after(releaseOld);
  const endpoint = await listen(
    t,
    createServer(async (req, res) => {
      const json = (value) => res.end(JSON.stringify(value));
      if (req.url === "/api/version") return json({version});
      if (req.url === "/api/tags")
        return json({
          models: [small, first, second, embed, smallAlias, auxiliary].map((name) => ({
            name,
            digest: name === smallAlias ? small : name,
            size: 1024 ** 3,
          })),
        });
      if (req.url === "/api/ps") {
        if (initializing) res.statusCode = 503;
        return json({ models: [...loaded].map((name) => ({ name, digest: name, size: 1024 ** 3, size_vram:vram(name), context_length: 4096 })) });
      }
      const pieces = [];
      for await (const chunk of req) pieces.push(chunk);
      const body = JSON.parse(Buffer.concat(pieces).toString());
      if (req.url === "/api/show")
        return json({
          capabilities: body.model === embed ? ["embedding"] : ["completion"],
          model_info: { "general.parameter_count": [small, embed, smallAlias, auxiliary].includes(body.model) ? 7e9 : 27e9,
            "general.architecture": "fixture", "fixture.context_length": 4096,
            "fixture.block_count": 32, "fixture.embedding_length": 2048, "fixture.attention.head_count_kv": 8,
            "fixture.attention.head_count": 32 },
        });
      if (req.url === "/api/generate" && body.keep_alive === 0 && !body.prompt) {
        assert.ok(!active.has(body.model), "unload attempted against an active fixture");
        events.push({ unload: body.model });
        if (!stalled) setTimeout(() => loaded.delete(body.model), 130);
        return json({ done_reason: "unload" });
      }
      assert.ok(!([first,second].includes(body.model) && [...loaded].some(name => [first,second].includes(name) && name !== body.model)));
      loaded.add(body.model);
      events.push({ body, models: [...loaded], parallelWith: [...active] });
      active.add(body.model);
      res.on("close", () => active.delete(body.model));
      if (failNewRunner && body.model === second) {
        res.statusCode = 500;
        return json({error: "fixture failed after allocation"});
      }
      if (delayNewRunner && body.model === second) {
        initializing = true;
        markInitializing();
        await streamGate;
        initializing = false;
      }
      if (body.stream) {
        res.write("one\n");
        await streamGate;
        res.end("two\n");
      } else {
        json({ response: "OK" });
      }
    }),
  );
  const scheduler = createScheduler({
    upstream: endpoint,
    autocomplete: small,
    unloadTimeout: 250,
    recoveryDelay: 80,
    ...options,
    memory: async () => ({ graphics:graphics(), available: available(), total: 128 * 1024 ** 3, pressure: pressure() }),
    log() {},
  });
  const gateway = await listen(t, scheduler);
  const post = (path, body, signal) =>
    fetch(gateway + path, { method: "POST", body: JSON.stringify(body), signal });
  return { loaded, events, post, releaseOld, newRunner, maintain: scheduler.maintain, control: scheduler.control };
}

test("a second large request waits for the first stream and for confirmed unload", async (t) => {
  const { loaded, events, post, releaseOld } = await setup(t);
  await (await post("/api/generate", { model: small, prompt: "warm" })).text();
  const stream = await post("/v1/chat/completions", { model: first, stream: true });
  const next = post("/v1/chat/completions", { model: second, reasoning_effort: "max" });
  const autocomplete = await post("/api/generate", { model: small, prompt: "prefix" });
  assert.equal(autocomplete.status, 200);
  await autocomplete.text();
  assert.equal(events.at(-1).body.keep_alive, -1);
  assert.deepEqual([...loaded], [small, first]);

  releaseOld();
  assert.equal(await stream.text(), "one\ntwo\n");
  assert.equal((await next).status, 200);
  assert.deepEqual(events.at(-2), { unload: first });
  assert.equal(events.at(-1).body.reasoning_effort, "max");
  assert.deepEqual(events.at(-1).models, [small, second]);
});

test("an unconfirmed unload blocks dispatch and autocomplete stays reserved", async (t) => {
  const { loaded, events, post } = await setup(t, { stalled: true });
  const result = await post("/api/chat", { model: second, messages: [] });
  assert.equal(result.status, 503);
  assert.match(await result.text(), /confirm model unload/u);
  assert.deepEqual([...loaded], [small, first]);
  assert.deepEqual(events, [{ unload: first }]);
  assert.equal((await post("/api/generate", { model: small, keep_alive: 0 })).status, 409);
});

test("embedding and completion remain resident through a main-model switch", async (t) => {
  const { events, post } = await setup(t);
  assert.equal((await post("/v1/embeddings", { model: embed, input: "memory query" })).status, 200);
  assert.equal((await post("/api/chat", { model: second, messages: [] })).status, 200);
  assert.deepEqual(
    events.map(({ unload, body }) => unload ?? body.model),
    [embed, first, second],
  );
  assert.deepEqual(events.at(-1).models, [small, embed, second]);
});

test("an uninstalled name cannot evict the active model", async (t) => {
  const { events, post } = await setup(t);
  assert.equal((await post("/api/generate", { model: "not-installed", prompt: "hi" })).status, 404);
  assert.deepEqual(events, []);
});

test("a cold allocation holds new dispatch when Ollama cannot confirm runner inventory", async (t) => {
  const { post, newRunner, releaseOld, events } = await setup(t, { delayNewRunner: true });
  await (await post("/api/generate", { model: small, prompt: "warm" })).text();
  const chat = post("/api/chat", { model: second, messages: [] });
  await newRunner;
  const completion = post("/api/generate", { model: small, prompt: "prefix" });
  await delay(25);
  assert.ok(!events.some(event => event.body?.prompt === "prefix"));
  releaseOld();
  const result = await completion;
  assert.equal(result.status, 200);
  assert.equal((await result.json()).response, "OK");
  assert.equal((await chat).status, 200);
});

test("service handover refuses an active stream and stops new work until resumed", async (t) => {
  const { post, releaseOld, control } = await setup(t);
  const response = await post("/api/chat", { model: first, stream: true });
  await assert.rejects(control["POST /drain"](), { status: 409 });
  releaseOld();
  await response.text();
  await delay(5);
  await control["POST /drain"]();
  assert.equal((await post("/api/chat", { model: first })).status, 503);
  await control["POST /resume"]();
  assert.equal((await post("/api/chat", { model: first })).status, 200);
});

test("status shows active work and flags stale residency while Ollama loads", async (t) => {
  const { post, newRunner, releaseOld, control } = await setup(t, { delayNewRunner: true });
  const pending = post("/api/chat", { model: second, messages: [] });
  await newRunner;
  const status = await control["GET /status"]();
  assert.equal(status.queue.active, second);
  assert.equal(status.residencyFresh, false);
  releaseOld();
  assert.equal((await pending).status, 200);
});

test("concurrent first requests wait for the backend without replaying inference", async t => {
  let probes = 0;
  const backend = await listen(t,createServer((req,res) => {
    if(req.url === "/api/version") {probes++; if(probes === 1){res.statusCode=503;res.end();return;}res.end('{"version":"ready"}');return;}
    res.end('{"models":[]}');
  }));
  const gateway = await listen(t,createScheduler({upstream:backend,log(){}}));
  const result = await Promise.all([fetch(gateway+"/api/tags"),fetch(gateway+"/api/ps")]);
  for(const response of result){assert.equal(response.status,200);assert.deepEqual(await response.json(),{models:[]});}
  assert.equal(probes,2);
});

test("critical pressure does not interrupt a stream and releases completion last", async t => {
  let level = "normal";
  let now = Date.now();
  const { post, loaded, events, releaseOld, maintain } = await setup(t, {
    pressure: () => level, options: { clock: () => now },
  });
  await (await post("/api/embed", {model: embed, input: "fixture"})).text();
  const stream = await post("/api/chat", {model: first, stream: true});
  level = "critical";
  await maintain();
  assert.deepEqual([...loaded], [first]);
  assert.deepEqual(events.filter(row => row.unload).map(row => row.unload), [embed, small]);
  releaseOld();
  await stream.text();
  await delay(10);
  await maintain();
  assert.deepEqual([...loaded], []);
  assert.deepEqual(events.filter(row => row.unload).map(row => row.unload), [embed, small, first]);
  level = "normal";
  await maintain();
  assert.ok(!loaded.has(small));
  now += 15_100;
  await maintain();
  for (let i = 0; i < 30 && !loaded.has(small); i++) await delay(10);
  assert.ok(loaded.has(small));
});

test("verified warm main, embedding and completion runners execute concurrently", async t => {
  const { post, events, releaseOld, control } = await setup(t);
  const chat = { model: first, messages: [] };
  const vector = { model: embed, input: "retrieve" };
  const completion = { model: small, prompt: "code" };
  for (const [path, body] of [["/api/chat", chat], ["/api/embed", vector], ["/api/generate", completion]]) {
    assert.equal((await post(path, body)).status, 200);
  }
  const stream = await post("/api/chat", { ...chat, stream: true });
  const retrieval = await post("/api/embed", { ...vector, stream: true });
  assert.equal((await post("/api/generate", completion)).status, 200);
  assert.deepEqual(events.at(-1).parallelWith, [first, embed]);
  const status = await control["GET /status"]();
  assert.equal(status.execution.active, 2);
  releaseOld();
  await Promise.all([stream.text(), retrieval.text()]);
});

test("a backend without an Ollama version response uses serial dispatch", async t => {
  const { post, events, releaseOld, control } = await setup(t, {version: "custom-backend"});
  for (const [path, body] of [["/api/chat", {model: first}], ["/api/embed", {model: embed, input: "query"}]])
    assert.equal((await post(path, body)).status, 200);
  const stream = await post("/api/chat", { model: first, stream: true });
  const request = post("/api/embed", { model: embed, input: "serial" });
  await delay(20);
  assert.ok(!events.some(event => event.body?.input === "serial"));
  assert.equal((await control["GET /status"]()).execution.mode, "unsupported-backend");
  releaseOld();
  assert.equal((await request).status, 200);
  await stream.text();
});

test("cancelling a cold load keeps its reservation until the backend answers", async t => {
  const { post, events, newRunner, releaseOld, control } = await setup(t, { delayNewRunner: true });
  const cancel = new AbortController();
  const cancelled = assert.rejects(post("/api/chat", {model: second}, cancel.signal), { name: "AbortError" });
  await newRunner;
  cancel.abort();
  await cancelled;
  const next = post("/api/embed", {model: embed, input: "wait"});
  await delay(20);
  assert.ok(!events.some(event => event.body?.model === embed));
  assert.ok((await control["GET /status"]()).execution.reservedBytes > 0);
  releaseOld();
  assert.equal((await next).status, 200);
});

test("a warm retrieval can finish while an old main switch is waiting", async t => {
  let now = Date.now();
  const { post, events, releaseOld } = await setup(t, {options: {clock: () => now}});
  await (await post("/api/embed", {model: embed, input: "warm"})).text();
  const stream = await post("/api/chat", {model: first, stream: true});
  const swap = post("/api/chat", {model: second});
  await delay(30);
  now += 10_000;
  assert.equal((await post("/api/embed", {model: embed, input: "parallel"})).status, 200);
  assert.ok(!events.some(event => event.unload === first));
  releaseOld();
  await stream.text();
  assert.equal((await swap).status, 200);
});

test("the load deadline does not terminate a ready stream", async t => {
  const { post, releaseOld } = await setup(t, {options: {loadTimeoutMs: 80}});
  const streaming = await post("/api/chat", {model: second, stream: true});
  assert.equal(streaming.status, 200);
  await delay(110);
  releaseOld();
  assert.equal(await streaming.text(), "one\ntwo\n");
});

test("a stuck load reaches its load deadline while inference is unlimited", async t => {
  const { post, newRunner, releaseOld } = await setup(t, {delayNewRunner: true,
    options: {loadTimeoutMs: 80, inferenceTimeoutMs: 0}});
  const pending = post("/api/chat", {model: second});
  await newRunner;
  const response = await pending;
  assert.equal(response.status, 504);
  assert.match(await response.text(), /Model load timed out/u);
  releaseOld();
});

test("per-model timers apply without locking a preferred main model", async t => {
  let now = Date.now();
  const config = { ...defaults(), workMode: "performance", idleSeconds: -1, autocomplete: small,
    models: { [first]: {residency: "prefer"}, [embed]: {residency: "custom", idleSeconds: 2},
      [auxiliary]: {group: "auxiliary", residency: "always"} } };
  const {post, loaded, maintain} = await setup(t, {options: {store:{get: () => config}, clock: () => now}});
  assert.equal((await post("/api/embed", {model: embed, input: "temporary"})).status, 200);
  assert.equal((await post("/api/generate", {model: auxiliary, prompt: "keep"})).status, 200);
  now += 3000;
  await maintain();
  assert.deepEqual([...loaded], [small, first, auxiliary]);
  assert.equal((await post("/api/chat", {model: second})).status, 200);
  assert.deepEqual([...loaded], [small, auxiliary, second]);
});

test("resource release waits for active work and keeps the protected completion model", async t => {
  const {post, loaded, events, releaseOld, maintain, control} = await setup(t);
  await (await post("/api/embed", {model: embed, input: "fixture"})).text();
  const stream = await post("/api/chat", {model: first, stream: true});
  await control["POST /resources"]({action: "pause"});
  assert.equal((await post("/api/embed", {model: embed, input: "paused"})).status, 503);
  await control["POST /resources"]({action: "completion-only"});
  await maintain();
  assert.ok(loaded.has(first));
  assert.ok(!events.some(event => event.unload));
  releaseOld();
  await stream.text();
  await delay(10);
  await maintain();
  assert.deepEqual([...loaded], [small]);
  await control["POST /resources"]({action: "resume"});
  assert.equal((await post("/api/embed", {model: embed, input: "resumed"})).status, 200);
});

test("Adaptive can preload a learned auxiliary model without switching the live main", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ors-preload-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const profilePath = join(dir, "profiles.json");
  const appID = "org.example.local-client";
  const backend = JSON.stringify(["0.40.22", null, null, null, null, null]);
  const now = Date.now();
  const entries = [second, embed].map((name, i) => [String(i + 1).repeat(64), {
    name, digest: name, backend, lastUsed: now, lastClient: appID, lastClientAt: now, lastTaskAt: now,
    useScore: 3, loadMs: 1500,
  }]);
  writeFileSync(profilePath, JSON.stringify({schema: 1, rows: entries}));
  const config = {...defaults(), workMode:"adaptive", preload:true, autocomplete:small};
  const { post, loaded, maintain, events } = await setup(t, {options: {
    store: {get: () => config}, profilePath, power: () => ({source:"ac", thermal:"nominal"}),
    demandState: () => ({running:true, apps:[appID], changed:now}),
    clock: () => now,
  }});
  await (await post("/api/chat", {model:first})).text();
  await delay(10);
  await maintain();
  for (let attempt = 0; !loaded.has(embed) && attempt < 30; attempt++) await delay(10);
  assert.deepEqual([...loaded], [small, first, embed]);
  assert.ok(!events.some(event => event.unload));
});

for (const [mode, seconds] of [["eco", 180], ["balanced", 900], ["performance", -1]]) {
  test(`${mode} controls per-model idle expiry, including OpenAI and legacy pin flags`, async t => {
    let now = 1_000_000;
    const config = { ...defaults(), workMode: mode, idleSeconds: seconds, autocomplete: small,
      models: { [first]: { pinned: true } } };
    const { post, loaded, events, maintain } = await setup(t, {
      options: { store: { get: () => config }, clock: () => now },
    });
    const response = await post("/v1/embeddings", { model: embed, input: "test", keep_alive: 0 });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(events.at(-1).body.keep_alive, -1);
    await delay(10);
    now += seconds > 0 ? seconds * 1000 : 1_800_000;
    await maintain();
    assert.deepEqual([...loaded], seconds > 0 ? [small] : [small, first, embed]);
  });
}

test("a cold auxiliary request under a constrained real-memory reading prefers an idle low-priority helper", async t => {
  const config = { ...defaults(), autocomplete: small, models: { [auxiliary]: { group: "auxiliary" } } };
  let available = 120 * 1024 ** 3;
  const { post, events, loaded } = await setup(t, { available: () => available,
    options: { store: { get: () => config } } });
  assert.equal((await post("/api/generate", { model: auxiliary, prompt: "fixture" })).status, 200);
  available = 8.75 * 1024 ** 3;
  const sampler = setInterval(() => {
    if (events.some(event => event.unload === auxiliary)) available = 120 * 1024 ** 3;
  }, 5);
  try { assert.equal((await post("/api/embed", { model: embed, input: "fixture" })).status, 200); }
  finally { clearInterval(sampler); }
  assert.deepEqual(events.filter(event => event.unload).map(event => event.unload), [auxiliary]);
  assert.deepEqual([...loaded], [small, first, embed]);
});

test("failed selection retains the prior configuration", async t => {
  let config = { ...defaults(), autocomplete: small };
  const store = { get: () => config, save: value => {config = value;} };
  const {control} = await setup(t, { options: {store} });
  await assert.rejects(control["POST /settings"]({...config, autocomplete: first}), {status:409});
  assert.equal(config.autocomplete, small);
});

test("an identical manifest alias uses the protected runner and cannot release it", async t => {
  const {post,events,loaded}=await setup(t);
  const r=await post("/api/generate",{model:smallAlias,prompt:"code",keep_alive:0});
  assert.equal(r.status,200);
  assert.equal(events.at(-1).body.model,small);
  assert.equal(events.at(-1).body.keep_alive,-1);
  assert.deepEqual([...loaded],[small,first]);
  assert.equal((await post("/api/generate",{model:smallAlias,keep_alive:0})).status,409);
});

test("an unqualified semantic version stays serial despite positive inventory", async t => {
  const { post, control } = await setup(t, {version: "9.9.9"});
  await (await post("/api/chat", {model: first})).text();
  assert.equal((await control["GET /status"]()).execution.mode, "unsupported-backend");
});

test("a failed cold request releases only its newly created runner", async t => {
  const { post, loaded, events } = await setup(t, {failNewRunner: true});
  const response = await post("/api/chat", {model:second});
  assert.equal(response.status, 500);
  await response.text();
  await (await post("/api/embed", {model:embed, input:"after failure"})).text();
  assert.deepEqual([...loaded], [small, embed]);
  assert.deepEqual(events.filter(e => e.unload).map(e => e.unload), [first, second]);
});

test("VRAM pressure releases an idle GPU helper, preserves CPU runners and rejects unsafe allocations", async t => {
  let pressure = "normal";
  const {post,loaded,maintain,events} = await setup(t, {
    graphics:()=>({pressure}), vram:name=>name === embed || name === small ? 1024**3 : 0
  });
  assert.equal((await post("/api/embed",{model:embed,input:"test"})).status,200);
  pressure = "warning";
  await maintain();
  assert.deepEqual([...loaded],[small,first]);
  assert.deepEqual(events.filter(row=>row.unload).map(row=>row.unload),[embed]);
  pressure = "critical";
  assert.equal((await post("/api/chat",{model:second})).status,503);
  assert.deepEqual([...loaded],[small,first]);
});
