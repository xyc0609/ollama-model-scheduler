import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  defaults,
  key as modelKey,
  classify, validate,
  admit, estimateMemory, evictionOrder, runnerLimit, GiB,
  macMemory,
  PolicyError as RequestError,
} from "./policy.mjs";
import { modelQueue } from "./queue.mjs";
import { settingsStore, controlServer, activityLog } from "./control.mjs";
import { pathToFileURL } from "node:url";

const inference = new Set([
  "/api/generate",
  "/api/chat",
  "/api/embed",
  "/api/embeddings",
  "/api/rerank",
  "/v1/chat/completions",
  "/v1/completions",
  "/v1/responses",
  "/v1/embeddings",
  "/v1/messages",
  "/v1/rerank",
]);
const embeddingRoutes = new Set(["/api/embed", "/api/embeddings", "/v1/embeddings"]);
function workload(route) {
  if (embeddingRoutes.has(route)) return "embedding";
  if (route.endsWith("/rerank")) return "reranker";
  return "generation";
}
const management = new Set([
  "/api/show",
  "/api/pull",
  "/api/push",
  "/api/create",
  "/api/copy",
  "/api/delete",
  "/api/signin",
  "/api/signout",
  "/api/web_search",
  "/api/web_fetch",
  "/v1/messages/count_tokens",
]);
const hopHeaders = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

function isUnload(path, body) {
  const immediate =
    body.keep_alive === 0 ||
    (typeof body.keep_alive === "string" &&
      /^(?:0(?:ns|us|µs|ms|s|m|h)?)+$/u.test(body.keep_alive));
  return (
    immediate &&
    ((path === "/api/generate" && !body.prompt) || (path === "/api/chat" && !body.messages?.length))
  );
}

async function readBody(req, account) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 128 * 1024 * 1024) throw new RequestError(413, "Ollama request exceeds 128 MiB");
    account(chunk.length);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "Ollama inference requires a JSON body");
  }
}

