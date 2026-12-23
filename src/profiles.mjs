import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";

const maxProfiles = 128;
const positive = n => Number.isFinite(n) && n > 0;

export function profileKey(model, backend, context, options, operation) {
  if (!model.digest || !backend) return;
  return createHash("sha256").update(JSON.stringify([
    model.digest, model.quantization, model.bytes, backend, context, options, operation,
  ])).digest("hex");
}

export function modelProfiles(path) {
  const records = new Map();
  if (path) {
    try {
      if (statSync(path).size <= 256 * 1024) {
        const saved = JSON.parse(readFileSync(path, "utf8"));
        if (saved.schema === 1 && Array.isArray(saved.rows)) {
          for (const [key, row] of saved.rows.slice(-maxProfiles)) {
            if (/^[a-f0-9]{64}$/.test(key) && row && positive(row.lastUsed)) records.set(key, row);
          }
        }
      }
    } catch { /* Missing or invalid history must not prevent startup. */ }
  }
  let writing = false, timer, dirty = false;
  function flushLater() {
    if (!path || writing || timer || !dirty) return;
    timer = setTimeout(async () => {
      timer = undefined;
      writing = true;
      dirty = false;
      const temporary = path + "." + process.pid + ".tmp";
      try {
        await writeFile(temporary, JSON.stringify({ schema: 1, rows: [...records] }), { mode: 0o600, flag: "wx" });
        await rename(temporary, path);
      } catch {
        await unlink(temporary).catch(() => {});
      } finally {
        writing = false;
        flushLater();
      }
    }, 5000);
    timer.unref();
  }
  return {
    get: key => records.get(key),
    latest(model, backend) {
      return [...records.values()].reverse().find(row =>
        row.digest === model.digest && row.backend === backend && row.name === model.name);
    },
    recent(backend) {
      return [...records.values()].filter(row => row.backend === backend && row.lastClient && row.lastTaskAt)
        .sort((a, b) => b.lastTaskAt - a.lastTaskAt);
    },
    record(key, model, backend, observation) {
      if (!key) return;
      const before = records.get(key) ?? { samples: 0, failures: 0 };
      const row = {
        ...before, name: model.name, digest: model.digest, backend,
        parameters: Number.isFinite(model.parameters) ? model.parameters : undefined,
        quantization: model.quantization, weights: model.bytes,
        lastUsed: observation.at, context: observation.context ?? before.context,
      };
      if (!observation.failed && observation.task) {
        const elapsed = Math.max(0, observation.at - (before.lastTaskAt ?? observation.at));
        row.useScore = Math.min(32, (before.useScore ?? 0) * Math.exp(-elapsed / 3_600_000) + 1);
        row.lastTaskAt = observation.at;
        if (observation.client) {
          row.lastClient = observation.client;
          row.lastClientAt = observation.at;
        }
      }
      if (!observation.failed && observation.preload) row.lastPreloadAt = observation.at;
      if (observation.failed) {
        row.failures++;
        row.lastFailure = observation.at;
      } else if (positive(observation.size)) {
        row.runtime = observation.size;
        row.vram = Number.isSafeInteger(observation.vram) && observation.vram <= observation.size
          ? observation.vram : undefined;
        row.highWater = Math.max(observation.size, before.highWater ?? 0);
        if (positive(observation.predicted)) row.errorBytes = observation.size - observation.predicted;
        if (positive(observation.loadMs)) {
          row.loadMs = observation.loadMs;
          row.samples++;
        }
        if (Number.isFinite(observation.hostDelta)) row.hostDelta = observation.hostDelta;
      }
      records.delete(key);
      records.set(key, row);
      if (records.size > maxProfiles) records.delete(records.keys().next().value);
      dirty = true;
      flushLater();
    },
  };
}
