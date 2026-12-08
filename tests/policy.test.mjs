import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingsStore } from "../control.mjs";
import { defaults, classify, admit, GiB, validate } from "../policy.mjs";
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
