import { launchdOptions, macMemory, platformPower } from "./mac-platform.mjs";
import { reclaimableRAM, executionDevice } from "./resources.mjs";
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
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
  admit, estimateMemory, predictedMemory, safeContextLength, evictionOrder, runnerLimit, idleSeconds, GiB,
  defaultLoadTimeoutSeconds,
  PolicyError as RequestError,
} from "./policy.mjs";
import { modelQueue } from "./queue.mjs";
import { settingsStore, controlServer, activityLog, allocationGuard, callerRegistry } from "./control.mjs";
import { modelProfiles, profileKey } from "./profiles.mjs";
import { localAttentionLayout } from "./layouts.mjs";
import { adaptivePolicy, schedulingPriority, taskKind } from "./adaptive.mjs";
import { performanceStore, responseMetrics } from "./telemetry.mjs";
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
const catalogueWrites = new Set(["/api/pull", "/api/create", "/api/copy", "/api/delete"]);
const qualifiedBackends = new Set(["0.40.22"]);
const runnerOptions = ["num_ctx", "num_batch", "num_gpu", "main_gpu", "use_mmap", "num_thread", "draft_num_predict"];
const warmHeadroom = GiB / 4;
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
  let version, pending, retryAt = 0;
  async function probe() {
    const until = Date.now() + 20000;
    let wait = 150, nextWake = 0;
    while (Date.now() < until) {
      if (wake && Date.now() >= nextWake) { wake(); nextWake = Date.now() + 3500; }
      try {
        const response = await fetch(upstream + "/api/version", {
          signal: AbortSignal.timeout(1000), redirect: "error",
        });
        if (response.ok) {
          const data = await response.json();
          if (typeof data.version === "string") {
            version = data.version;
            return;
          }
        }
        await response.body?.cancel();
      } catch { /* launchd starts independent processes in either order */ }
      await delay(wait);
      wait = Math.min(wait * 2, 1000);
    }
    retryAt = Date.now() + 5000;
    throw new RequestError(503, "Ollama did not become ready within 20 seconds");
  }
  return {
    async wait(signal) {
      signal.throwIfAborted();
      if (!version) {
        if (Date.now() < retryAt) throw new RequestError(503, "Ollama is reconnecting");
        pending ??= probe().finally(() => { pending = undefined; });
        let abort;
        try {
          await Promise.race([pending, new Promise((_, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
          })]);
        } finally { signal.removeEventListener("abort", abort); }
      }
      signal.throwIfAborted();
    },
    version: () => version,
    reset() { version = undefined; },
  };
}

