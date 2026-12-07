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
  classify,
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
  async function describe(tag, signal) {
    const id = modelKey(tag.name);
    let cached = metadata.get(id);
    if (!cached || cached.digest !== tag.digest) {
      const show = await native("/api/show", signal, { model: tag.name });
      cached = {
        digest: tag.digest,
        show: { capabilities: show.capabilities, model_info: show.model_info },
      };
      // Keep only scalar metadata; tokenizer arrays can be large.
      cached.show.model_info = Object.fromEntries(
        Object.entries(show.model_info ?? {}).filter(
          ([, v]) => typeof v === "number" || (typeof v === "string" && v.length < 128),
        ),
      );
      metadata.set(id, cached);
    }
    return classify(tag, cached.show, store.get());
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

  async function unload(names, signal) {
    const targets = new Map(names.map((name) => [modelKey(name), name]));
    if (!targets.size) return;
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
    event("unloaded", { models: [...targets.values()], remaining });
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
    const deadline = AbortSignal.timeout(30 * 60_000);
    const signal = AbortSignal.any([cancel.signal, deadline]);
    activeRequests++;
    let charged = 0,
      counted = false;
    res.once("close", () => {
      if (!res.writableFinished) cancel.abort();
    });
    try {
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
      const requested = modelKey(body.model),
        stop = isUnload(route, body),
        cfg = store.get();
      const priority = cfg.models[requested]?.priority ?? 4,
        timeout = cfg.queueTimeoutSeconds * 1000;
      const start = performance.now();
      const submit = (queue, fn) => queue.submit(requested, priority, timeout, signal, fn);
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
            await unload([tag.name], signal);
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
        if (old.some((m) => cfg.models[modelKey(m.name)]?.pinned))
          throw new RequestError(409, "A pinned model holds the exclusive slot");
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
          signal,
        );
        if (!current || ctx > (current.context_length ?? 0)) {
          const host = await memory(true);
          admit(model, host, cfg, options);
          event("admitted", {
            model: tag.name,
            available: host.available,
            pressure: host.pressure,
          });
        }
        signal.throwIfAborted();
        const temporary = embedding.has(route) || model.group === "embedding";
        if (model.pinned) body.keep_alive = -1;
        else if (temporary) body.keep_alive = 0;
        else if (body.keep_alive === undefined) body.keep_alive = cfg.idleSeconds + "s";
        event("dispatch", {
          model: tag.name,
          group: model.group,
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
            if (!model.protected && (old.length || lastShared !== requested))
              event("switch-ready", {
                model: tag.name,
                elapsedMs: Math.round(performance.now() - switchAt),
              });
            if (!model.protected) lastShared = requested;
          });
        } finally {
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
      event("finished", {
        model: requested,
        elapsedMs: Math.round(performance.now() - start),
        status: res.statusCode,
      });
    } catch (error) {
      if (["ECONNREFUSED","ECONNRESET","UND_ERR_SOCKET"].includes(error.cause?.code))
        startup.reset();
      event("error", {
        status: error.status ?? 503,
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
      if (counted) requestBodies--;
      outstandingBytes -= charged;
    }
  });
  server.on("listening", () => {
    publicBase = "http://127.0.0.1:" + server.address().port;
  });
  server.control = {
    "POST /drain": async () => {
      if (activeRequests || busy())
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
        queue: lane.status(),
        autocompleteQueue: completionLane.status(),
        activity: history.slice(-120),
        settings: store.get(),
      };
    },
    "GET /models": async () => {
      const list = [];
      for (const tag of await inventory()) list.push(await describe(tag));
      return list;
    },
    "POST /settings": async (body) => {
      if (busy()) throw new RequestError(409, "Wait for active requests");
      store.save(body);
      return store.get();
    },
    "POST /model": async ({ model, action }) => {
      if (typeof model !== "string" || !["load", "unload"].includes(action))
        throw new RequestError(400, "Invalid model action");
      const body = { model, stream: false };
      if (action === "unload") body.keep_alive = 0;
      const r = await fetch(publicBase + "/api/generate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const out = await r.json();
      if (!r.ok) throw new RequestError(r.status, out.error);
      return { done: out.done };
    },
    "POST /clear": async () => {
      journal?.clear();
      history.length = 0;
      return { cleared: true };
    },
    "GET /defaults": async () => defaults(),
  };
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
  const store = settingsStore(dir, process.env.RESIDENCY_AUTOCOMPLETE ?? defaults().autocomplete);
  const journal = activityLog(dir);
  const server = createScheduler({
    journal,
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
  } catch (e) {
    server.close();
    throw e;
  }
}
