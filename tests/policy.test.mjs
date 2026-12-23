import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingsStore, activityLog, allocationGuard, callerRegistry } from "../src/control.mjs";
import { defaults, classify, admit, GiB, validate, predictedMemory, idleSeconds, safeContextLength } from "../src/policy.mjs";
import { modelQueue } from "../src/queue.mjs";
import { adaptivePolicy, schedulingPriority } from "../src/adaptive.mjs";
import { responseMetrics, performanceStore } from "../src/telemetry.mjs";
import { finished } from "node:stream/promises";
import { performance } from "node:perf_hooks";

test("missing attention head count cannot bypass the reserve", () => {
  const data = classify(
    { name: "model:27b", size: 55e9 },
    {
      capabilities: ["completion"],
      model_info: {
        "general.architecture": "test",
        "general.parameter_count": 27e9,
        "test.embedding_length": 5120,
        "test.block_count": 64,
      },
    },
    defaults(),
  );
  assert.equal(data.keyLength, 0);
  assert.throws(
    () =>
      admit(
        data,
        { pressure: "normal", available: 100 * GiB },
        { reserveGiB: 200 },
        { context: 2048 },
      ),
    { status: 507 },
  );
  assert.throws(
    () => admit({ ...data, bytes: NaN }, { pressure: "normal", available: 100 * GiB }, defaults()),
    { status: 503 },
  );
});
test("pressure blocks cold loads; a huge model cannot be reassigned to the reserved lane", () => {
  const config = defaults();
  config.models["other:latest"] = { group: "autocomplete" };
  assert.throws(
    () =>
      classify(
        { name: "other", size: 50 * GiB },
        { capabilities: ["completion", "insert"] },
        config,
      ),
    { status: 409 },
  );
  assert.throws(() => admit({ bytes: 1 }, { pressure: "warning", available: 80 * GiB }, config), {
    status: 503,
  });
  assert.throws(() => validate({ ...config, maxResident: 3 }), { status: 400 });
});
test("a cancelled queued job releases its place immediately", async () => {
  const lane = modelQueue(),
    c = new AbortController();
  let release;
  const active = lane.submit(
    "first",
    1,
    1000,
    new AbortController().signal,
    () =>
      new Promise((r) => {
        release = r;
      }),
  );
  await Promise.resolve();
  const waiting = lane.submit("second", 1, 1000, c.signal, () => assert.fail("cancelled job ran"));
  c.abort();
  await assert.rejects(waiting);
  assert.equal(lane.status().waiting, 0);
  release();
  await active;
});

test("hybrid KV layers and exact high-water history constrain long-context estimates", () => {
  const tag = {name: "hybrid:fixture", size: 50e9};
  const info = {
    "general.architecture": "hybrid", "general.parameter_count": 80e9, "hybrid.block_count": 48,
    "hybrid.context_length": 262144, "hybrid.embedding_length": 2048, "hybrid.attention.head_count": 16,
    "hybrid.attention.key_length": 256, "hybrid.attention.value_length": 256,
    "hybrid.attention.head_count_kv": [0, 0, 0, 2],
  };
  const classifier = () => classify(tag, {capabilities:["completion"], model_info:info}, defaults());
  // An incomplete layout cannot discount layers. The known full layout can.
  assert.equal(classifier().kvHeads, 0);
  info["hybrid.attention.head_count_kv"] = Array.from({length:48}, (_, i) => i % 4 === 3 ? 2 : 0);
  const hybrid = classifier();
  assert.equal(hybrid.kvHeads, 24);
  const cold = predictedMemory(hybrid,{context:262144});
  assert.ok(cold.runtime > hybrid.bytes + 6e9 && cold.peak > cold.runtime);
  assert.ok(predictedMemory(hybrid,{context:262144, parallel: 2}).runtime > cold.runtime);
  const observed = cold.runtime + 12e9;
  assert.ok(predictedMemory(hybrid,{context:262144, samples:3, observed}).runtime >= observed);
  assert.throws(() => predictedMemory({...hybrid, bytes: Number.MAX_VALUE}), {status: 503});
});

test("unsafe permanent residency and invalid timers cannot bypass model policy", () => {
  const cfg = defaults();
  cfg.models["large:latest"] = {group: "auxiliary", residency: "always"};
  const model = classify({name:"large", size:55e9}, {capabilities:["completion"],
    model_info:{"general.parameter_count":80e9}}, validate(cfg));
  assert.equal(model.role, "llm");
  assert.equal(idleSeconds(model, cfg), 900);
  cfg.models["large:latest"] = {residency: "custom", idleSeconds: 0};
  assert.throws(() => validate(cfg), {status: 400});
});