function requestDeadline(client, loadMs, inferenceMs) {
  const operation = new AbortController();
  let timer, inferring = false;
  function limit(ms, error) {
    clearTimeout(timer);
    if (ms > 0) {
      timer = setTimeout(() => operation.abort(new RequestError(504, error)), ms);
      timer.unref();
    }
  }
  const cancelled = () => operation.abort(client.reason);
  function observeClient() {
    if (client.aborted) cancelled();
    else client.addEventListener("abort", cancelled, { once: true });
  }
  limit(loadMs, "Model load timed out");
  return {
    signal: operation.signal,
    observeClient,
    inference() {
      if (inferring || operation.signal.aborted) return;
      inferring = true;
      limit(inferenceMs, "Inference timed out");
      observeClient();
    },
    close() {
      clearTimeout(timer);
      client.removeEventListener("abort", cancelled);
    }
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
  clock = Date.now,
  systemClock = Date.now,
  wakeBackend,
  subscribeMemory,
  recoveryDelay = 12_000,
  backendConfig = {},
  supportsParallel = version => qualifiedBackends.has(version),
  loadTimeoutMs,
  inferenceTimeoutMs,
  profilePath,
  loadGuard,
  backendProcess,
  maintainLogs,
  power = platformPower,
  callers,
  metricsPath,
}) {
  const startup = startupGate(upstream, wakeBackend);
  const history = journal?.previous() ?? [], metadata = new Map();
  const profiles = modelProfiles(profilePath);
  const adaptive = adaptivePolicy(clock);
  const metrics = performanceStore(metricsPath, clock);
  const queue = modelQueue({ plan: planTask, clock, onWait: job => {
    event("waiting", { model: job.currentModel.name, requestId: job.requestId, reason: job.waitReason });
  } });
  let publicBase,
    requestBodies = 0,
    outstandingBytes = 0,
    activeRequests = 0,
    draining = false;
  const leases = new Map();
  const recent = new Map();
  const kinds = new Map();
  const signatures = new Map(), assignments = new Set(), cooledUntil = new Map();
  const nativeRoutes = new Map();
  const phases = new Map();
  let budget = { total: 0, available: 0, pressure: "unknown" };
  let recoveringUntil = 0, warned = false, pressurePoint, pressureReleaseAt = 0;
  let allocation, uncertainLoad = loadGuard?.read(), serialUntil = 0, parallelObserved = false;
  let failures = 0, lastConnection = "unknown", wakeCheck = false, lastTick = systemClock(), lastWorkspaceWake = 0;
  let catalog, catalogAt = 0, catalogPending, catalogRevision = 0, changesInFlight = 0;
  let gate = Promise.resolve();
  function withResources(action) {
    const next = gate.then(action);
    gate = next.catch(() => {});
    return next;
  }
  let lastUse = clock(), maintenance = false, retryPinAt = 0;
  let startupProblem = null, initializing = false, changingSettings = false;
  let idleRelease, configurationBarrier, closed = false;
  const localModelToken = randomUUID();
  let paused = false, resourceAction, resourceIssue, preloadBlocked = false, preloadAt = 0, preloadChange = 0;
  let powerReading, powerAt = -Infinity;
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
    return assignments.size > 0 || queue.waiting().length > 0;
  }
  function currentIdleSeconds(model, cfg) {
    const profile = cfg.workMode === "adaptive" && model ? profiles.latest(model, backendProfile()) : undefined;
    return idleSeconds(model, cfg, adaptive.seconds(profile));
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
      disconnected(error);
      await reconnect(signal ?? AbortSignal.timeout(20000));
      return nativeOnce(path,signal,body,timeout);
    }
  }
  function disconnected(error) {
    if (error?.cause?.code === "ECONNREFUSED" && uncertainLoad) uncertainLoad.sawDisconnect = true;
    if (lastConnection === "down") return;
    lastConnection = "down";
    parallelObserved = false;
    serialUntil = 0;
    signatures.clear();
    metadata.clear();
    snapshotAt = -Infinity;
    startup.reset();
    nativeRoutes.clear();
    invalidateCatalogue();
  }
  async function reconnect(signal) {
    disconnected();
    await waitBackend(signal);
  }
  async function waitBackend(signal) {
    try { await startup.wait(signal); }
    catch (error) {
      if (!signal.aborted) disconnected(error);
      throw error;
    }
    if (lastConnection === "down") {
      event("recovered", { reason: "backend-reconnected" });
    }
    lastConnection = "up";
  }
  function invalidateCatalogue() {
    catalog = catalogPending = undefined;
    catalogRevision++;
    snapshotAt = -Infinity;
  }
  async function inventory(signal) {
    signal?.throwIfAborted();
    if (catalog && clock() - catalogAt < 2000) return catalog;
    if (!catalogPending) {
      const revision = catalogRevision;
      const read = native("/api/tags", undefined, undefined, 2000).then(({models}) => {
        if (!Array.isArray(models)) throw new RequestError(503, "Invalid installed model inventory");
        if (revision === catalogRevision) {
          catalog = models;
          catalogAt = clock();
          const updated = new Set(models.map(tag => modelKey(tag.name)));
          for (const id of metadata.keys()) if (!updated.has(id)) metadata.delete(id);
        }
        return models;
      }).finally(() => {
        if (catalogPending === read) catalogPending = undefined;
      });
      catalogPending = read;
    }
    const models = await catalogPending;
    signal?.throwIfAborted();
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
          attentionLayout: backendConfig.managed && qualifiedBackends.has(startup.version()) ?
            localAttentionLayout(backendConfig.modelsDirectory || join(homedir(), ".ollama/models"), tag) : undefined,
          servingContext: Number(show.serving_context_length ?? show.details?.context_length) ||
            Number(/^num_ctx\s+(\d+)/m.exec(show.parameters ?? "")?.[1]),
        },
      };
      // Only the bounded per-layer KV layout is useful among metadata arrays.
      cached.show.model_info = Object.fromEntries(
        Object.entries(show.model_info ?? {}).filter(
          ([k, v]) => typeof v === "number" || (typeof v === "string" && v.length < 128) ||
            (k.endsWith(".attention.head_count_kv") && Array.isArray(v) && v.length <= 256 &&
              v.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 65536)),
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
  let lastResidents = [], sample = 0, appliedSample = 0, snapshotAt = -Infinity;
  const nameOf = row => row.name ?? row.model;
  async function snapshot(signal, timeout) {
    const reading = ++sample;
    const { models } = await native("/api/ps", signal, undefined, timeout);
    if (!Array.isArray(models) || models.some(row => typeof nameOf(row) !== "string"))
      throw new RequestError(503, "Invalid residency list");
    if (reading < appliedSample) return lastResidents;
    appliedSample = reading;
    const current = new Set();
    for (const m of models) {
      const id = modelKey(nameOf(m));
      current.add(id);
      if (leases.get(id)?.digest !== m.digest || !leases.has(id)) {
        signatures.delete(id);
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
      signatures.delete(id);
      if (kinds.get(id)?.protected) retryPinAt = 0;
      event("unloaded", { models: [entry.name], reason: "backend-release" });
    }
    lastResidents = models;
    snapshotAt = clock();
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
        preferred: ["prefer", "always"].includes(model?.residency),
        model,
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
      return { ...entry, model: pin, role: pin.role, protected: true, priority: pin.priority };
    });
  }

  function inUse(row, except) {
    return [...assignments].some(task => task !== except &&
      (row === task.current || isSame(row, task.job.currentModel)));
  }
  async function unload(names, signal, requestId, reason = "manual-release", owner) {
    const targets = new Map(names.map(name => [modelKey(name), name]));
    if (!targets.size) return;
    for (const row of lastResidents) {
      if (targets.has(modelKey(nameOf(row))) && inUse(row, owner))
        throw new RequestError(409, "Wait for active requests");
    }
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
        signatures.delete(id);
        if (["memory-pressure", "memory-budget", "graphics-pressure"].includes(reason)) cooledUntil.set(id, clock() + 15_000);
      }
      event("unloaded", { models: [...targets.values()], remaining, requestId, reason });
    } finally {
      for (const id of targets.keys()) phases.delete(id);
    }
  }

  async function readBudget(fresh) {
    let reading;
    try { reading = await memory(fresh); }
    catch { reading = { total: budget.total, available: 0, pressure: "unknown" }; }
    if (!Number.isFinite(reading.available) || !["normal", "warning", "critical"].includes(reading.pressure))
      reading = { ...reading, available: 0, pressure: "unknown" };
    const now = clock();
    if (!pressurePoint || now - pressurePoint.at > 60_000)
      pressurePoint = { at: now, compressed: reading.compressed, swap: reading.swap };
    // A historical swap total alone does not signal pressure. Use recent growth
    // in both counters as an extra guard even before the kernel reports warning.
    const paging = reading.swap - pressurePoint.swap >= GiB / 2 &&
      reading.compressed - pressurePoint.compressed >= GiB;
    const tight = reading.pressure !== "normal" || paging;
    if (tight) {
      if (!warned || budget.pressure !== reading.pressure)
        event("pressure", { reason: reading.pressure === "unknown" ? "memory-unavailable" : "memory-pressure",
          pressure: reading.pressure });
      warned = true;
      recoveringUntil = now + recoveryDelay;
    } else if (warned && now >= recoveringUntil) {
      warned = false;
      event("recovered", { reason: "memory-recovered" });
    }
    budget = { ...reading, paging, recovering: !tight && warned };
    metrics.sample(budget);
    const cfg = store.get();
    if (cfg.workMode === "adaptive") {
      if (now - powerAt >= 15_000) {
        powerAt = now;
        try { powerReading = power(); } catch { powerReading = undefined; }
      }
      adaptive.update(budget, powerReading, cfg.reserveGiB * GiB, demandState?.()?.running, busy());
    }
    return budget;
  }

  function backendProfile() {
    const version = startup.version();
    return version && JSON.stringify([version, backendConfig.fingerprint, backendConfig.context,
      backendConfig.parallel, backendConfig.maxRunners, backendConfig.kvCache]);
  }

  function prediction(job) {
    const { currentModel: model, requestedContext: context, operation } = job;
    const defaultContext = backendConfig.context || (backendConfig.managed ? 262144 : 0);
    const tokens = Math.min(context || model.servingContext || defaultContext || 32768, model.contextLength || Infinity);
    const backend = backendProfile();
    const id = profileKey(model, backend, tokens, job.signature, operation);
    const observed = profiles.get(id);
    return { id, backend, context, operation, defaultContext, parallel: backendConfig.parallel || 1,
      batch: job.batch, observed: observed?.highWater, samples: observed?.samples,
      observedVRAM: observed?.vram };
  }

  function parallelMode() {
    if (store.get().serial) return "manual-serial";
    if (budget.degraded || ["warning", "critical"].includes(budget.graphics?.pressure)) return "resource-serial";
    if (!supportsParallel(startup.version(), lastResidents) || backendConfig.maxRunners === 1) return "unsupported-backend";
    if (serialUntil > clock()) return "backend-busy";
    return parallelObserved ? "parallel" : "observing-parallel";
  }

  function noticeWake(workspaceWake = 0) {
    const now = clock();
    const observed = systemClock();
    const elapsed = observed - lastTick;
    lastTick = observed;
    const observedWake = workspaceWake > lastWorkspaceWake && now - workspaceWake < 90_000;
    lastWorkspaceWake = Math.max(lastWorkspaceWake, workspaceWake);
    if (!observedWake && elapsed < Math.max(45_000, maintenanceInterval * 2) && elapsed >= 0) return;
    signatures.clear();
    snapshotAt = -Infinity;
    startup.reset();
    parallelObserved = false;
    serialUntil = 0;
    pressurePoint = undefined;
    recoveringUntil = now + recoveryDelay;
    warned = true;
    wakeCheck = true;
    event("recovered", { reason: "system-resumed" });
  }

  async function planTask(job) {
    return withResources(async () => {
      const signal = job.waitSignal;
      signal.throwIfAborted();
      if (draining || closed) throw new RequestError(503, "Scheduler is preparing to stop");
      if (changesInFlight || (initializing && !job.localOperation)) return { wait: "service-busy" };
      if (allocation) return { wait: "model-preparing" };
      if (job.preload && (paused || resourceAction || assignments.size || queue.waiting().some(other => other !== job)))
        throw new RequestError(409, "Preload superseded by active work");
      const mode = parallelMode();
      const canOverlap = mode === "parallel" || mode === "observing-parallel";
      if (assignments.size && !canOverlap)
        return { wait: mode, barrier: clock() - job.at >= 4000 };
      if ([...assignments].some(task => task.job.lane === job.lane))
        return { wait: "lane-busy" };
      const previous = signatures.get(job.model);
      // A qualified warm runner can use the very recent confirmed inventory of
      // another task. Any operation that can change placement holds the gate.
      const freshShared = assignments.size && previous && clock() - snapshotAt <= 100;
      const running = freshShared ? lastResidents : await snapshot(signal, 900);
      const current = running.find(row => modelKey(nameOf(row)) === job.model);
      const verified = current && previous && previous.option === job.signature &&
        previous.context === current.context_length && current.size > 0 &&
        (!job.currentModel.digest || job.currentModel.digest === current.digest);
      const warm = Boolean(!job.stop && verified && !job.media);
      if (!warm && uncertainLoad) return { wait: "load-unconfirmed" };
      if (assignments.size) {
        // The inventory can change while we wait for /api/ps.
        if (!supportsParallel(startup.version(), running)) return { wait: "unsupported-backend" };
        if (current && inUse(current))
          return { wait: "lane-busy" };
        if (!warm) {
          job.drainSince ??= clock();
          return { wait: "waiting-for-idle", barrier: clock() - job.drainSince >= 2000 };
        }
        if (mode === "observing-parallel" && (assignments.size >= 2 ||
            !current.digest || !Number.isSafeInteger(current.context_length) || current.context_length <= 0 ||
            ![...assignments].every(assignment => assignment.at !== undefined && assignment.current?.digest &&
              assignment.current.context_length > 0)))
          return { wait: "verifying-parallel" };
      }
      const host = job.stop ? budget : await readBudget();
      let reservation = 0;
      if (!job.stop) {
        if (warm) {
          const estimate = predictedMemory(job.currentModel, {
            ...prediction(job), context: current.context_length || job.requestedContext,
          });
          // MLX can grow a KV cache even when the runner and its configured
          // context are unchanged. Reserve the predicted remaining footprint.
          reservation = Math.max(warmHeadroom, estimate.peak - current.size);
          const reserved = [...assignments].reduce((sum, assignment) => sum + assignment.reserved, 0);
          const available = host.available - store.get().reserveGiB * GiB - reserved;
          if (assignments.size && (host.degraded || ["warning", "critical"].includes(host.graphics?.pressure) || host.pressure !== "normal" || host.paging || host.recovering || reservation > available))
            return { wait: "memory-pressure" };
          if (["unknown", "critical"].includes(host.pressure))
            throw new RequestError(503, "Insufficient verified memory headroom");
          if (reservation > available && (host.pressure === "normal" || reservation > warmHeadroom))
            throw new RequestError(507, "Insufficient memory for the resident model's runtime budget");
        } else if (host.pressure !== "normal" || host.recovering || host.paging) {
          throw new RequestError(503, "System memory pressure prevents model loading or reconfiguration");
        } else if ((cooledUntil.get(job.model) ?? 0) > clock()) {
          return { wait: "model-cooldown" };
        }
      }
      signal.throwIfAborted();
      const task = { job, current, warm, at: undefined, reserved: reservation };
      task.peers = [...assignments].filter(other => other.at !== undefined);
      task.trial = mode === "observing-parallel" && task.peers.length > 0;
      assignments.add(task);
      if (!warm) allocation = task;
      scheduleMaintenance();
      return { task, release() {
        assignments.delete(task);
        if (allocation === task) allocation = undefined;
        scheduleMaintenance();
      } };
    });
  }

  async function prepareResidency(task, tags, config, signal) {
    const { job } = task;
    const { currentModel: model, requestId } = job;
    const running = await snapshot(signal);
    const entries = await runningDetails(running, tags, signal);
    const current = running.find(row => isSame(row, model));
    const conflicts = model.role === "llm" ?
      entries.filter(entry => entry.role === "llm" && entry.row !== current) : [];
    if (job.preload && (current || conflicts.length || paused || resourceAction))
      throw new RequestError(409, "Preload would change existing residency");
    // An inherited runner with unchanged defaults can be adopted serially. A
    // changed launch signature is budgeted as a replacement before dispatch.
    const compatible = current && !job.hasLaunchOptions &&
      (!model.digest || current.digest === model.digest) && current.context_length > 0 &&
      (!signatures.has(job.model) || signatures.get(job.model).option === job.signature);
    const options = { ...prediction(job), resident: compatible ? current : undefined };
    task.profile = options;
    const extra = estimateMemory(model, options);
    task.reserved = extra;
    if (extra > 0) {
      const host = await readBudget(true);
      if (host.recovering || host.paging) throw new RequestError(503, "Memory pressure recovery is in progress");
      task.hostPeak = host.used;
      task.hostBefore = host.used;
      const selected = tags.find(tag => modelKey(tag.name) === modelKey(config.autocomplete));
      const warmPin = entries.find(entry => entry.protected);
      const selectedModel = selected && !warmPin && !model.protected ? await describe(selected, signal) : null;
      const reserved = selectedModel?.protected ? estimateMemory(selectedModel, { defaultContext: backendConfig.context }) : 0;
      options.reservedBytes = reserved;
      const after = running.length - conflicts.length;
      const ceiling = backendConfig.maxRunners || runnerLimit(host.total);
      const targetCount = after + Number(!current) + Number(reserved > 0);
      const candidates = evictionOrder(entries.filter(entry =>
        entry.row !== current && !entry.protected && !conflicts.includes(entry) && !inUse(entry.row, task)));
      if (host.graphics?.pressure === "critical" && !job.cpuOnly && !current)
        throw new RequestError(503, "GPU memory pressure is critical. Wait for resources to recover.");
      if (job.preload) {
        if (host.degraded || ["warning", "critical"].includes(host.graphics?.pressure) ||
            powerReading?.source !== "ac" || !["nominal", "fair"].includes(powerReading.thermal) ||
            host.available < extra + config.reserveGiB * GiB + reserved + 4 * GiB || targetCount > ceiling)
          throw new RequestError(507, "Preload budget is unavailable");
        return current;
      }
      // Plan before evicting. Ollama still makes its own allocations, so read
      // actual memory again after each confirmed release before dispatch.
      let capacity = host.available + conflicts.reduce((n, entry) => n + reclaimableRAM(host, entry.row), 0);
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
        capacity += reclaimableRAM(host, candidates[required++].row);
        count--;
      }
      await unload(conflicts.map(entry => entry.name), signal, requestId, "main-switch", task);
      let released = 0;
      while (true) {
        const hostNow = conflicts.length || released ? await readBudget(true) : host;
        try {
          if (hostNow.recovering || hostNow.paging) throw new RequestError(503, "Memory pressure recovery is in progress");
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
        await unload([candidates[released++].name], signal, requestId, "memory-budget", task);
      }
    } else {
      const host = await readBudget();
      const estimate = predictedMemory(model, { ...options, context: current.context_length });
      task.reserved = Math.max(warmHeadroom, estimate.peak - current.size);
      if (task.reserved > host.available - config.reserveGiB * GiB)
        throw new RequestError(507, "Insufficient memory for the resident model's runtime budget");
      await unload(conflicts.map(entry => entry.name), signal, requestId, "main-switch", task);
    }
    return current;
  }

  async function reconcileMains(signal) {
    const entries = await runningDetails(await snapshot(signal), await inventory(signal), signal);
    const mains = entries.filter(entry => entry.role === "llm").sort((a, b) => b.lastUsed - a.lastUsed);
    await unload(mains.slice(1).map(entry => entry.name), signal, undefined, "main-limit");
  }

  function clearAllocationGuard() {
    loadGuard?.clear();
    uncertainLoad = undefined;
  }

  async function confirmInterruptedLoad() {
    if (!uncertainLoad) return;
    if (uncertainLoad.corrupt) {
      startupProblem = "load-unconfirmed";
      return;
    }
    const previous = uncertainLoad;
    const currentPID = await backendProcess?.();
    if (previous.sawDisconnect || (previous.backendPID && currentPID && previous.backendPID !== currentPID)) {
      await snapshot(undefined, 1500);
      clearAllocationGuard();
    } else {
      const current = previous.name && (await snapshot(undefined, 1500)).find(row =>
        modelKey(nameOf(row)) === modelKey(previous.name) && (!previous.digest || row.digest === previous.digest));
      if (!current || inUse(current)) return;
      const entries = await runningDetails([current], await inventory());
      if (!entries.some(entry => entry.protected))
        await unload([nameOf(current)], AbortSignal.timeout(unloadTimeout + 5000), undefined, "interrupted-load");
      clearAllocationGuard();
    }
    startupProblem = null;
    event("recovered", { reason: "load-reconciled" });
  }

  async function checkRankingRoute(route, signal) {
    if (!nativeRoutes.has(route)) {
      // An empty request checks route availability without loading a runner.
      const response = await fetch(upstream + route, {
        method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]), redirect: "error",
        headers: { "content-type": "application/json" }, body: "{}",
      });
      const supported = ![404, 405, 501].includes(response.status);
      await response.body?.cancel();
      nativeRoutes.set(route, supported);
    }
    if (!nativeRoutes.get(route))
      throw new RequestError(501, "The installed Ollama version does not provide this reranking route");
  }

  async function relay(req, res, target, signal, body, ready, downstream = signal, observed) {
    if (body !== undefined) {
      // Fetch also enforces its own header and body inactivity timeouts. Use
      // the operation deadline for the entire inference, including non-streams.
      const headers = prepareHeaders(req.headers, { json: true });
      headers.set("accept-encoding", "identity");
      let response;
      try {
        response = await new Promise((resolve, reject) => {
          const request = httpRequest(upstream + target, {
            method: req.method, headers: Object.fromEntries(headers), signal,
          }, resolve);
          request.once("error", reject);
          request.end(JSON.stringify(body));
        });
        const status = response.statusCode;
        await ready({ status, ok: status >= 200 && status < 300 });
        downstream.throwIfAborted();
        res.writeHead(status, Object.fromEntries(prepareHeaders(response.headers)));
        if (observed) {
          await pipeline(response, observed.stream(response.headers["content-type"]), res, { signal: downstream });
        } else await pipeline(response, res, { signal: downstream });
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        throw error;
      } finally { response?.destroy(); }
      return;
    }
    const response = await fetch(upstream + target, {
      method: req.method,
      headers: prepareHeaders(req.headers),
      signal,
      redirect: "manual",
      ...(!["GET", "HEAD"].includes(req.method) ? { body: req, duplex: "half" } : {}),
    });
    try {
      downstream.throwIfAborted();
      res.writeHead(
        response.status,
        Object.fromEntries(prepareHeaders(response.headers, { decoded: true })),
      );
      if (response.body) {
        const source = Readable.fromWeb(response.body);
        await pipeline(source, res, { signal: downstream });
      }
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
    let requestModel, confirmedModel, tracked = false, wire, timings = {};
    activeRequests++;
    let charged = 0,
      counted = false;
    res.once("close", () => {
      if (!res.writableFinished) cancel.abort();
    });
    try {
      const localOperation = req.headers["x-residency-local"] === localModelToken;
      const preload = localOperation && req.headers["x-residency-preload"] === "1";
      if (configurationBarrier && !localOperation)
        await configurationBarrier;
      delete req.headers["x-residency-local"];
      delete req.headers["x-residency-preload"];
      const authorization = req.headers.authorization?.match(/^Bearer (ors_[\w-]{32})$/i)?.[1];
      const registeredBearer = callers?.identify(authorization);
      const client = callers?.identify(req.headers["x-ollama-scheduler-client"]) ?? registeredBearer;
      delete req.headers["x-ollama-scheduler-client"];
      if (registeredBearer) delete req.headers.authorization;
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
      noticeWake();
      await waitBackend(signal);
      if (req.method === "POST" && route.endsWith("/rerank")) await checkRankingRoute(route, signal);
      if (draining) throw new RequestError(503, "Scheduler is preparing to stop");
      if (
        ["GET", "HEAD", "OPTIONS"].includes(req.method) ||
        management.has(route) ||
        /^\/api\/blobs\/sha256:[a-f0-9]{64}$/u.test(route)
      ) {
        const write = req.method === "POST" || req.method === "DELETE";
        if (write && catalogueWrites.has(route)) {
          await withResources(() => {
            if (assignments.size || uncertainLoad || draining) throw new RequestError(409, "Wait for active requests");
            changesInFlight++;
            invalidateCatalogue();
          });
          try { await relay(req, res, target, signal); }
          finally {
            changesInFlight--;
            invalidateCatalogue();
            queue.wake();
          }
        } else await relay(req, res, target, signal);
        return;
      }
      if (req.method !== "POST" || !inference.has(route))
        throw new RequestError(501, "Unsupported Ollama inference endpoint");
      if (paused || resourceAction) throw new RequestError(503, "Scheduler is temporarily paused");
      if (!localOperation) preloadBlocked = false;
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
      const submitted = performance.now();
      const tags = await inventory(signal);
      const matched = tags.find(tag => modelKey(tag.name) === modelKey(body.model));
      if (!matched) throw new RequestError(404, "Requested Ollama model is not installed");
      requestModel = matched.name;
      const stop = isUnload(route, body);
      tracked = !localOperation && !stop;
      const cfg = store.get();
      let model = await describe(matched, signal);
      const dedicated = cfg.autocomplete && tags.find(tag => modelKey(tag.name) === modelKey(cfg.autocomplete));
      // Equal manifest digests include model settings. Shared weights alone do not.
      if (dedicated && matched.digest && matched.digest === dedicated.digest &&
          modelKey(matched.name) !== modelKey(dedicated.name)) {
        const selected = await describe(dedicated, signal);
        if (selected.protected) {
          if (stop) throw new RequestError(409, "The autocomplete model is reserved");
          if (!cfg.groups[model.group]) throw new RequestError(409, "Model group is disabled");
          model = selected;
          body.model = dedicated.name;
        }
      }
      if (model.protected && stop) throw new RequestError(409, "The autocomplete model is reserved");
      if (!stop && !cfg.groups[model.group]) throw new RequestError(409, "Model group is disabled");

      const operation = workload(route);
      timings.kind = taskKind(model, operation, Array.isArray(body.input) ? body.input.length : 0);
      const requestedContext = Number(body.options?.num_ctx ?? 0);
      const batch = Number(body.options?.num_batch ?? 0);
      if (!Number.isSafeInteger(requestedContext) || requestedContext < 0 ||
          !Number.isSafeInteger(batch) || batch < 0)
        throw new RequestError(400, "Invalid context length or batch size");
      const launchOptions = runnerOptions.filter(option => body.options?.[option] !== undefined)
        .map(option => [option, body.options[option]]);
      const signature = JSON.stringify([operation, body.runner ?? null, body.shift ?? null, launchOptions]);
      const hasLaunchOptions = launchOptions.length > 0 || body.runner !== undefined || body.shift !== undefined;
      const lane = model.role;
      const media = Boolean(body.images?.length || body.videos?.length ||
        (Array.isArray(body.messages) && body.messages.some(message =>
          message?.images?.length || Array.isArray(message?.content))) ||
        Array.isArray(body.input) && (body.input.length > 8 || charged > 512 * 1024));
      const fields = { currentModel: model, requestId, lane, operation, requestedContext, batch, signature,
        hasLaunchOptions, media, stop, localOperation, preload, cpuOnly: body.options?.num_gpu === 0 };
      const priority = preload ? -10 : schedulingPriority(cfg, model, operation,
        Array.isArray(body.input) ? body.input.length : 0, client);
      await queue.submit(modelKey(model.name), priority, cfg.queueTimeoutSeconds * 1000, signal, async ({ task }) => {
        const job = task.job;
        if (tracked) timings.waitMs = performance.now() - submitted;
        // A registry write may have completed while the request was queued.
        const latest = await inventory(signal);
        if (!latest.some(tag => modelKey(tag.name) === job.model && tag.digest === model.digest))
          throw new RequestError(409, "Model changed while queued; send a new request");
        if (stop) {
          const actual = (await snapshot(signal)).find(row => isSame(row, model));
          if (actual) {
            const pin = dedicated && await describe(dedicated, signal);
            if (pin?.protected && isSame(actual, pin))
              throw new RequestError(409, "The autocomplete model is reserved");
            await unload([nameOf(actual)], AbortSignal.timeout(unloadTimeout + 5000), requestId, "manual-release", task);
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ model: model.name, done: true, done_reason: "unload" }));
          return;
        }
        const loadingAt = performance.now();
        let current = task.current;
        if (!task.warm) {
          current = await prepareResidency(task, latest, cfg, AbortSignal.timeout(unloadTimeout + 10000));
          if (!current || hasLaunchOptions) {
            phases.set(job.model, "loading");
            event("loading", { model: model.name, requestId });
          }
        }
        if (preload && (paused || resourceAction || queue.waiting().some(other => !other.preload)))
          throw new RequestError(409, "Preload superseded by active work");
        signal.throwIfAborted();
        body.keep_alive = -1;
        task.at = clock();
        event("dispatch", { model: model.name, group: lane, operation, requestId,
          waitMs: Math.round(performance.now() - submitted) });
        if ([...assignments].some(other => other !== task && other.at !== undefined))
          event("parallel", { model: model.name, requestId });
        let actual = current, answered = false, failed = false, guard, marked = false, lastObserved;
        const observable = !current || requestedContext > (current.context_length ?? 0);
        const reconfiguring = !task.warm && hasLaunchOptions;
        const deadlines = requestDeadline(signal,
          task.warm || (!observable && !reconfiguring) ? 0 : loadTimeoutMs ?? (cfg.loadTimeoutSeconds ?? defaultLoadTimeoutSeconds) * 1000,
          inferenceTimeoutMs ?? (cfg.inferenceTimeoutSeconds ?? 0) * 1000);
        if (task.warm || (!observable && !reconfiguring)) deadlines.inference();
        else if (!observable) deadlines.observeClient();
        const dispatchAt = performance.now();
        if (tracked) wire = responseMetrics(dispatchAt);
        let inferenceBegan = task.warm ? dispatchAt : undefined;
        function readyWith(row) {
          if (allocation !== task) return;
          deadlines.signal.throwIfAborted();
          actual = task.current = row;
          if (marked) { clearAllocationGuard(); marked = false; }
          const id = modelKey(nameOf(row));
          signatures.set(id, { option: signature, context: row.context_length });
          if (!current || phases.has(job.model)) {
            task.loadMs = Math.round(performance.now() - loadingAt);
            if (Number.isFinite(budget.used)) task.hostPeak = Math.max(task.hostPeak ?? 0, budget.used);
            event("resident-ready", { model: nameOf(row), digest: row.digest, group: lane, requestId,
              elapsedMs: task.loadMs, since: leases.get(id)?.since });
          }
          const observedOptions = { ...task.profile, context: row.context_length || job.requestedContext };
          task.reserved = Math.max(warmHeadroom, predictedMemory(model, observedOptions).peak - row.size);
          confirmedModel = nameOf(row);
          phases.delete(job.model);
          allocation = undefined;
          if (!answered) inferenceBegan = performance.now();
          deadlines.inference();
          queue.wake();
        }
        try {
          if (!task.warm) {
            guard = { name: model.name, digest: model.digest, backendPID: await backendProcess?.() };
            signal.throwIfAborted();
            loadGuard?.mark(guard);
            marked = true;
          }
          if (!task.warm && observable) task.observe = async () => {
            const running = await snapshot(undefined, 900);
            const row = running.find(row => modelKey(nameOf(row)) === job.model &&
              row.digest === model.digest && row.size > 0 && (!current || row.context_length > current.context_length));
            if (!row) { lastObserved = undefined; return; }
            if (lastObserved === row.digest + ":" + row.context_length) readyWith(row);
            lastObserved = row.digest + ":" + row.context_length;
          };
          await relay(req, res, target, deadlines.signal, body, async response => {
            answered = true;
            if (!response.ok) {
              failed = true;
              if ([429, 503].includes(response.status) && assignments.size > 1) {
                serialUntil = clock() + 60_000;
                parallelObserved = false;
                event("fallback", { requestId, reason: "backend-busy" });
              }
              if (marked) { clearAllocationGuard(); marked = false; }
              return;
            }
            if (allocation === task) {
              actual = (await snapshot(undefined, 2500)).find(row => isSame(row, model));
              if (!actual) throw new RequestError(503, "Ollama did not confirm model load");
              readyWith(actual);
            }
            if (task.trial && task.peers.some(peer => assignments.has(peer))) {
              parallelObserved = true;
              queue.wake();
            }
            confirmedModel = nameOf(actual);
          }, signal, wire);
          if (task.trial && !failed) {
            if (task.peers.some(peer => assignments.has(peer))) parallelObserved = true;
            else if (!parallelObserved && performance.now() - dispatchAt > 500) {
              serialUntil = clock() + 30_000;
              event("fallback", { requestId, reason: "parallel-unobserved" });
            }
          }
        } catch (error) {
          failed = !signal.aborted || (!task.warm && !answered);
          if (marked) {
            uncertainLoad = guard;
            if ((error.cause?.code ?? error.code) === "ECONNREFUSED") uncertainLoad.sawDisconnect = true;
            startupProblem = "load-unconfirmed";
          }
          throw error;
        } finally {
          deadlines.close();
          phases.delete(job.model);
          if (actual?.size && !failed) {
            const lease = leases.get(modelKey(nameOf(actual)));
            if (lease) lease.lastUsed = clock();
          }
          if (wire?.observation.failed) failed = true;
          if (failed && !task.warm && answered && !current && !model.protected) {
            // A failed HTTP/stream response can leave a newly allocated runner.
            // Never reclaim an inherited runner or a runner with a new owner.
            try {
              await withResources(async () => {
                const orphan = (await snapshot(undefined, 1500)).find(row =>
                  modelKey(nameOf(row)) === job.model && row.digest === model.digest);
                if (orphan && !inUse(orphan, task))
                  await unload([nameOf(orphan)], AbortSignal.timeout(unloadTimeout + 5000), requestId, "failed-load", task);
              });
            } catch { event("error", { reason: "failed-load-cleanup", requestId }); }
          }
          if (failed && !task.warm) {
            cooledUntil.set(job.model, clock() + 3000);
            failures++;
          }
          const options = task.profile ?? prediction(job);
          const observedContext = actual?.context_length;
          // Never reuse an observation for a longer explicit or automatic
          // context. Forwarded generation options stay untouched.
          const compatibleContext = observedContext && observedContext >=
            Math.min(job.requestedContext || model.servingContext || options.defaultContext || observedContext,
              model.contextLength || Infinity);
          const id = compatibleContext ? options.id :
            profileKey(model, options.backend, observedContext, job.signature, operation);
          let predicted;
          try { predicted = predictedMemory(model, options).runtime; } catch { /* Unknown estimate. */ }
          if (tracked && wire) {
            const measured = wire.observation;
            timings = { ...timings, ...measured,
              estimateErrorBytes: !task.warm && actual?.size && predicted ? Math.abs(predicted - actual.size) : undefined };
            if (timings.inferenceMs === undefined && inferenceBegan !== undefined)
              timings.inferenceMs = performance.now() - inferenceBegan;
          }
          profiles.record(failed ? options.id : id, model, options.backend, {
            at: clock(), failed, size: actual?.size, vram: actual?.size_vram, context: observedContext, loadMs: task.loadMs, predicted,
            task: !localOperation, client, preload,
            hostDelta: Number.isFinite(task.hostPeak - task.hostBefore) ? Math.max(0, task.hostPeak - task.hostBefore) : undefined,
          });
        }
      }, fields);
      const ok = res.statusCode < 400 && !wire?.observation.failed;
      if (tracked) metrics.record(requestModel, ok ? "success" : "failed", timings);
      event(ok ? "finished" : "error", {
        model: requestModel, residentModel: confirmedModel, requestId,
        elapsedMs: Math.round(performance.now() - submitted),
        reason: ok || res.statusCode >= 400 ? undefined : "inference-failed",
        status: res.statusCode,
      });
    } catch (error) {
      if (["ECONNREFUSED","ECONNRESET","UND_ERR_SOCKET"].includes(error.cause?.code ?? error.code))
        disconnected(error);
      const cancelled = signal.aborted && !error.status;
      if (tracked) metrics.record(requestModel, cancelled ? "cancelled" : "failed", timings);
      event(cancelled ? "cancelled" : "error", {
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
      scheduleMaintenance();
    }
  });
  server.on("listening", () => {
    publicBase = "http://127.0.0.1:" + server.address().port;
  });
  server.control = {
    "POST /drain": async () => {
      if (activeRequests || busy() || maintenance || changingSettings || initializing || uncertainLoad || resourceAction)
        throw new RequestError(409, "Active requests; wait for them to finish");
      draining = true;
      return { draining };
    },
    "POST /resume": async () => {
      draining = false;
      queue.wake();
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
        memory: await readBudget(),
        residents: lastResidents.map(row => {
          const id = modelKey(nameOf(row));
          const lease = leases.get(id);
          const info = kinds.get(id);
          return { ...row, device: executionDevice(row), role: info?.role ?? "llm", priority: info?.priority ?? 4,
            preferred: info?.protected ?? false, residentSince: lease?.since,
            idleSince: lease?.lastUsed, residency: info?.residency,
          };
        }),
        residencyFresh,
        activeRequests, phases: Object.fromEntries(phases), startupProblem,
        queue: queue.status(job => job.lane !== "autocomplete"),
        autocompleteQueue: queue.status(job => job.lane === "autocomplete"),
        execution: executionStatus(),
        resources: { paused, pending: resourceAction, issue: resourceIssue },
        adaptive: store.get().workMode === "adaptive" ? { state: adaptive.state(), power: powerReading } : undefined,
        activity: history.slice(-120),
        settings: store.get(),
      };
    },
    "GET /models": async () => {
      const list = [];
      for (const tag of await inventory()) list.push(await describe(tag));
      return list.map(model => ({ ...model, ...modelMetrics(model),
        displayName: !store.get().models[modelKey(model.name)]?.displayName &&
          list.some(other => other.name !== model.name && other.displayName === model.displayName)
          ? model.name : model.displayName,
        aliases: list.filter(other =>
        other.name !== model.name && ((model.weight && model.weight === other.weight) ||
        (model.digest && model.digest === other.digest) || model.parent === other.name ||
        other.parent === model.name)).map(other => other.name) }));
    },
    "POST /settings": async (body) => {
      if (activeRequests || busy() || draining || maintenance || initializing || changingSettings || uncertainLoad)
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
        await withResources(() => reconcileMains());
        scheduleMaintenance(75);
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
      return modelAction(model, action);
    },
    "POST /clear": async () => {
      journal?.clear();
      history.length = 0;
      metrics.clear();
      return { cleared: true };
    },
    "GET /defaults": async () => defaults(),
    "POST /performance": async ({ model = "", hours = 24, kind = "" }) => {
      if (typeof model !== "string" || model.length > 256 || ![1, 24, 168].includes(hours))
        throw new RequestError(400, "Invalid performance filter");
      return metrics.query(model, hours * 60 * 60_000, kind);
    },
    "POST /resources": async ({ action }) => {
      if (draining || closed) throw new RequestError(409, "Service is preparing to stop");
      if (action === "pause") paused = true;
      else if (action === "resume") { paused = false; preloadBlocked = false; resourceIssue = undefined; }
      else if (["release-support", "completion-only"].includes(action)) {
        resourceAction = action;
        preloadBlocked = true;
        resourceIssue = undefined;
      } else throw new RequestError(400, "Invalid resource action");
      scheduleMaintenance(25);
      return { paused, pending: resourceAction };
    },
    "POST /caller": async ({ app, revoke }) => {
      if (!callers) throw new RequestError(503, "Caller registration unavailable");
      if (revoke === true) { callers.remove(app); return { revoked: true }; }
      return { token: callers.create(app) };
    },
    "GET /diagnostics": async () => {
      const active = [...assignments];
      const waiting = queue.waiting();
      const now = clock();
      return {
        schema: 1, backend: lastConnection, backendVersion: startup.version(), execution: parallelMode(),
        pressure: budget.pressure, recovering: budget.recovering ?? false,
        active: active.length, waiting: waiting.length,
        oldestActiveSeconds: Math.max(0, ...active.map(task => Math.floor((now - task.job.at) / 1000))),
        oldestWaitingSeconds: Math.max(0, ...waiting.map(job => Math.floor((now - job.at) / 1000))),
        modelIssue: uncertainLoad ? "load-unconfirmed" : startupProblem,
        recentFailures: failures,
        counts: Object.fromEntries(["llm", "autocomplete", "embedding", "reranker", "auxiliary"]
          .map(lane => [lane, active.filter(task => task.job.lane === lane).length])),
      };
    },
  };
  async function modelAction(model, action, preload = false) {
    const body = { model, stream: false };
    if (action === "unload") body.keep_alive = 0;
    let route = "/api/generate";
    if (action === "load" && await supportingEndpoint(model)) {
      route = "/api/embed";
      body.input = [];
    }
    const response = await fetch(publicBase + route, {
      method: "POST",
      headers: { "content-type": "application/json", "x-residency-local": localModelToken,
        ...(preload ? { "x-residency-preload": "1" } : {}) },
      body: JSON.stringify(body),
    });
    const out = await response.json();
    if (!response.ok) throw new RequestError(response.status, out.error);
    if (action === "load" && !(await snapshot()).some(row => isSame(row, kinds.get(modelKey(model)) ?? { name: model })))
      throw new RequestError(409, "Model did not remain resident");
    return { done: out.done };
  }
  function executionStatus() {
    const active = [...assignments];
    return {
      mode: parallelMode(), active: active.filter(task => task.at !== undefined).length,
      waiting: queue.waiting().length, reservedBytes: active.reduce((sum, task) => sum + task.reserved, 0),
      tasks: [
        ...active.map(task => ({ id: task.job.requestId, model: task.job.currentModel.name,
          operation: task.job.lane === "autocomplete" ? "completion" : task.job.operation,
          state: phases.get(task.job.model) ?? (task.at === undefined ? "preparing" : "running") })),
        ...queue.waiting().map(job => ({ id: job.requestId, model: job.currentModel.name, operation: job.operation,
          state: "waiting", reason: job.waitReason })),
      ],
    };
  }
  function modelMetrics(model) {
    const backend = backendProfile();
    const latest = profiles.latest(model, backend);
    let forecast;
    try {
      forecast = predictedMemory(model, { context: latest?.context ?? 0, observed: latest?.highWater,
        samples: latest?.samples, defaultContext: backendConfig.context || (backendConfig.managed ? 262144 : 0),
        parallel: backendConfig.parallel || 1 });
    } catch { /* The UI displays unknown values explicitly. */ }
    const cfg = store.get();
    const pin = cfg.autocomplete && kinds.get(modelKey(cfg.autocomplete));
    const needsPin = pin?.protected && !model.protected && !lastResidents.some(row => isSame(row, pin));
    let pinReserve = 0;
    try { if (needsPin) pinReserve = estimateMemory(pin, { defaultContext: backendConfig.context }); }
    catch { pinReserve = 8 * GiB; }
    const reservations = [...assignments].reduce((sum, task) => sum + task.reserved, 0);
    const headroom = Math.max(0, budget.available - cfg.reserveGiB * GiB - pinReserve - reservations);
    const normal = budget.pressure === "normal" && !budget.recovering && !budget.paging;
    const recommendation = budget.pressure === "unknown" ? undefined : {
      context: normal ? safeContextLength(model, headroom, {
        defaultContext: backendConfig.context, parallel: backendConfig.parallel || 1,
      }) : 0,
      warning: !normal || Boolean(forecast && forecast.peak > headroom),
      releasable: evictionOrder(lastResidents.flatMap(row => {
        const info = kinds.get(modelKey(nameOf(row)));
        if (!info || info.protected || inUse(row) || isSame(row, model)) return [];
        return [{ name: nameOf(row), role: info.role, priority: info.priority,
          preferred: ["prefer", "always"].includes(info.residency), lastUsed: leases.get(modelKey(nameOf(row)))?.lastUsed ?? 0 }];
      })).slice(0, 2).map(entry => entry.name),
    };
    const contexts = [4096, 8192, 32768, 65536, 131072, 262144].flatMap(context => {
      if (model.contextLength && context > model.contextLength) return [];
      try {
        const estimate = predictedMemory(model, { context, parallel: backendConfig.parallel || 1 });
        return [{ ...estimate, fits: normal && estimate.peak <= headroom }];
      } catch { return []; }
    });
    return { forecast, recommendation, contexts, profile: latest ? {
      loadMs: latest.loadMs, lastUsed: latest.lastUsed, context: latest.context,
      hostDelta: latest.hostDelta, failures: latest.failures, errorBytes: latest.errorBytes,
    } : undefined };
  }
  async function supportingEndpoint(name) {
    const tag = (await inventory()).find(t => modelKey(t.name) === modelKey(name));
    if (!tag) return false;
    const caps = (await describe(tag)).capabilities;
    return !caps.includes("completion") && caps.some(cap => ["embedding", "rerank", "reranker", "ranking"].includes(cap));
  }
  async function releaseSelected(name) {
    return withResources(async () => {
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
      if (!paused && !resourceAction) await modelAction(tag.name, "load");
    }
    startupProblem = null;
  }
  async function runResourceAction() {
    if (!resourceAction || assignments.size || queue.waiting().length || requestBodies || uncertainLoad) return;
    const action = resourceAction;
    try {
      const entries = await runningDetails(await snapshot(), await inventory());
      const victims = entries.filter(entry => !entry.protected &&
        (action === "completion-only" || !entry.preferred) && !inUse(entry.row));
      await unload(victims.map(entry => entry.name), AbortSignal.timeout(unloadTimeout + 5000), undefined, action);
    } catch {
      resourceIssue = "resource-release-failed";
      event("error", { reason: resourceIssue });
    } finally {
      if (resourceAction === action) resourceAction = undefined;
    }
  }

  async function choosePreload(entries, cfg, state, host) {
    const now = clock();
    if (!cfg.preload || cfg.workMode !== "adaptive" || !state?.apps?.length || !state.running ||
        state.changed === preloadChange || now - state.changed > 120_000 || now < preloadAt ||
        busy() || activeRequests || paused || resourceAction || preloadBlocked ||
        host.pressure !== "normal" || host.recovering || adaptive.state() === "eco" ||
        powerReading?.source !== "ac" || !["nominal", "fair"].includes(powerReading.thermal)) return;
    preloadChange = state.changed;
    const historical = profiles.recent(backendProfile()).filter(profile =>
      state.apps.includes(profile.lastClient) && now - profile.lastClientAt <= 24 * 60 * 60_000 &&
      now - (profile.lastPreloadAt ?? 0) >= 10 * 60_000 && profile.useScore >= 2 && (profile.loadMs ?? 0) >= 750);
    if (!historical.length) return;
    const tags = await inventory();
    for (const profile of historical) {
      const tag = tags.find(tag => tag.name === profile.name && tag.digest === profile.digest);
      if (!tag) continue;
      const model = await describe(tag);
      if (model.protected || !cfg.groups[model.group] || entries.some(entry => isSame(entry.row, model)) ||
          (model.role === "llm" && entries.some(entry => entry.role === "llm"))) continue;
      preloadAt = now + 5 * 60_000;
      return model.name;
    }
  }
  server.initialize = async () => {
    if (initializing) return;
    initializing = true;
    try {
      await waitBackend(AbortSignal.timeout(22_000));
      await withResources(async () => {
        await confirmInterruptedLoad();
        if (!uncertainLoad) await reconcileMains();
      });
      if (uncertainLoad) {
        startupProblem = "load-unconfirmed";
        return;
      }
      if (store.get().autocomplete && (await readBudget()).pressure === "normal") await warmCompletion();
      startupProblem = null;
    } catch {
      startupProblem = "initialization";
      event("error", { reason: "Could not initialize configured models" });
    } finally {
      initializing = false;
      queue.wake();
      scheduleMaintenance(150);
    }
  };
  async function releaseOwned() {
    const names = (await residents()).filter(name => leases.has(modelKey(name)));
    await unload(names, undefined, undefined, "service-stop");
  }
  server.control["POST /release-idle"] = async () => {
    if (!draining || activeRequests || busy() || maintenance) throw new RequestError(409, "Wait for active requests");
    await withResources(releaseOwned);
    return { released: true };
  };

  let maintenanceTimer, maintenanceAt = Infinity, lastMaintenanceError = -Infinity;
  let stopObservation;
  try { stopObservation = subscribeMemory?.(() => scheduleMaintenance(30)); }
  catch { /* Adaptive polling is sufficient when native events are unavailable. */ }

  function scheduleMaintenance(soon = Infinity) {
    if (closed) return;
    const now = clock();
    const constrained = warned || budget.paging || budget.recovering;
    const active = assignments.size > 0;
    const interval = uncertainLoad ? 2000 : allocation ? (stopObservation ? 750 : 2500) :
      constrained ? 2000 : active ? (stopObservation ? 12_000 : 4000) : maintenanceInterval;
    let next = now + Math.min(soon, interval);
    if (!allocation && !maintenance && !draining && !initializing && !changingSettings && !changesInFlight) {
      const config = store.get();
      for (const [id, lease] of leases) {
        const seconds = currentIdleSeconds(kinds.get(id), config);
        const row = lastResidents.find(entry => modelKey(nameOf(entry)) === id);
        if (seconds >= 0 && row && !inUse(row)) next = Math.min(next, lease.lastUsed + seconds * 1000);
      }
      for (const until of cooledUntil.values()) if (until > now) next = Math.min(next, until);
    }
    next = Math.max(next, now + 25, lastMaintenanceError + 2500);
    if (next >= maintenanceAt && maintenanceTimer) return;
    clearTimeout(maintenanceTimer);
    maintenanceAt = next;
    maintenanceTimer = setTimeout(() => {
      maintenanceAt = Infinity;
      maintenanceTimer = undefined;
      maintainSafely();
    }, next - now);
    maintenanceTimer.unref();
  }

  server.maintain = async () => {
    if (closed || draining || maintenance || initializing || changingSettings || changesInFlight) return;
    maintenance = true;
    let warm = false, preloadModel;
    try {
      await withResources(async () => {
        if (draining || closed || initializing || changingSettings || changesInFlight) return;
        const state = demandState?.();
        noticeWake(state?.wakeAt);
        if (!resourceAction && !activeRequests && !busy() && state && !state.running &&
            clock() - Math.max(lastUse, state.changed) >= idleDebounce && !uncertainLoad) {
          let resume;
          idleRelease = new Promise(resolve => { resume = resolve; });
          try {
            if (leases.size || lastResidents.length) await releaseOwned();
            const latest = demandState();
            if (latest && !latest.running && !activeRequests && clock() - latest.changed >= idleDebounce)
              onIdle?.();
          } finally {
            idleRelease = undefined;
            resume();
          }
          return;
        }

        const cfg = store.get();
        const now = clock();
        for (const [id, until] of cooledUntil) if (until <= now) cooledUntil.delete(id);
        if (!leases.size && !allocation && !uncertainLoad && !wakeCheck && !cfg.autocomplete && !startupProblem && !warned &&
            !resourceAction && !(cfg.preload && state?.apps?.length) && !metrics.dueMemory()) return;
        let host = await readBudget();
        if (wakeCheck) {
          await waitBackend(AbortSignal.timeout(22_000));
          await snapshot(undefined, 1500);
          wakeCheck = false;
        }
        if (allocation) {
          // Never race Ollama's one pending runner allocation. Peak samples
          // still run while it loads, and existing warm streams remain independent.
          if (Number.isFinite(host.used)) allocation.hostPeak = Math.max(allocation.hostPeak ?? 0, host.used);
          try { await allocation.observe?.(); } catch { /* Keep the reservation until a verified reading. */ }
          return;
        }
        if (uncertainLoad) {
          // Readiness probes can establish that a backend disappeared and
          // returned. Until then an unconfirmed cold allocation keeps its fence.
          if (!startup.version()) await waitBackend(AbortSignal.timeout(22_000));
          await confirmInterruptedLoad();
          return;
        }
        await runResourceAction();
        const running = await snapshot(undefined, 1500);
        const entries = await runningDetails(running, await inventory());
        const available = entries.filter(entry => !inUse(entry.row));
        const expired = available.filter(entry => {
          const seconds = currentIdleSeconds(entry.model, cfg);
          return seconds >= 0 && now - entry.lastUsed >= seconds * 1000;
        });
        const immediate = expired.filter(entry => currentIdleSeconds(entry.model, cfg) === 0);
        await unload(immediate.map(entry => entry.name), undefined, undefined, "task-complete");
        await unload(expired.filter(entry => !immediate.includes(entry)).map(entry => entry.name),
          undefined, undefined, "idle-timeout");
        if (expired.length) host = await readBudget(true);
        if (host.pressure === "unknown") return;
        if (host.pressure === "normal" && ["warning", "critical"].includes(host.graphics?.pressure)) {
          // Release one idle GPU runner per fresh sample. A busy card does
          // not justify releasing CPU runners or an unrelated protected pin.
          const affected = available.filter(entry => entry.row.size_vram > 0 &&
            !expired.includes(entry) && (!entry.protected || host.graphics.pressure === "critical"));
          if (affected.length && now >= pressureReleaseAt) {
            await unload([evictionOrder(affected)[0].name], undefined, undefined, "graphics-pressure");
            pressureReleaseAt = now + 15000;
          }
          return;
        }
        if (host.pressure !== "normal" || host.paging || host.available < cfg.reserveGiB * GiB) {
          const candidates = evictionOrder(available.filter(entry => !expired.includes(entry)));
          for (const entry of candidates) {
            const tight = host.pressure !== "normal" || host.paging || host.available < cfg.reserveGiB * GiB;
            if (!tight || host.pressure === "unknown") break;
            if (entry.protected && host.pressure !== "critical") break;
            if (host.pressure === "warning" && (entry.role === "llm" || clock() < pressureReleaseAt)) break;
            const reason = host.pressure === "normal" && !host.paging ? "memory-budget" : "memory-pressure";
            await unload([entry.name], undefined, undefined, reason);
            if (host.pressure === "warning") pressureReleaseAt = clock() + 2500;
            host = await readBudget(true);
          }
          return;
        }
        // Recovery holds and per-model cooldowns also apply to the protected pin.
        if (!paused && !resourceAction && !host.recovering && cfg.autocomplete && cfg.groups.autocomplete &&
            !entries.some(entry => entry.protected) &&
            now >= retryPinAt && now >= (cooledUntil.get(modelKey(cfg.autocomplete)) ?? 0)) {
          retryPinAt = now + 30_000;
          warm = true;
        }
        if (!warm) preloadModel = await choosePreload(entries, cfg, state, host);
        if (!warm) startupProblem = null;
      });
    } finally {
      maintenance = false;
      queue.wake();
      scheduleMaintenance();
    }
    if (warm) void warmCompletion().catch(() => {
      event("error", { reason: "completion-retry" });
    });
    if (preloadModel) void modelAction(preloadModel, "load", true).catch(() => {
      event("preload-skipped", { model: preloadModel });
    });
  };

  function maintainSafely() {
    maintainLogs?.();
    server.maintain().catch(() => {
      if (clock() - lastMaintenanceError > 30_000) event("error", { reason: "memory-check-failed" });
      lastMaintenanceError = clock();
      clearTimeout(maintenanceTimer);
      maintenanceTimer = undefined;
      maintenanceAt = Infinity;
      scheduleMaintenance();
    }).finally(() => scheduleMaintenance());
  }
  scheduleMaintenance();
  server.on("close", () => {
    closed = true;
    clearTimeout(maintenanceTimer);
    stopObservation?.();
  });
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (process.platform === "win32") throw new Error("Start the Windows manager to run its supervised gateway");
  const port = Number(process.env.RESIDENCY_PORT ?? 11434);
  const backend = Number(process.env.RESIDENCY_BACKEND_PORT ?? 11435);
  if (!Number.isInteger(port) || !Number.isInteger(backend) || port === backend)
    throw new Error("Invalid port configuration");
  const dir =
    process.env.RESIDENCY_HOME ??
    join(homedir(), "Library/Application Support/Ollama Residency Scheduler");
  const store = settingsStore(dir, process.env.RESIDENCY_AUTOCOMPLETE ?? defaults().autocomplete);
  const journal = activityLog(dir);
  const backendConfig = JSON.parse(process.env.RESIDENCY_BACKEND_CONFIG ?? "{}");
  const server = createScheduler({
    journal,
    backendConfig,
    profilePath: join(dir, "model-profiles.json"),
    loadGuard: allocationGuard(dir),
    callers: callerRegistry(dir),
    metricsPath: join(dir, "performance.json"),
    ...launchdOptions(dir, () => {
      server.close(() => process.exit(0));
      server.closeIdleConnections();
    }),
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
