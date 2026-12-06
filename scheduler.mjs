import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const inference = new Set([
  "/api/generate", "/api/chat", "/api/embed", "/api/embeddings", "/api/rerank",
  "/v1/chat/completions", "/v1/completions", "/v1/responses", "/v1/embeddings",
  "/v1/messages", "/v1/rerank",
]);
const embedding = new Set(["/api/embed", "/api/embeddings", "/v1/embeddings", "/api/rerank", "/v1/rerank"]);
const management = new Set([
  "/api/show", "/api/pull", "/api/push", "/api/create", "/api/copy", "/api/delete",
  "/api/signin", "/api/signout", "/api/web_search", "/api/web_fetch", "/v1/messages/count_tokens",
]);
const hopHeaders = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
];

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function modelKey(name) {
  let normalized = name.toLowerCase();
  if (normalized.startsWith("registry.ollama.ai/")) normalized = normalized.slice("registry.ollama.ai/".length);
  if (normalized.startsWith("library/")) normalized = normalized.slice("library/".length);
  if (!normalized.split("/").at(-1).includes(":")) normalized += ":latest";
  return normalized;
}

function isUnload(path, body) {
  const immediate = body.keep_alive === 0
    || (typeof body.keep_alive === "string" && /^(?:0(?:ns|us|µs|ms|s|m|h)?)+$/u.test(body.keep_alive));
  return immediate && (
    (path === "/api/generate" && !body.prompt)
    || (path === "/api/chat" && !body.messages?.length)
  );
}

async function readBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 128 * 1024 * 1024) throw new RequestError(413, "Ollama request exceeds 128 MiB");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "Ollama inference requires a JSON body");
  }
}

function makeQueue() {
  let tail = Promise.resolve();
  let waiting = 0;
  return async (signal, run) => {
    if (waiting >= 32) throw new RequestError(503, "Ollama model queue is full");
    waiting++;
    const previous = tail;
    let release;
    tail = new Promise((resolve) => { release = resolve; });
    try {
      await previous;
      signal.throwIfAborted();
      return await run();
    } finally {
      waiting--;
      release();
    }
  };
}

