import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createScheduler } from "./scheduler.mjs";

const small = "autocomplete:7b";
const first = "chat:27b";
const second = "new-model:30b";
const embed = "embed:latest";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, { stalled = false, delayNewRunner = false } = {}) {
  const loaded = new Set([small, first]);
  const events = [];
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
      if (req.url === "/api/version") return json({version:"fixture"});
      if (req.url === "/api/tags")
        return json({
          models: [small, first, second, embed].map((name) => ({
            name,
            digest: name,
            size: 1024 ** 3,
          })),
        });
      if (req.url === "/api/ps") {
        if (initializing) res.statusCode = 503;
        return json({ models: [...loaded].map((name) => ({ name })) });
      }
      const pieces = [];
      for await (const chunk of req) pieces.push(chunk);
      const body = JSON.parse(Buffer.concat(pieces).toString());
      if (req.url === "/api/show")
        return json({
          capabilities: body.model === embed ? ["embedding"] : ["completion"],
          model_info: { "general.parameter_count": body.model === small ? 7e9 : 27e9 },
        });
      if (req.url === "/api/generate" && body.keep_alive === 0 && !body.prompt) {
        events.push({ unload: body.model });
        if (!stalled) setTimeout(() => loaded.delete(body.model), 130);
        return json({ done_reason: "unload" });
      }
      assert.ok(loaded.size < 2 || loaded.has(body.model));
      loaded.add(body.model);
      events.push({ body, models: [...loaded] });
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
    memory: async () => ({ available: 120 * 1024 ** 3, pressure: "normal" }),
    log() {},
  });
  const gateway = await listen(t, scheduler);
  const post = (path, body) =>
    fetch(gateway + path, { method: "POST", body: JSON.stringify(body) });
  return { loaded, events, post, releaseOld, newRunner, control: scheduler.control };
}

test("a second large request waits for the first stream and for confirmed unload", async (t) => {
  const { loaded, events, post, releaseOld } = await setup(t);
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

test("embedding uses the shared slot and yields it back before a queued chat", async (t) => {
  const { events, post } = await setup(t);
  assert.equal((await post("/v1/embeddings", { model: embed, input: "memory query" })).status, 200);
  assert.equal((await post("/api/chat", { model: second, messages: [] })).status, 200);
  assert.deepEqual(
    events.map(({ unload, body }) => unload ?? body.model),
    [first, embed, embed, second],
  );
  assert.deepEqual(events.at(-1).models, [small, second]);
});

test("an uninstalled name cannot evict the active model", async (t) => {
  const { events, post } = await setup(t);
  assert.equal((await post("/api/generate", { model: "not-installed", prompt: "hi" })).status, 404);
  assert.deepEqual(events, []);
});

test("warm autocomplete does not depend on /api/ps during another model's initialization", async (t) => {
  const { post, newRunner, releaseOld } = await setup(t, { delayNewRunner: true });
  const chat = post("/api/chat", { model: second, messages: [] });
  await newRunner;
  const result = await post("/api/generate", { model: small, prompt: "prefix" });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).response, "OK");
  releaseOld();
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