test("0.x settings migrate atomically, preserve per-tag edits and keep a byte-identical backup", t => {
  const dir = mkdtempSync(join(tmpdir(), "ors-migration-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const old = {...defaults(), autocomplete: "dedicated:7b", idleSeconds:300,
    reserveGiB:12, models:{"alias:latest":{group:"llm",priority:8,pinned:true}}};
  delete old.workMode;
  const bytes=JSON.stringify(old);
  writeFileSync(join(dir,"settings.json"),bytes);
  const cfg=settingsStore(dir).get();
  assert.equal(cfg.workMode,"balanced");
  assert.equal(cfg.idleSeconds,900);
  assert.equal(cfg.autocomplete,old.autocomplete);
  assert.equal(cfg.reserveGiB,12);
  assert.deepEqual(cfg.models,old.models);
  const backups=readdirSync(dir).filter(name=>name.endsWith(".bak"));
  assert.equal(backups.length,1);
  assert.equal(readFileSync(join(dir,backups[0]),"utf8"),bytes);
  assert.deepEqual(settingsStore(dir).get(),cfg);
  assert.equal(defaults().autocomplete,"");
});

test("settings rotation keeps the original and the ten most recent backups", t => {
  const dir = mkdtempSync(join(tmpdir(), "ors-rotation-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const store = settingsStore(dir);
  store.save(defaults());
  for (let i = 0; i < 16; i++) store.save({...store.get(), queueTimeoutSeconds: 60 + i});
  const copies = readdirSync(dir).filter(name => name.endsWith(".bak"));
  assert.equal(copies.length, 11);
  const values = copies.map(name => JSON.parse(readFileSync(join(dir,name), "utf8")).queueTimeoutSeconds);
  assert.ok(values.includes(180) && values.includes(74));
  const journal = activityLog(dir);
  for (let i = 0; i < 400; i++) journal.write(JSON.stringify({i, text: "x".repeat(3000)}));
  assert.equal(journal.previous().at(-1).i, 399);
  assert.ok(readFileSync(join(dir, "activity.jsonl")).length <= 512 * 1024);
  assert.equal(allocationGuard(dir).read(), undefined);
  writeFileSync(join(dir, "pending-allocation.json"), "{");
  assert.deepEqual(allocationGuard(dir).read(), {corrupt: true});
});

test("Adaptive responds to pressure immediately and debounces power changes", () => {
  let now = 1_000_000;
  const policy = adaptivePolicy(() => now);
  const host = {pressure:"normal", available:64 * GiB, total:128 * GiB};
  const pluggedIn = {source:"ac", thermal:"nominal", percent:80};
  assert.equal(policy.update(host, pluggedIn, 8 * GiB, true, false), "balanced");
  now += 30_000;
  assert.equal(policy.update(host, pluggedIn, 8 * GiB, true, false), "retaining");
  assert.equal(policy.seconds({lastTaskAt: now, loadMs: 1800}), 1800);
  now += 1000;
  const battery = {source:"battery", thermal:"fair", percent:20};
  assert.equal(policy.update(host, battery, 8 * GiB, true, false), "retaining");
  assert.equal(policy.update({...host, pressure: "critical"}, battery, 8 * GiB, true, true), "eco");
  assert.equal(policy.update(host, pluggedIn, 8 * GiB, true, false), "eco");
  now += 60_000;
  assert.equal(policy.update(host, pluggedIn, 8 * GiB, true, false), "retaining");
  assert.equal(idleSeconds({residency:"idle-5"}, {workMode:"adaptive"}, 1800), 300);
});

test("registered callers change queue priority without storing the key or guessing identity", t => {
  const dir = mkdtempSync(join(tmpdir(), "ors-caller-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const callers = callerRegistry(dir);
  const app = "org.example.voice";
  const token = callers.create(app);
  assert.equal(callers.identify(token), app);
  assert.ok(!readFileSync(join(dir, "local-callers.json"), "utf8").includes(token));
  const config = {...defaults(), appPriorities: {[app]: 9}, taskPriorities: {"embedding-batch": 1}};
  assert.equal(schedulingPriority(config,{role:"embedding",name:"vectors"},"embedding",12,callers.identify(app)), 1);
  assert.equal(schedulingPriority(config,{role:"llm",name:"voice"},"generation",0,callers.identify(token)), 9);
  const updated = callers.create(app);
  assert.notEqual(token, updated);
  assert.equal(callers.identify(token), undefined);
  callers.remove(app);
  assert.equal(callers.identify(updated), undefined);
});

test("performance measures wire output and keeps the original response bytes", async () => {
  const wire = responseMetrics(performance.now());
  const parser = wire.stream("application/x-ndjson");
  const original = '{"response":"private-text","done":false}\n{"done":true,"eval_count":8,"eval_duration":1000000000,"load_duration":2000000,"total_duration":1002000000}\n';
  let copied = "";
  parser.on("data", chunk => { copied += chunk; });
  parser.end(original);
  await finished(parser);
  assert.equal(copied, original);
  assert.equal(wire.observation.tokensPerSecond, 8);
  assert.equal(wire.observation.loadMs, 2);
  assert.ok(wire.observation.firstTokenMs >= 0);
  const store = performanceStore();
  store.record("a:latest", "success", wire.observation);
  store.record("b:latest", "failed");
  assert.equal(store.query("", 1e6).failed, 1);
  assert.equal(store.query("a:latest", 1e6).metrics.tokensPerSecond.mean, 8);
  assert.ok(!JSON.stringify(store.query("", 1e6)).includes("private-text"));
});

test("context recommendation finds the highest safe context without changing requests", () => {
  const model = {bytes: 30e9, contextLength: 262144, kvHeads:24, keyLength:256, valueLength:256, width:2048};
  const max = safeContextLength(model, 37e9, {parallel: 2});
  assert.ok(max > 4096 && max < 262144);
  assert.ok(predictedMemory(model, {context:max, parallel:2}).peak <= 37e9);
  assert.ok(predictedMemory(model, {context:max+1, parallel:2}).peak > 37e9);
});