function prepareHeaders(headers, { decoded = false, json = false } = {}) {
  const result = new Headers(headers);
  const connectionSpecific = (result.get("connection") ?? "").split(",").map((name) => name.trim()).filter(Boolean);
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

export function createScheduler({ upstream, autocomplete, unloadTimeout = 45_000, log = console.log }) {
  const protectedKey = modelKey(autocomplete);
  const serialize = makeQueue();
  let servingWithAutocomplete = false;

  async function native(path, signal, body, timeout = 5_000) {
    const deadline = AbortSignal.timeout(timeout);
    const response = await fetch(upstream + path, {
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      redirect: "error",
      ...(body ? {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new RequestError(503, `Ollama ${path} returned HTTP ${response.status}`);
    }
    return response.json();
  }

  async function residents(signal) {
    const { models } = await native("/api/ps", signal);
    if (!Array.isArray(models)) throw new RequestError(503, "Ollama returned an invalid residency list");
    return models.map(({ name, model }) => name ?? model);
  }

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
    log(JSON.stringify({ at: new Date().toISOString(), event: "unloaded", models: [...targets.values()], remaining }));
  }

  async function relay(req, res, target, signal, body, ready) {
    const response = await fetch(upstream + target, {
      method: req.method,
      headers: prepareHeaders(req.headers, { json: body !== undefined }),
      signal,
      redirect: "manual",
      ...(body !== undefined ? { body: JSON.stringify(body) }
        : !["GET", "HEAD"].includes(req.method) ? { body: req, duplex: "half" } : {}),
    });
    try {
      if (response.ok && ready) await ready();
      res.writeHead(response.status, Object.fromEntries(prepareHeaders(response.headers, { decoded: true })));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res, { signal });
      else res.end();
    } finally {
      if (response.body && !response.body.locked) await response.body.cancel();
    }
  }

  return createServer(async (req, res) => {
    res.setHeader("X-Ollama-Residency", "1");
    const cancel = new AbortController();
    const { signal } = cancel;
    res.once("close", () => { if (!res.writableFinished) cancel.abort(); });
    try {
      if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/iu.test(req.headers.host ?? "")) {
        throw new RequestError(403, "Ollama is available only through a local Host");
      }
      if (!req.url.startsWith("/") || req.url.startsWith("//")) throw new RequestError(400, "Invalid request target");
      const url = new URL(req.url, upstream);
      const route = url.pathname.replace(/\/$/u, "") || "/";
      const target = route + url.search;
      if (["GET", "HEAD", "OPTIONS"].includes(req.method) || management.has(route) || /^\/api\/blobs\/sha256:[a-f0-9]{64}$/u.test(route)) {
        await relay(req, res, target, signal);
        return;
      }
      if (req.method !== "POST" || !inference.has(route)) throw new RequestError(501, "Unsupported Ollama inference endpoint");
      if (req.headers.origin && !/^application\/json(?:\s*;|$)/iu.test(req.headers["content-type"] ?? "")) {
        throw new RequestError(415, "Browser inference requests must use application/json");
      }
      const body = await readBody(req);
      if (typeof body?.model !== "string" || !body.model.trim()) throw new RequestError(400, "Ollama model is required");
      const requested = modelKey(body.model);
      const stop = isUnload(route, body);
      if (requested === protectedKey) {
        if (stop) throw new RequestError(409, "The Continue autocomplete model is reserved");
        body.keep_alive = -1;
        const complete = () => relay(req, res, target, signal, body);
        if (servingWithAutocomplete || (await residents(signal)).some((name) => modelKey(name) === protectedKey)) await complete();
        else await serialize(signal, complete);
        return;
      }

      await serialize(signal, async () => {
        if (stop) {
          await relay(req, res, target, signal, body);
          return;
        }

        const { models } = await native("/api/tags", signal);
        if (!models.some(({ name }) => modelKey(name) === requested)) throw new RequestError(404, "Requested Ollama model is not installed");
        const running = await residents(signal);
        const protectedWasLoaded = running.some((name) => modelKey(name) === protectedKey);
        const oldModels = running.filter((name) => {
          const key = modelKey(name);
          return key !== protectedKey && key !== requested;
        });

        await unload(oldModels, signal);
        signal.throwIfAborted();
        log(JSON.stringify({ at: new Date().toISOString(), event: "dispatch", model: body.model }));
        const temporary = embedding.has(route);
        if (temporary) body.keep_alive = 0;
        let restoreAutocomplete = false;
        // Ollama can pause /api/ps while a new runner is initialized. A previously
        // verified warm autocomplete request can go directly to the existing runner.
        servingWithAutocomplete = protectedWasLoaded;
        try {
          await relay(req, res, target, signal, body, async () => {
            if (!protectedWasLoaded) return;
            if (!(await residents(signal)).some((name) => modelKey(name) === protectedKey)) {
              restoreAutocomplete = true;
              throw new RequestError(503, "Ollama ran out of room for the autocomplete model");
            }
          });
        } finally {
          servingWithAutocomplete = false;
          if (temporary || restoreAutocomplete) {
            const running = await residents();
            await unload(running.filter((name) => modelKey(name) === requested));
            if (restoreAutocomplete) {
              await native("/api/generate", undefined, { model: autocomplete, keep_alive: -1, stream: false }, 90_000);
            }
          }
        }
      });
    } catch (error) {
      if (signal.aborted || res.destroyed) return;
      if (res.headersSent) res.destroy(error);
      else {
        res.writeHead(error.status ?? 503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: error.status ? error.message : "Local Ollama backend unavailable" }));
      }
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const port = Number(process.env.RESIDENCY_PORT ?? 11434);
  const backend = Number(process.env.RESIDENCY_BACKEND_PORT ?? 11435);
  const server = createScheduler({
    upstream: `http://127.0.0.1:${backend}`,
    autocomplete: process.env.RESIDENCY_AUTOCOMPLETE ?? "qwen2.5-coder:7b-base",
  });
  server.listen(port, "127.0.0.1", () => console.log(`Ollama scheduler listening on 127.0.0.1:${port}`));
}
