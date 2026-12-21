import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingsStore, activityLog, allocationGuard } from "../control.mjs";
import { defaults, classify, admit, GiB, validate, predictedMemory, idleSeconds } from "../policy.mjs";
import { modelQueue } from "../queue.mjs";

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
