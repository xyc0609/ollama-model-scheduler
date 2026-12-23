import { taskKinds, PolicyError } from "./policy.mjs";
import { Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { readFileSync, statSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";

const maxFrame = 256 * 1024;
const taskLimit = 4096;
const memoryLimit = 2048;
const week = 7 * 24 * 60 * 60_000;
const numeric = n => typeof n === "number" && Number.isFinite(n) && n >= 0;

// The transform forwards original bytes. Only numeric measurements leave it.
export function responseMetrics(start) {
  const observation = {};
  return { observation, stream(contentType = "") {
    const sse = contentType.includes("text/event-stream");
    const streamed = sse || contentType.includes("ndjson");
    const decoder = new StringDecoder("utf8");
    let buffer = "", oversized = false;
    function inspect(message) {
      if (!message || typeof message !== "object") return;
      const records = [message, message.message, message.response].filter(row => row && typeof row === "object");
      const reported = records.find(row => row.error || row.type === "error");
      if (reported) observation.failed = true;
      for (const record of records) {
        const usage = record.usage;
        const tokens = record.eval_count ?? usage?.completion_tokens ?? usage?.output_tokens;
        if (numeric(tokens)) observation.tokens = tokens;
        if (numeric(record.eval_duration) && numeric(tokens) && record.eval_duration > 0)
          observation.tokensPerSecond = tokens * 1e9 / record.eval_duration;
        if (numeric(record.load_duration)) observation.loadMs = record.load_duration / 1e6;
        if (numeric(record.total_duration) && numeric(record.load_duration))
          observation.inferenceMs = Math.max(0, record.total_duration - record.load_duration) / 1e6;
      }
      const first = message.response || message.thinking || message.message?.content || message.message?.thinking ||
        message.choices?.some?.(choice => choice.delta?.content || choice.delta?.reasoning || choice.text) ||
        (message.type === "content_block_delta" || message.type === "response.output_text.delta"
          ? message.delta?.text || message.delta?.thinking || message.delta : undefined);
      if (streamed && observation.firstTokenMs === undefined &&
          ((typeof first === "string" && first.length) || first === true))
        observation.firstTokenMs = performance.now() - start;
    }
    function parse(frame) {
      if (sse) {
        if (!frame.startsWith("data:")) return;
        frame = frame.slice(5).trim();
      }
      if (!frame.length || frame.length > maxFrame) return;
      try { inspect(JSON.parse(frame)); } catch { /* A provider may send a non-JSON event. */ }
    }
    function feed(text) {
      if (!streamed) {
        if (buffer.length + text.length <= maxFrame && !oversized) buffer += text;
        else { buffer = ""; oversized = true; }
        return;
      }
      for (let start = 0; start < text.length;) {
        const end = text.indexOf("\n", start);
        const part = text.slice(start, end < 0 ? undefined : end);
        if (!oversized && buffer.length + part.length <= maxFrame) buffer += part;
        else { buffer = ""; oversized = true; }
        if (end < 0) break;
        if (!oversized) parse(buffer.trimEnd());
        oversized = false;
        buffer = "";
        start = end + 1;
      }
    }
    return new Transform({
      transform(chunk, _encoding, callback) {
        feed(decoder.write(chunk));
        callback(null, chunk);
      },
      flush(callback) {
        feed(decoder.end());
        if (!oversized) parse(buffer.trim());
        buffer = "";
        callback();
      },
    });
  } };
}

export function performanceStore(path, clock = Date.now) {
  let tasks = [], memory = [];
  if (path) {
    try {
      if (statSync(path).size <= 3 * 1024 ** 2) {
        const snapshot = JSON.parse(readFileSync(path, "utf8"));
        if (snapshot.schema === 1) {
          tasks = snapshot.tasks.filter(row => numeric(row.at) && clock() - row.at <= week).slice(-taskLimit);
          memory = snapshot.memory.filter(row => numeric(row.at) && clock() - row.at <= week).slice(-memoryLimit);
        }
      }
    } catch { /* An unavailable history file does not affect inference. */ }
  }
  let timer, writing = false, changed = false;
  function save() {
    changed = true;
    if (!path || timer || writing) return;
    timer = setTimeout(async () => {
      timer = undefined;
      writing = true;
      changed = false;
      const tmp = path + "." + process.pid + ".tmp";
      try {
        await writeFile(tmp, JSON.stringify({ schema: 1, tasks, memory }), { flag: "wx", mode: 0o600 });
        await rename(tmp, path);
      } catch {
        await unlink(tmp).catch(() => {});
      } finally {
        writing = false;
        if (changed) save();
      }
    }, 5000);
    timer.unref();
  }
  function stats(rows, field) {
    const values = rows.map(row => row[field]).filter(numeric).sort((a, b) => a - b);
    if (!values.length) return;
    const percentile = p => values[Math.ceil(values.length * p) - 1];
    return { count: values.length, mean: values.reduce((a, b) => a + b, 0) / values.length,
      p50: percentile(0.5), p95: percentile(0.95) };
  }
  return {
    record(model, result, values = {}) {
      const row = { at: clock(), model, result };
      if (taskKinds.includes(values.kind)) row.kind = values.kind;
      for (const field of ["tokensPerSecond", "firstTokenMs", "loadMs", "waitMs", "inferenceMs", "estimateErrorBytes"]) {
        if (numeric(values[field])) row[field] = Math.round(values[field] * 100) / 100;
      }
      tasks.push(row);
      while (tasks.length > taskLimit || clock() - tasks[0].at > week) tasks.shift();
      save();
    },
    dueMemory: () => !memory.length || clock() - memory.at(-1).at >= 300_000,
    sample(host) {
      if (!numeric(host.used) || !(host.total > 0)) return;
      const prior = memory.at(-1);
      const elapsed = prior ? clock() - prior.at : Infinity;
      if (elapsed < 300_000 && (elapsed < 30_000 || prior.pressure === host.pressure)) return;
      const row = { at: clock(), used: host.used, total: host.total, pressure: host.pressure };
      if (numeric(host.cpu)) row.cpu = host.cpu;
      if (numeric(host.graphics?.load)) row.gpu = host.graphics.load;
      if (numeric(host.graphics?.used)) row.vram = host.graphics.used;
      if (numeric(host.graphics?.total)) row.vramTotal = host.graphics.total;
      memory.push(row);
      while (memory.length > memoryLimit || clock() - memory[0].at > week) memory.shift();
      save();
    },
    query(model, range, kind = "") {
      if (kind !== "" && !taskKinds.includes(kind)) throw new PolicyError(400, "Unknown task type");
      const cutoff = clock() - range;
      const recent = tasks.filter(row => row.at >= cutoff);
      const selected = recent.filter(row => (!model || row.model === model) && (!kind || row.kind === kind));
      const successful = selected.filter(row => row.result === "success");
      const failed = selected.filter(row => row.result === "failed").length;
      return {
        models: [...new Set(recent.map(row => row.model).filter(Boolean))].sort(),
        successful: successful.length, failed,
        cancelled: selected.length - successful.length - failed,
        metrics: Object.fromEntries(["tokensPerSecond", "firstTokenMs", "loadMs", "waitMs", "inferenceMs", "estimateErrorBytes"]
          .map(field => [field, stats(successful, field)])),
        memory: memory.filter(row => row.at >= cutoff),
      };
    },
    clear() { tasks = []; memory = []; save(); },
  };
}