function prepareHeaders(headers, { decoded = false, json = false } = {}) {
  const result = new Headers(headers);
  const connectionSpecific = (result.get("connection") ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  for (const name of [...hopHeaders, ...connectionSpecific]) result.delete(name);
  if (decoded) {
    if (result.has("content-encoding")) result.delete("content-length");
    result.delete("content-encoding");
  }
  if (json) {
    result.delete("content-length");
    result.set("content-type", "application/json");
  }
  return result;
}

// Probe only the read-only version endpoint. Never replay an inference request.
function startupGate(upstream, wake) {
  let ready = false;
  let pending;
  async function probe() {
    const until = Date.now() + 20000;
    let wait = 150, nextWake = 0;
    while (Date.now() < until) {
      if (wake && Date.now() >= nextWake) { wake(); nextWake = Date.now() + 3500; }
      try {
        const response = await fetch(upstream + "/api/version", {
          signal: AbortSignal.timeout(1000), redirect: "error",
        });
        if (response.ok && typeof (await response.json()).version === "string") {
          ready = true;
          return;
        }
        await response.body?.cancel();
      } catch { /* launchd starts independent processes in either order */ }
      await delay(wait);
      wait = Math.min(wait * 2, 1000);
    }
    throw new RequestError(503, "Ollama did not become ready within 20 seconds");
  }
  return {
    async wait(signal) {
      if (!ready) {
        pending ??= probe().finally(() => { pending = undefined; });
        await pending;
      }
      signal.throwIfAborted();
    },
    reset() { ready = false; },
  };
}

export function createScheduler({
  upstream,
  autocomplete = defaults().autocomplete,
  unloadTimeout = 45_000,
  log = console.log,
  journal,
  store = { get: () => ({ ...defaults(), autocomplete }) },
  memory = macMemory,
  demandState,
  onIdle,
  idleDebounce = 60_000,
  maintenanceInterval = 5_000,
  clock = Date.now,
  wakeBackend,
}) {
  const startup = startupGate(upstream, wakeBackend);
  const lane = modelQueue(),
    completionLane = modelQueue(),
    history = journal?.previous() ?? [],
    metadata = new Map(),
    peaks = new Map();
  let switchingSmall = null,
    publicBase,
    requestBodies = 0,
    outstandingBytes = 0,
    activeRequests = 0,
    draining = false;
  const leases = new Map();
  const recent = new Map();
  const kinds = new Map();
  const nativeRoutes = new Map();
  const phases = new Map();
  let lastUse = clock(), maintenance = false, retryPinAt = 0;
  let startupProblem = null, initializing = false, changingSettings = false;
  let idleRelease, configurationBarrier;
  const localModelToken = randomUUID();
  const event = (type, fields = {}) => {
    const row = { at: new Date().toISOString(), event: type, ...fields };
    history.push(row);
    if (history.length > 240) history.shift();
    try {
      log(JSON.stringify(row));
    } catch {
      /* Disk full must not interrupt inference. */
    }
  };
  function busy() {
    return Boolean(lane.status().active || completionLane.status().active);
  }

  for (const row of history) {
    if (row.event === "resident-ready" && row.model) {
      const time = Date.parse(row.at);
      recent.set(modelKey(row.model), { since: row.since ?? time, lastUsed: time, digest: row.digest });
    }
    if (row.event === "finished" && row.model) {
      const record = recent.get(modelKey(row.residentModel ?? row.model));
      if (record) record.lastUsed = Date.parse(row.at);
    }
    if (row.event === "unloaded") for (const name of row.models ?? []) recent.delete(modelKey(name));
  }

  async function nativeOnce(path, signal, body, timeout = 5_000) {
    const deadline = AbortSignal.timeout(timeout);
    const response = await fetch(upstream + path, {
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      redirect: "error",
      ...(body
        ? {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new RequestError(503, `Ollama ${path} returned HTTP ${response.status}`);
    }
    return response.json();
  }

  async function native(path, signal, body, timeout = 5000) {
    try { return await nativeOnce(path,signal,body,timeout); }
    catch (error) {
      // An updater can replace the backend after its version probe succeeded.
      // Repeat only read-only inventory, never inference or unload operations.
      const transient = ["ECONNRESET","ECONNREFUSED","UND_ERR_SOCKET","EPIPE"].includes(error.cause?.code);
      if (!transient || signal?.aborted || !["/api/tags","/api/show","/api/ps"].includes(path)) throw error;
      startup.reset();
      nativeRoutes.clear();
      await startup.wait(signal ?? AbortSignal.timeout(20000));
      return nativeOnce(path,signal,body,timeout);
    }
  }
  async function inventory(signal) {
    const { models } = await native("/api/tags", signal);
    if (!Array.isArray(models)) throw new RequestError(503, "Invalid installed model inventory");
    return models;
  }
  async function metadataFor(tag, signal) {
    const id = modelKey(tag.name);
    let cached = metadata.get(id);
    if (!cached || cached.digest !== tag.digest) {
      const show = await native("/api/show", signal, { model: tag.name });
      cached = {
        digest: tag.digest,
        show: {
          capabilities: show.capabilities, model_info: show.model_info,
          weight: /^FROM [^\n]*?(sha256[-:][a-f0-9]{64})\s*$/im.exec(show.modelfile ?? "")?.[1],
          parent: show.details?.parent_model,
          servingContext: Number(show.serving_context_length) ||
            Number(/^num_ctx\s+(\d+)/m.exec(show.parameters ?? "")?.[1]),
        },
      };
      // Keep only scalar metadata; tokenizer arrays can be large.
      cached.show.model_info = Object.fromEntries(
        Object.entries(show.model_info ?? {}).filter(
          ([, v]) => typeof v === "number" || (typeof v === "string" && v.length < 128),
        ),
      );
      metadata.set(id, cached);
    }
    return cached;
  }
  async function describe(tag, signal) {
    const model = classify(tag, (await metadataFor(tag, signal)).show, store.get());
    kinds.set(modelKey(tag.name), model);
    return model;
  }
  let lastResidents = [], sample = 0, appliedSample = 0;
  const nameOf = row => row.name ?? row.model;
  async function snapshot(signal, timeout) {
    const reading = ++sample;
    const { models } = await native("/api/ps", signal, undefined, timeout);
    if (!Array.isArray(models)) throw new RequestError(503, "Invalid residency list");
    if (reading < appliedSample) return lastResidents;
    appliedSample = reading;
    const current = new Set();
    for (const m of models) {
      if (m.digest && m.size) peaks.set(m.digest, Math.max(peaks.get(m.digest) ?? 0, m.size));
      const id = modelKey(nameOf(m));
      current.add(id);
      if (leases.get(id)?.digest !== m.digest || !leases.has(id)) {
        const stored = recent.get(id);
        const now = clock();
        const previous = stored && stored.digest === m.digest &&
          Number.isFinite(stored.since) && stored.since <= now ? stored : null;
        leases.set(id, {
          since: previous?.since ?? now, lastUsed: previous?.lastUsed ?? now,
          name: nameOf(m), digest: m.digest,
        });
      }
    }
    for (const [id, entry] of leases) {
      if (current.has(id) || phases.get(id) === "releasing") continue;
      leases.delete(id);
      recent.delete(id);
      if (kinds.get(id)?.protected) retryPinAt = 0;
      event("unloaded", { models: [entry.name], reason: "backend-release" });
    }
    lastResidents = models;
    return models;
  }
  const residents = async (signal) => (await snapshot(signal)).map(nameOf);
  const isSame = (row, model) => modelKey(nameOf(row)) === modelKey(model.name) ||
    Boolean(model.digest && model.digest === row.digest) ||
    Boolean(model.format === "gguf" && model.weight &&
      model.weight === kinds.get(modelKey(nameOf(row)))?.weight);

  async function runningDetails(running, tags, signal) {
    const catalog = new Map(tags.map(tag => [modelKey(tag.name), tag]));
    const entries = await Promise.all(running.map(async row => {
      const id = modelKey(nameOf(row));
      const tag = catalog.get(id);
      const model = tag ? await describe(tag, signal) : null;
      return {
        row, id, name: nameOf(row), role: model?.role ?? "llm",
        protected: model?.protected ?? false, priority: model?.priority ?? 4,
        lastUsed: leases.get(id)?.lastUsed ?? clock(),
      };
    }));
    const selected = catalog.get(modelKey(store.get().autocomplete));
    if (!selected || !store.get().groups.autocomplete) return entries;
    const pin = await describe(selected, signal);
    if (!pin.protected) return entries;
    return entries.map(entry => {
      if (!isSame(entry.row, pin)) return entry;
      kinds.set(entry.id, pin);
      return { ...entry, role: pin.role, protected: true, priority: pin.priority };
    });
  }

  async function unload(names, signal, requestId, reason = "manual-release") {
    const targets = new Map(names.map(name => [modelKey(name), name]));
    if (!targets.size) return;
    for (const [id, name] of targets) {
      phases.set(id, "releasing");
      event("releasing", { model: name, requestId, reason });
    }
    try {
      for (const model of targets.values()) {
        await native("/api/generate", signal, { model, keep_alive: 0, stream: false });
      }
      const deadline = Date.now() + unloadTimeout;
      let remaining = await residents(signal);
      while (remaining.some(name => targets.has(modelKey(name)))) {
        if (Date.now() >= deadline) throw new RequestError(503, "Ollama did not confirm model unload");
        await delay(150, undefined, { signal });
        remaining = await residents(signal);
      }
      for (const id of targets.keys()) {
        leases.delete(id);
        recent.delete(id);
      }
      event("unloaded", { models: [...targets.values()], remaining, requestId, reason });
    } finally {
      for (const id of targets.keys()) phases.delete(id);
    }
  }

  async function prepareResidency(model, tags, config, context, operation, signal, requestId) {
    const running = await snapshot(signal);
    const entries = await runningDetails(running, tags, signal);
    const current = running.find(row => isSame(row, model));
    const conflicts = model.role === "llm" ?
      entries.filter(entry => entry.role === "llm" && entry.row !== current) : [];
    const options = { context, operation, resident: current, observed: peaks.get(model.digest) };
    const extra = estimateMemory(model, options);
    if (extra > 0) {
      const host = await memory();
      const selected = tags.find(tag => modelKey(tag.name) === modelKey(config.autocomplete));
      const warmPin = entries.find(entry => entry.protected);
      const selectedModel = selected && !warmPin && !model.protected ? await describe(selected, signal) : null;
      const reserved = selectedModel?.protected ? estimateMemory(selectedModel) : 0;
      options.reservedBytes = reserved;
      const after = running.length - conflicts.length;
      const ceiling = runnerLimit(host.total);
      const targetCount = after + Number(!current) + Number(reserved > 0);
      const candidates = evictionOrder(entries.filter(entry =>
        entry.row !== current && !entry.protected && !conflicts.includes(entry)));
      // Plan before evicting. Ollama still makes its own allocations, so read
      // actual memory again after each confirmed release before dispatch.
      let capacity = host.available + conflicts.reduce((n, entry) => n + (entry.row.size ?? 0), 0);
      let count = targetCount;
      let required = 0;
      while (true) {
        try {
          admit(model, { ...host, available: Math.min(host.total ?? Infinity, capacity) }, config, options);
          if (count <= ceiling) break;
          if (required >= candidates.length) throw new RequestError(507, "No idle runner slot available");
        } catch (error) {
          if (error.status !== 507 || required >= candidates.length) throw error;
        }
        capacity += candidates[required++].row.size ?? 0;
        count--;
      }
      await unload(conflicts.map(entry => entry.name), signal, requestId, "main-switch");
      let released = 0;
      while (true) {
        const hostNow = conflicts.length || released ? await memory(true) : host;
        try {
          admit(model, hostNow, config, options);
          if (targetCount - released <= ceiling) {
            event("admitted", { model: model.name, requestId, available: hostNow.available, pressure: hostNow.pressure });
            break;
          }
          if (released >= candidates.length) throw new RequestError(507, "No idle runner slot available");
        } catch (error) {
          if (error.status !== 507 || released >= candidates.length) throw error;
          if (hostNow.pressure !== "normal") throw error;
        }
        await unload([candidates[released++].name], signal, requestId, "memory-budget");
      }
    } else {
      await unload(conflicts.map(entry => entry.name), signal, requestId, "main-switch");
    }
    return { current, protectedRunner: entries.find(entry => entry.protected)?.row };
  }

  async function reconcileMains(signal) {
    const entries = await runningDetails(await snapshot(signal), await inventory(signal), signal);
    const mains = entries.filter(entry => entry.role === "llm").sort((a, b) => b.lastUsed - a.lastUsed);
    await unload(mains.slice(1).map(entry => entry.name), signal, undefined, "main-limit");
  }

  async function checkRankingRoute(route, signal) {
    if (!nativeRoutes.has(route)) {
      // An empty request checks route availability without loading a runner.
      const response = await fetch(upstream + route, {
        method: "POST", signal, redirect: "error",
        headers: { "content-type": "application/json" }, body: "{}",
      });
      const supported = ![404, 405, 501].includes(response.status);
      await response.body?.cancel();
      nativeRoutes.set(route, supported);
    }
    if (!nativeRoutes.get(route))
      throw new RequestError(501, "The installed Ollama version does not provide this reranking route");
  }

  async function relay(req, res, target, signal, body, ready) {
    const response = await fetch(upstream + target, {
      method: req.method,
      headers: prepareHeaders(req.headers, { json: body !== undefined }),
      signal,
      redirect: "manual",
      ...(body !== undefined
        ? { body: JSON.stringify(body) }
        : !["GET", "HEAD"].includes(req.method)
          ? { body: req, duplex: "half" }
          : {}),
    });
    try {
      if (response.ok && ready) await ready();
      res.writeHead(
        response.status,
        Object.fromEntries(prepareHeaders(response.headers, { decoded: true })),
      );
      if (response.body) await pipeline(Readable.fromWeb(response.body), res, { signal });
      else res.end();
    } finally {
      if (response.body && !response.body.locked) await response.body.cancel();
    }
  }

  const server = createServer(async (req, res) => {
    res.setHeader("X-Ollama-Residency", "1");
    const cancel = new AbortController();
    const signal = cancel.signal;
    const requestId = randomUUID();
    let requestModel, confirmedModel;
    activeRequests++;
    let charged = 0,
      counted = false;
    res.once("close", () => {
      if (!res.writableFinished) cancel.abort();
    });
    try {
      const localOperation = req.headers["x-residency-local"] === localModelToken;
      if (configurationBarrier && !localOperation)
        await configurationBarrier;
      delete req.headers["x-residency-local"];
      if (idleRelease) await idleRelease;
      if (draining) throw new RequestError(503, "Scheduler is preparing to stop");
      if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/iu.test(req.headers.host ?? "")) {
        throw new RequestError(403, "Ollama is available only through a local Host");
      }
      if (!req.url.startsWith("/") || req.url.startsWith("//"))
        throw new RequestError(400, "Invalid request target");
      const url = new URL(req.url, upstream);
      const route = url.pathname.replace(/\/$/u, "") || "/";
      const target = route + url.search;
      if (activeRequests > 64) throw new RequestError(429, "Too many pending requests");
      await startup.wait(signal);
      if (req.method === "POST" && route.endsWith("/rerank")) await checkRankingRoute(route, signal);
      if (draining) throw new RequestError(503, "Scheduler is preparing to stop");
      if (
        ["GET", "HEAD", "OPTIONS"].includes(req.method) ||
        management.has(route) ||
        /^\/api\/blobs\/sha256:[a-f0-9]{64}$/u.test(route)
      ) {
        await relay(req, res, target, signal);
        return;
      }
      if (req.method !== "POST" || !inference.has(route))
        throw new RequestError(501, "Unsupported Ollama inference endpoint");
      if (
        req.headers.origin &&
        !/^application\/json(?:\s*;|$)/iu.test(req.headers["content-type"] ?? "")
      ) {
        throw new RequestError(415, "Browser inference requests must use application/json");
      }
      if (requestBodies >= 40) throw new RequestError(429, "Too many pending requests");
      requestBodies++;
      counted = true;
      const body = await readBody(req, (n) => {
        if (outstandingBytes + n > 128 * 1024 ** 2)
          throw new RequestError(413, "Pending request memory limit reached");
        outstandingBytes += n;
        charged += n;
      });
      if (typeof body?.model !== "string" || !body.model.trim())
        throw new RequestError(400, "Ollama model is required");
      requestModel = modelKey(body.model);
      let requested = requestModel;
      const stop = isUnload(route, body), cfg = store.get();
      if (cfg.autocomplete && requested !== modelKey(cfg.autocomplete)) {
        const preflight = await inventory(signal);
        const alias = preflight.find(t => modelKey(t.name) === requested);
        const dedicated = preflight.find(t => modelKey(t.name) === modelKey(cfg.autocomplete));
        // Equal manifest digests include model configuration. Shared weight blobs alone do not.
        if (alias?.digest && alias.digest === dedicated?.digest && (await describe(dedicated, signal)).protected) {
          if (stop) throw new RequestError(409, "The autocomplete model is reserved");
          if (!cfg.groups[(await describe(alias, signal)).group]) throw new RequestError(409, "Model group is disabled");
          requested = modelKey(dedicated.name);
          body.model = dedicated.name;
        }
      }
      const priority = cfg.models[requestModel]?.priority ?? 4,
        timeout = cfg.queueTimeoutSeconds * 1000;
      const start = performance.now();
      const submit = (queue, fn) => {
        if (queue.status().active) event("waiting", { model: requested, requestId });
        return queue.submit(requested, priority, timeout, signal, fn);
      };
      const ctx = Number(body.options?.num_ctx ?? 0);
      if (!Number.isSafeInteger(ctx) || ctx < 0)
        throw new RequestError(400, "Invalid context length");
      const relayBody = () => relay(req, res, target, signal, body);
      const run = async () => {
        const tags = await inventory(signal),
          tag = tags.find((t) => modelKey(t.name) === requested);
        if (!tag) throw new RequestError(404, "Requested Ollama model is not installed");
        const model = await describe(tag, signal);
        if (model.protected && stop)
          throw new RequestError(409, "The autocomplete model is reserved");
        if (!stop && !(cfg.groups[model.group] ?? 1))
          throw new RequestError(409, "Model group is disabled");
        if (stop) {
          const actual = (await snapshot(signal)).find(row => isSame(row, model));
          if (actual) {
            const current = kinds.get(modelKey(nameOf(actual)));
            if (current?.protected) throw new RequestError(409, "The autocomplete model is reserved");
            await unload([nameOf(actual)], signal, requestId);
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ model: tag.name, done: true, done_reason: "unload" }));
          return;
        }
        const switchAt = performance.now();
        const { current, protectedRunner } = await prepareResidency(model, tags, cfg, ctx, workload(route), signal, requestId);
        signal.throwIfAborted();
        // Ollama's OpenAI embedding adapter drops keep_alive. The managed
        // backend defaults to an open lease, and the gateway times all roles.
        body.keep_alive = -1;
        if (!current) {
          phases.set(requested, "loading");
          event("loading", { model: tag.name, requestId });
        }
        event("dispatch", { model: tag.name, group: model.role, operation: workload(route), requestId,
          waitMs: Math.round(performance.now() - start) });
        switchingSmall = protectedRunner && !model.protected ?
          { name: modelKey(nameOf(protectedRunner)), context: protectedRunner.context_length ?? 0 } : null;
        let actualID = current && modelKey(nameOf(current));
        try {
          await relay(req, res, target, signal, body, async () => {
            const running = current ? [current] : await snapshot(signal);
            const actual = running.find(row => isSame(row, model));
            if (!actual) throw new RequestError(503, "Ollama did not confirm model load");
            actualID = modelKey(nameOf(actual));
            confirmedModel = nameOf(actual);
            if (!current) {
              const lease = leases.get(actualID);
              event("resident-ready", {
                model: nameOf(actual), digest: actual.digest, group: model.role, requestId,
                elapsedMs: Math.round(performance.now() - switchAt),
                since: lease?.since,
              });
            }
            if (protectedRunner && !current && !running.some(row =>
              modelKey(nameOf(row)) === modelKey(nameOf(protectedRunner)))) retryPinAt = 0;
            phases.delete(requested);
          });
        } finally {
          phases.delete(requested);
          switchingSmall = null;
          const lease = actualID && leases.get(actualID);
          if (lease) lease.lastUsed = clock();
        }
      };
      if (requested === modelKey(cfg.autocomplete) && !stop) {
        await submit(completionLane, async () => {
          // An already verified runner can complete while Ollama blocks inventory during a load.
          const duringSwitch = () => switchingSmall?.name === requested && cfg.groups.autocomplete;
          const serveWarm = async () => {
            body.keep_alive = -1;
            await relayBody();
            const lease = leases.get(requested);
            if (lease) lease.lastUsed = clock();
            confirmedModel = lease?.name;
          };
          if (duringSwitch()) {
            if (ctx <= switchingSmall.context) await serveWarm();
            else await submit(lane, run);
            return;
          }
          let canServe = false;
          try {
            const tags = await inventory(signal);
            const tag = tags.find((t) => modelKey(t.name) === requested);
            if (tag && cfg.groups.autocomplete && (await describe(tag, signal)).protected) {
              const active = (await snapshot(signal)).find((m) => modelKey(m.name) === requested);
              canServe = Boolean(active && ctx <= (active.context_length ?? 0));
            }
          } catch (error) {
            if (!duringSwitch() || signal.aborted) throw error;
            canServe = ctx <= switchingSmall.context;
          }
          if (canServe) {
            await serveWarm();
            return;
          }
          await submit(lane, run);
        });
      } else await submit(lane, run);
      event(res.statusCode >= 400 ? "error" : "finished", {
        model: requestModel, residentModel: confirmedModel, requestId,
        elapsedMs: Math.round(performance.now() - start),
        status: res.statusCode,
      });
    } catch (error) {
      if (["ECONNREFUSED","ECONNRESET","UND_ERR_SOCKET"].includes(error.cause?.code))
        startup.reset();
      event("error", {
        status: error.status ?? 503, model: requestModel, requestId,
        reason: error.status
          ? error.message
          : signal.aborted
            ? "Request cancelled or timed out"
            : "Backend unavailable",
      });
      if (cancel.signal.aborted || res.destroyed) return;
      if (res.headersSent) res.destroy(error);
      else {
        res.writeHead(error.status ?? 503, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: error.status ? error.message : "Local Ollama backend unavailable",
          }),
        );
      }
    } finally {
      activeRequests--;
      lastUse = clock();
      if (counted) requestBodies--;
      outstandingBytes -= charged;
      if (!activeRequests) scheduleExpiry();
    }
  });
  server.on("listening", () => {
    publicBase = "http://127.0.0.1:" + server.address().port;
  });
  server.control = {
    "POST /drain": async () => {
      if (activeRequests || busy() || maintenance || changingSettings || initializing)
        throw new RequestError(409, "Active requests; wait for them to finish");
      draining = true;
      return { draining };
    },
    "POST /resume": async () => {
      draining = false;
      return { draining };
    },
    "GET /status": async () => {
      let residencyFresh = true;
      try {
        await snapshot(undefined, 750);
      } catch {
        residencyFresh = false;
      }
      return {
        memory: await memory(),
        residents: lastResidents.map(row => {
          const id = modelKey(nameOf(row));
          const lease = leases.get(id);
          const info = kinds.get(id);
          return { ...row, role: info?.role ?? "llm", priority: info?.priority ?? 4,
            preferred: info?.protected ?? false, residentSince: lease?.since,
            idleSince: lease?.lastUsed,
          };
        }),
        residencyFresh,
        activeRequests, phases: Object.fromEntries(phases), startupProblem,
        queue: lane.status(),
        autocompleteQueue: completionLane.status(),
        activity: history.slice(-120),
        settings: store.get(),
      };
    },
    "GET /models": async () => {
      const list = [];
      for (const tag of await inventory()) list.push(await describe(tag));
      return list.map(model => ({ ...model,
        displayName: !store.get().models[modelKey(model.name)]?.displayName &&
          list.some(other => other.name !== model.name && other.displayName === model.displayName)
          ? model.name : model.displayName,
        aliases: list.filter(other =>
        other.name !== model.name && ((model.weight && model.weight === other.weight) ||
        (model.digest && model.digest === other.digest) || model.parent === other.name ||
        other.parent === model.name)).map(other => other.name) }));
    },
    "POST /settings": async (body) => {
      if (activeRequests || busy() || draining || maintenance || initializing || changingSettings)
        throw new RequestError(409, "Wait for active requests");
      changingSettings = true;
      let resolveBarrier;
      configurationBarrier = new Promise(resolve => { resolveBarrier = resolve; });
      const before = store.get();
      try {
        validate(body);
        if (body.autocomplete && body.groups.autocomplete) {
          const selected = (await inventory()).find(t => modelKey(t.name) === modelKey(body.autocomplete));
          if (!selected || !classify(selected, (await metadataFor(selected)).show, body).protected)
            throw new RequestError(409, "Choose an installed completion model");
        }
        store.save(body);
        if (before.autocomplete !== body.autocomplete || before.groups.autocomplete !== body.groups.autocomplete) {
          if (before.autocomplete && leases.has(modelKey(before.autocomplete))) {
            await releaseSelected(before.autocomplete);
          }
          await warmCompletion();
        }
        await reconcileMains();
        if (before.workMode !== body.workMode) scheduleExpiry();
      } catch (error) {
        if (store.get() !== before) {
          store.save(before);
          startupProblem = "configuration";
        }
        throw error;
      } finally {
        changingSettings = false;
        configurationBarrier = undefined;
        resolveBarrier();
      }
      return store.get();
    },
    "POST /model": async ({ model, action }) => {
      if (typeof model !== "string" || !["load", "unload"].includes(action))
        throw new RequestError(400, "Invalid model action");
      const body = { model, stream: false };
      if (action === "unload") body.keep_alive = 0;
      let route = "/api/generate";
      if (action === "load" && await supportingEndpoint(model)) {
        route = "/api/embed";
        body.input = [];
      }
      const r = await fetch(publicBase + route, {
        method: "POST",
        headers: { "content-type": "application/json", "x-residency-local": localModelToken },
        body: JSON.stringify(body),
      });
      const out = await r.json();
      if (!r.ok) throw new RequestError(r.status, out.error);
      if (action === "load" && !(await snapshot()).some(row => isSame(row, kinds.get(modelKey(model)) ?? { name: model })))
        throw new RequestError(409, "Model did not remain resident");
      return { done: out.done };
    },
    "POST /clear": async () => {
      journal?.clear();
      history.length = 0;
      return { cleared: true };
    },
    "GET /defaults": async () => defaults(),
  };
  async function supportingEndpoint(name) {
    const tag = (await inventory()).find(t => modelKey(t.name) === modelKey(name));
    if (!tag) return false;
    const caps = (await describe(tag)).capabilities;
    return !caps.includes("completion") && caps.some(cap => ["embedding", "rerank", "reranker", "ranking"].includes(cap));
  }
  async function releaseSelected(name) {
    return lane.submit(modelKey(name), 0, 30000, new AbortController().signal, async () => {
      if ((await residents()).some(n => modelKey(n) === modelKey(name))) await unload([name], undefined, undefined, "completion-changed");
    });
  }
  async function warmCompletion() {
    const cfg = store.get();
    if (cfg.autocomplete && cfg.groups.autocomplete) {
      const tag = (await inventory()).find(t => modelKey(t.name) === modelKey(cfg.autocomplete));
      if (!tag || !(await describe(tag)).protected)
        throw new RequestError(409, "Choose an installed completion model");
      // A native empty generate applies an infinite lifetime, including to a pre-existing runner.
      await server.control["POST /model"]({ model: tag.name, action: "load" });
    }
    startupProblem = null;
  }
  server.initialize = async () => {
    if (initializing) return;
    initializing = true;
    try {
      await startup.wait(new AbortController().signal);
      await reconcileMains();
      if (store.get().autocomplete && (await memory()).pressure === "normal") await warmCompletion();
      startupProblem = null;
    } catch {
      startupProblem = "initialization";
      event("error", { reason: "Could not initialize configured models" });
    } finally {
      initializing = false;
      scheduleExpiry();
    }
  };
  async function releaseOwned() {
    const names = (await residents()).filter(name => leases.has(modelKey(name)));
    await unload(names, undefined, undefined, "service-stop");
  }
  server.control["POST /release-idle"] = async () => {
    if (!draining || activeRequests || busy() || maintenance) throw new RequestError(409, "Wait for active requests");
    await releaseOwned();
    return { released: true };
  };

  let expiryTimer;
  function scheduleExpiry() {
    clearTimeout(expiryTimer);
    const seconds = store.get().idleSeconds;
    if (seconds <= 0) return;
    const dates = [...leases].filter(([id]) => !kinds.get(id)?.protected)
      .map(([, lease]) => lease.lastUsed + seconds * 1000);
    if (!dates.length) return;
    expiryTimer = setTimeout(maintainSafely, Math.max(25, Math.min(...dates) - clock()));
    expiryTimer.unref();
  }

  server.maintain = async () => {
    if (activeRequests || busy() || draining || maintenance || initializing || changingSettings) return;
    maintenance = true;
    // Hold new inference while selecting and confirming idle victims.
    let resume;
    idleRelease = new Promise(resolve => { resume = resolve; });
    try {
      const state = demandState?.();
      if (state && !state.running && clock() - Math.max(lastUse, state.changed) >= idleDebounce) {
        await releaseOwned();
        const latest = demandState();
        if (latest && !latest.running && !activeRequests && clock() - latest.changed >= idleDebounce)
          onIdle?.();
        return;
      }
      const cfg = store.get();
      if (!leases.size && !cfg.autocomplete && !startupProblem) return;
      const host = await memory();
      const running = await snapshot();
      const entries = await runningDetails(running, await inventory());
      const seconds = cfg.idleSeconds;
      const expired = entries.filter(entry => !entry.protected && seconds > 0 &&
        clock() - entry.lastUsed >= seconds * 1000);
      await unload(expired.map(entry => entry.name), undefined, undefined, "idle-timeout");

      if (host.pressure !== "normal" || host.available < cfg.reserveGiB * GiB) {
        let current = host;
        const idle = evictionOrder(entries.filter(entry => !expired.includes(entry)));
        for (const entry of idle) {
          if (current.pressure === "normal" && current.available >= cfg.reserveGiB * GiB) break;
          // A warning or a small reserve deficit may release auxiliary/main
          // models. Only a confirmed critical reading sacrifices dedicated completion.
          if (entry.protected && current.pressure !== "critical") break;
          await unload([entry.name], undefined, undefined, "memory-pressure");
          current = await memory(true);
          if (current.pressure === "warning") break;
        }
        return;
      }
      const selected = modelKey(cfg.autocomplete);
      if (cfg.autocomplete && cfg.groups.autocomplete && !entries.some(entry => entry.id === selected) &&
          clock() >= retryPinAt) {
        retryPinAt = clock() + 30_000;
        // Run through admission after reopening the gateway to its internal call.
        queueMicrotask(() => warmCompletion().catch(() => {
          event("error", { model: cfg.autocomplete, reason: "Completion will retry when memory is available" });
        }));
      }
      startupProblem = null;
    } finally {
      maintenance = false;
      idleRelease = undefined;
      resume();
      // In-flight work reschedules when it finishes.
      if (!activeRequests) scheduleExpiry();
    }
  };

  function maintainSafely() {
    server.maintain().catch(() => event("error", { reason: "Idle memory check failed" }));
  }
  const timer = setInterval(maintainSafely, maintenanceInterval);
  timer.unref();
  server.on("close", () => {
    clearInterval(timer);
    clearTimeout(expiryTimer);
  });
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const port = Number(process.env.RESIDENCY_PORT ?? 11434);
  const backend = Number(process.env.RESIDENCY_BACKEND_PORT ?? 11435);
  if (!Number.isInteger(port) || !Number.isInteger(backend) || port === backend)
    throw new Error("Invalid port configuration");
  const dir =
    process.env.RESIDENCY_HOME ??
    join(homedir(), "Library/Application Support/Ollama Residency Scheduler");
  const backendJob = process.env.RESIDENCY_OWN_BACKEND;
  const store = settingsStore(dir, process.env.RESIDENCY_AUTOCOMPLETE ?? defaults().autocomplete);
  const journal = activityLog(dir);
  const server = createScheduler({
    journal,
    wakeBackend: backendJob ? () => execFile("/bin/launchctl", ["kickstart", backendJob], () => {}) : undefined,
    demandState: process.env.RESIDENCY_STARTUP === "demand" ? () => {
      try {
        const state = JSON.parse(readFileSync(join(dir, "workspace.json"), "utf8"));
        process.kill(state.pid, 0);
        return state;
      } catch { return undefined; } // Keep serving if the observer is unavailable.
    } : undefined,
    onIdle: () => {
      server.close(() => process.exit(0));
      server.closeIdleConnections();
    },
    log: (line) => journal.write(line),
    upstream: `http://127.0.0.1:${backend}`,
    store,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    const inherited=process.env.RESIDENCY_LISTEN_FD;
    if (inherited === undefined) server.listen(port,"127.0.0.1",resolve);
    else server.listen({fd:Number(inherited)},resolve);
  });
  try {
    await controlServer(join(dir, "control.sock"), server.control);
    void server.initialize();
  } catch (e) {
    server.close();
    throw e;
  }
}
