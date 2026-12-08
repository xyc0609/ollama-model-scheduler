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
  admit,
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
const embedding = new Set([
  "/api/embed",
  "/api/embeddings",
  "/v1/embeddings",
  "/api/rerank",
  "/v1/rerank",
]);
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
function startupGate(upstream) {
  let ready = false;
  let pending;
  async function probe() {
    const until = Date.now() + 20000;
    let wait = 150;
    while (Date.now() < until) {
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
  maintenanceInterval = 30_000,
}) {
  const startup = startupGate(upstream);
  const lane = modelQueue(),
    completionLane = modelQueue(),
    history = journal?.previous() ?? [],
    metadata = new Map(),
    peaks = new Map();
  let switchingSmall = null,
    publicBase,
    lastShared = null,
    requestBodies = 0,
    outstandingBytes = 0,
    activeRequests = 0,
    draining = false;
  const owned = new Set();
  const phases = new Map();
  let lastUse = Date.now(), lastSharedUse = 0, lastPinCheck = 0, maintenance = false;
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
    return classify(tag, (await metadataFor(tag, signal)).show, store.get());
  }
  let lastResidents = [];
  async function snapshot(signal, timeout) {
    const { models } = await native("/api/ps", signal, undefined, timeout);
    if (!Array.isArray(models)) throw new RequestError(503, "Invalid residency list");
    for (const m of models)
      if (m.digest && m.size) peaks.set(m.digest, Math.max(peaks.get(m.digest) ?? 0, m.size));
    lastResidents = models;
    return models;
  }
  const residents = async (signal) => (await snapshot(signal)).map((m) => m.name ?? m.model);

  async function unload(names, signal, requestId) {
    const targets = new Map(names.map((name) => [modelKey(name), name]));
    if (!targets.size) return;
    for (const model of targets.values()) {
      phases.set(modelKey(model), "releasing");
      event("releasing", { model, requestId });
    }
    try {
    for (const model of targets.values()) {
      await native("/api/generate", signal, { model, keep_alive: 0, stream: false });
    }
    const timeout = Date.now() + unloadTimeout;
    let remaining = await residents(signal);
    while (remaining.some((name) => targets.has(modelKey(name)))) {
      if (Date.now() >= timeout) throw new RequestError(503, "Ollama did not confirm model unload");
      await delay(150, undefined, { signal });
      remaining = await residents(signal);
    }
    for (const id of targets.keys()) owned.delete(id);
    event("unloaded", { models: [...targets.values()], remaining, requestId });
    } finally {
      for (const id of targets.keys()) phases.delete(id);
    }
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
    let requestModel;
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
        if (!stop && !cfg.groups[model.group])
          throw new RequestError(409, "Model group is disabled");
        if (stop) {
          if ((await residents(signal)).some((n) => modelKey(n) === requested))
            await unload([tag.name], signal, requestId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ model: tag.name, done: true, done_reason: "unload" }));
          return;
        }
        const running = await snapshot(signal);
        const current = running.find((m) => modelKey(m.name) === requested);
        const selected = tags.find((t) => modelKey(t.name) === modelKey(cfg.autocomplete));
        const small = selected ? await describe(selected, signal) : null;
        const protectedID = small?.protected ? modelKey(small.name) : null;
        const warmSmall = running.find((m) => modelKey(m.name) === protectedID);
        const exclusive = running.filter(
          (m) => modelKey(m.name) !== protectedID && modelKey(m.name) !== requested,
        );
        if (
          cfg.maxResident === 1 &&
          ((model.protected && exclusive.length) || (!model.protected && warmSmall))
        )
          throw new RequestError(409, "Resident limit conflicts with protected autocomplete");
        if (model.group === "autocomplete" && !model.protected && warmSmall)
          throw new RequestError(409, "The autocomplete group is occupied");
        if (model.protected && !current) {
          if (running.length >= cfg.maxResident)
            throw new RequestError(409, "No free slot for autocomplete");
          for (const resident of exclusive) {
            const other = tags.find((t) => modelKey(t.name) === modelKey(resident.name));
            if (!other || (await describe(other, signal)).group === "autocomplete")
              throw new RequestError(409, "The autocomplete group is occupied");
          }
        }
        const old = model.protected ? [] : exclusive;

        const options = {
          context: ctx,
          resident: current,
          observed: peaks.get(tag.digest),
          reservedBytes:
            !model.protected &&
            !warmSmall &&
            small?.protected &&
            cfg.maxResident === 2 &&
            cfg.groups.autocomplete
              ? small.bytes * 1.2
              : 0,
        };
        if (!current || ctx > (current.context_length ?? 0)) {
          const host = await memory();
          admit(
            model,
            { ...host, available: host.available + old.reduce((n, m) => n + (m.size ?? 0), 0) },
            cfg,
            options,
          );
        }
        const switchAt = performance.now();
        await unload(
          old.map((m) => m.name),
          signal, requestId,
        );
        if (!current || ctx > (current.context_length ?? 0)) {
          const host = await memory(true);
          admit(model, host, cfg, options);
          event("admitted", {
            model: tag.name, requestId,
            available: host.available,
            pressure: host.pressure,
          });
        }
        signal.throwIfAborted();
        const preload = route === "/api/generate" && !body.prompt && !body.images?.length;
        const manualEmbed = localOperation && route === "/api/embed" && Array.isArray(body.input) && !body.input.length;
        const temporary = !manualEmbed && (embedding.has(route) || (model.group === "embedding" && !preload));
        body.keep_alive = model.protected ? -1 : temporary ? 0 : cfg.idleSeconds;
        if (!current) {
          phases.set(requested, "loading");
          event("loading", { model: tag.name, requestId });
        }
        event("dispatch", {
          model: tag.name,
          group: model.group, requestId,
          waitMs: Math.round(performance.now() - start),
        });
        let restore = false;
        switchingSmall =
          warmSmall && !model.protected
            ? { name: protectedID, context: warmSmall.context_length ?? 0 }
            : null;
        try {
          await relay(req, res, target, signal, body, async () => {
            if (
              warmSmall &&
              !model.protected &&
              !(await residents(signal)).some((n) => modelKey(n) === protectedID)
            ) {
              restore = true;
              throw new RequestError(503, "Backend evicted protected autocomplete");
            }
            phases.delete(requested);
            owned.add(requested);
            if (!temporary && !current && !(await snapshot(signal)).some(m => modelKey(m.name) === requested || (tag.digest && tag.digest === m.digest)))
              throw new RequestError(503, "Ollama did not confirm model load");
            if (!model.protected && !temporary && (!current || old.length || lastShared !== requested))
              event("switch-ready", {
                model: tag.name,
                elapsedMs: Math.round(performance.now() - switchAt), requestId,
              });
            if (!model.protected) lastShared = requested;
          });
        } finally {
          phases.delete(requested);
          lastSharedUse = Date.now();
          switchingSmall = null;
          if ((temporary && !model.pinned) || restore) {
            const loaded = await residents();
            await unload(loaded.filter((n) => modelKey(n) === requested));
            if (restore)
              await native(
                "/api/generate",
                undefined,
                { model: small.name, keep_alive: -1, stream: false },
                90000,
              );
          }
        }
      };
      if (requested === modelKey(cfg.autocomplete) && !stop) {
        await submit(completionLane, async () => {
          // An already verified runner can complete while Ollama blocks inventory during a load.
          const duringSwitch = () => switchingSmall?.name === requested && cfg.groups.autocomplete;
          const serveWarm = async () => {
            body.keep_alive = -1;
            await relayBody();
            owned.add(requested);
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
        model: requestModel, requestId,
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
      lastUse = Date.now();
      if (counted) requestBodies--;
      outstandingBytes -= charged;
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
        residents: lastResidents,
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
          if (before.autocomplete && owned.has(modelKey(before.autocomplete))) {
            await releaseSelected(before.autocomplete);
          }
          await warmCompletion();
        }
        if (before.workMode !== body.workMode) await applyCurrentMode();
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
      if (action === "load" && await embeddingOnly(model)) {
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
      if (action === "load" && !(await residents()).some(n => modelKey(n) === modelKey(model)))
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
  async function embeddingOnly(name) {
    const tag = (await inventory()).find(t => modelKey(t.name) === modelKey(name));
    if (!tag) return false;
    const caps = (await describe(tag)).capabilities;
    return caps.includes("embedding") && !caps.includes("completion");
  }
  async function releaseSelected(name) {
    return lane.submit(modelKey(name), 0, 30000, new AbortController().signal, async () => {
      if ((await residents()).some(n => modelKey(n) === modelKey(name))) await unload([name]);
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
  async function applyCurrentMode() {
    const cfg = store.get();
    for (const m of await snapshot()) {
      if (modelKey(m.name) === modelKey(cfg.autocomplete)) continue;
      await lane.submit(modelKey(m.name), 0, 30000, new AbortController().signal, async () => {
        if (!(await residents()).some(n => modelKey(n) === modelKey(m.name))) return;
        const embed = await embeddingOnly(m.name);
        await native(embed ? "/api/embed" : "/api/generate", undefined, { model: m.name, stream: false, ...(embed ? { input: [] } : {}),
          options: m.context_length ? { num_ctx: m.context_length } : {}, keep_alive: cfg.idleSeconds }, 90000);
        owned.add(modelKey(m.name));
        lastSharedUse = Date.now();
      });
    }
  }
  server.initialize = async () => {
    if (initializing) return;
    initializing = true;
    try {
      await startup.wait(new AbortController().signal);
      await warmCompletion();
      await applyCurrentMode();
    } catch {
      startupProblem = "initialization";
      event("error", { reason: "Could not initialize configured models" });
    } finally { initializing = false; }
  };
  async function releaseOwned() {
    const names = (await residents()).filter(n => owned.has(modelKey(n)));
    await unload(names);
  }
  server.control["POST /release-idle"] = async () => {
    if (!draining || activeRequests || busy() || maintenance) throw new RequestError(409, "Wait for active requests");
    await releaseOwned();
    return { released: true };
  };
  server.maintain = async () => {
    if (activeRequests || busy() || draining || maintenance || initializing || changingSettings) return;
    if (startupProblem) { await server.initialize(); return; }
    maintenance = true;
    try {
      const state = demandState?.();
      if (state && !state.running && Date.now() - Math.max(lastUse, state.changed) >= idleDebounce) {
        idleRelease = releaseOwned();
        try {
          await idleRelease;
          const latest = demandState();
          if (latest && !latest.running && !activeRequests && Date.now() - latest.changed >= idleDebounce)
            onIdle?.();
          else if (store.get().autocomplete) setImmediate(() => server.initialize());
        } finally { idleRelease = undefined; }
        return;
      }
      const cfg = store.get(), selected = modelKey(cfg.autocomplete);
      if (cfg.autocomplete && cfg.groups.autocomplete && Date.now() - lastPinCheck >= 60_000) {
        lastPinCheck = Date.now();
        if (!(await residents()).some(n => modelKey(n) === selected)) await warmCompletion();
      }
      if (![...owned].some(n => n !== selected)) return;
      const host = await memory();
      if (activeRequests || busy() || draining) return;
      const expired = cfg.idleSeconds > 0 && Date.now() - lastSharedUse >= cfg.idleSeconds * 1000;
      if (host.pressure === "normal" && !expired) return;
      await lane.submit("maintenance", 0, 30000, new AbortController().signal, async () => {
        if (activeRequests) return;
        const running = await residents();
        for (const name of [...owned].filter(n => n !== selected)) {
          if (!running.some(n => modelKey(n) === name)) {
            owned.delete(name);
            event("unloaded", { models: [name] });
          } else if (!activeRequests) await unload([name]);
        }
      });
    } finally { maintenance = false; }
  };
  const timer = setInterval(() => server.maintain().catch(() => {
    event("error", { reason: "Idle memory check failed" });
  }), maintenanceInterval);
  timer.unref();
  server.on("close", () => clearInterval(timer));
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
  if (process.env.RESIDENCY_OWN_BACKEND) {
    execFile("/bin/launchctl", ["kickstart", process.env.RESIDENCY_OWN_BACKEND], () => {});
  }
  const store = settingsStore(dir, process.env.RESIDENCY_AUTOCOMPLETE ?? defaults().autocomplete);
  const journal = activityLog(dir);
  const server = createScheduler({
    journal,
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
