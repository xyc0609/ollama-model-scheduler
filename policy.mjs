import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";

const execute = promisify(execFile);
export const GiB = 1024 ** 3;
export class PolicyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export function key(name) {
  const id = name
    .toLowerCase()
    .replace(/^registry\.ollama\.ai\//, "")
    .replace(/^library\//, "");
  return id.split("/").at(-1).includes(":") ? id : id + ":latest";
}

export const residencySeconds = { eco: 180, balanced: 900, performance: -1, adaptive: 900 };
export const defaultLoadTimeoutSeconds = 300;
const idleRules = { immediate: 0, "idle-3": 180, "idle-5": 300, "idle-15": 900, "idle-30": 1800 };
export const taskKinds = ["llm", "autocomplete", "embedding", "reranker", "auxiliary", "embedding-batch"];
export function validBundleID(value) {
  return typeof value === "string" && /^(?:[a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+$/u.test(value) && value.length <= 240;
}

export function idleSeconds(model, config, adaptiveSeconds) {
  if (model?.protected || model?.residency === "always") return -1;
  if (model?.residency === "custom") return config.models[key(model.name)].idleSeconds;
  return idleRules[model?.residency] ??
    (config.workMode === "adaptive" && adaptiveSeconds !== undefined ? adaptiveSeconds : residencySeconds[config.workMode]);
}

export function migrateSettings(value) {
  if (value.workMode !== undefined) return validate(value);
  // Map the previous custom duration to the closest supported finite policy.
  const workMode = value.idleSeconds <= 180 ? "eco" : "balanced";
  return validate({ ...defaults(), ...value, workMode, idleSeconds: residencySeconds[workMode] });
}

export function defaults() {
  return {
    maxResident: 2,
    reserveGiB: 8,
    workMode: "balanced",
    idleSeconds: 900,
    queueTimeoutSeconds: 180,
    autocomplete: "",
    groups: { llm: 1, autocomplete: 1, embedding: 1, reranker: 1, auxiliary: 1 },
    models: {},
  };
}
function bounded(value, min, max, field) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new PolicyError(400, `Invalid ${field} (expected ${min}–${max})`);
}
function record(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}
export function validate(config) {
  const optional = ["serial", "loadTimeoutSeconds", "inferenceTimeoutSeconds", "preload", "taskPriorities", "appPriorities"];
  if (!record(config) || Object.keys(config).some((k) => !optional.includes(k) && !Object.hasOwn(defaults(), k)))
    throw new PolicyError(400, "Unknown setting");
  // Keep the legacy field round-trippable for rollback. Admission is memory based.
  bounded(config.maxResident, 1, 2, "maxResident");
  bounded(config.reserveGiB, 1, 2048, "reserveGiB");
  if (!Object.hasOwn(residencySeconds, config.workMode))
    throw new PolicyError(400, "Unknown work mode");
  config.idleSeconds = residencySeconds[config.workMode];
  bounded(config.queueTimeoutSeconds, 1, 86400, "queueTimeoutSeconds");
  if (config.loadTimeoutSeconds !== undefined) bounded(config.loadTimeoutSeconds, 5, 3600, "loadTimeoutSeconds");
  if (config.inferenceTimeoutSeconds !== undefined) bounded(config.inferenceTimeoutSeconds, 0, 86400, "inferenceTimeoutSeconds");
  if (config.serial !== undefined && typeof config.serial !== "boolean")
    throw new PolicyError(400, "Invalid parallel execution setting");
  if (config.preload !== undefined && typeof config.preload !== "boolean")
    throw new PolicyError(400, "Invalid preloading setting");
  for (const [field, allowed] of [["taskPriorities", id => taskKinds.includes(id)], ["appPriorities", validBundleID]]) {
    if (config[field] === undefined) continue;
    if (!record(config[field]) || Object.keys(config[field]).length > 100) throw new PolicyError(400, "Invalid priorities");
    for (const [id, priority] of Object.entries(config[field])) {
      if (!allowed(id)) throw new PolicyError(400, "Invalid priority assignment");
      bounded(priority, 0, 9, "task priority");
    }
  }
  if (
    typeof config.autocomplete !== "string" ||
    config.autocomplete.length > 256
  )
    throw new PolicyError(400, "Choose a completion model");
  if (!record(config.groups) || !record(config.models))
    throw new PolicyError(400, "Invalid groups or models");
  for (const builtin of ["llm", "embedding", "autocomplete"])
    if (!Object.hasOwn(config.groups, builtin))
      throw new PolicyError(400, "Missing built-in group");
  for (const kind of ["reranker", "auxiliary"])
    if (!Object.hasOwn(config.groups, kind)) config.groups[kind] = 1;
  for (const [name, limit] of Object.entries(config.groups)) {
    if (!/^[\p{L}\p{N} _-]{1,40}$/u.test(name) || Object.hasOwn(Object.prototype, name))
      throw new PolicyError(400, "Invalid group");
    bounded(limit, 0, 1, "group limit");
  }
  for (const [id, rule] of Object.entries(config.models)) {
    if (
      !record(rule) ||
      id !== key(id) ||
      id.length > 256 ||
      Object.hasOwn(Object.prototype, id) ||
      Object.keys(rule).some((k) =>
        !["group", "pinned", "priority", "displayName", "purpose", "residency", "idleSeconds"].includes(k))
    )
      throw new PolicyError(400, "Invalid model rule");
    for (const field of ["displayName", "purpose"]) {
      if (rule[field] !== undefined && (typeof rule[field] !== "string" || rule[field].length > 120))
        throw new PolicyError(400, "Invalid model description");
    }
    if (rule.group !== undefined && !Object.hasOwn(config.groups, rule.group))
      throw new PolicyError(400, "Unknown model group");
    if (rule.priority !== undefined) bounded(rule.priority, 0, 9, "priority");
    if (rule.pinned !== undefined && typeof rule.pinned !== "boolean")
      throw new PolicyError(400, "Invalid pin");
    if (rule.residency !== undefined && !["global", "prefer", "always", "custom", ...Object.keys(idleRules)].includes(rule.residency))
      throw new PolicyError(400, "Invalid model residency rule");
    if (rule.residency === "custom" || rule.idleSeconds !== undefined)
      bounded(rule.idleSeconds, 1, 86400, "model idle seconds");
  }
  return config;
}

let nativeMemory;
if (process.platform === "darwin") {
  try { nativeMemory = createRequire(import.meta.url)("./memory-monitor.node"); } catch { /* Source checkout or older runtime. */ }
}
export function watchMemory(callback) {
  return nativeMemory?.watch(callback);
}
export function platformPower() {
  return nativeMemory?.power?.();
}

// Available is conservative admission headroom, distinct from the Home gauge.
let pendingMemory,
  lastMemory,
  sampledAt = 0;
export async function macMemory(fresh = false) {
  if (process.platform !== "darwin")
    throw new PolicyError(503, "Unsupported memory pressure provider");
  if (!fresh && lastMemory && Date.now() - sampledAt < 500) return lastMemory;
  if (!pendingMemory)
    pendingMemory = (async () => {
      const opts = { timeout: 3000, env: { PATH: "/usr/bin:/bin:/usr/sbin", LC_ALL: "C" } };
      const reading = nativeMemory?.sample();
      if (reading && Number.isFinite(reading.available) && reading.pressure !== "unknown") {
        sampledAt = Date.now();
        return (lastMemory = reading);
      }
      const [vm, pressure, swap] = await Promise.all([
        execute("/usr/bin/vm_stat", [], opts),
        execute("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], opts),
        execute("/usr/sbin/sysctl", ["-n", "vm.swapusage"], opts).catch(() => null),
      ]);
      const number = (regex) => Number(regex.exec(vm.stdout)?.[1]);
      const page = number(/page size of (\d+)/);
      const total = os.totalmem();
      const compressed = page * number(/Pages occupied by compressor:\s+(\d+)/);
      const used = page * (
        Math.max(0, number(/Anonymous pages:\s+(\d+)/) - number(/Pages purgeable:\s+(\d+)/)) +
        number(/Pages wired down:\s+(\d+)/)
      ) + compressed;
      const reclaimable = page * (number(/Pages free:\s+(\d+)/) + number(/Pages inactive:\s+(\d+)/));
      const available = Math.max(0, Math.min(reclaimable, total - used));
      const level = { 1: "normal", 2: "warning", 4: "critical" }[pressure.stdout.trim()];
      if (!Number.isFinite(available) || !level)
        throw new PolicyError(503, "Cannot measure system memory");
      sampledAt = Date.now();
      const usedSwap = /used\s*=\s*([\d.]+)([KMG])/i.exec(swap?.stdout ?? "");
      return (lastMemory = { total, used, available, pressure: level, compressed,
        swap: usedSwap ? Number(usedSwap[1]) * 1024 ** "KMG".indexOf(usedSwap[2].toUpperCase()) * 1024 : undefined });
    })().finally(() => {
      pendingMemory = undefined;
    });
  return pendingMemory;
}

export function classify(tag, show, config) {
  const id = key(tag.name),
    capabilities = show.capabilities ?? [],
    info = show.model_info ?? {};
  const override = config.models[id] ?? {};
  const bytes = Number(tag.size),
    parameters = Number(info["general.parameter_count"]);
  const small = bytes > 0 && bytes <= 12 * GiB && parameters > 0 && parameters <= 14e9;
  const completion = capabilities.includes("completion");
  const vector = capabilities.includes("embedding") && !completion;
  const ranking = capabilities.some(cap => ["rerank", "reranker", "ranking"].includes(cap)) && !completion;
  const reserved = id === key(config.autocomplete);
  let group = "llm";
  if (small && vector) group = "embedding";
  if (small && ranking) group = "reranker";
  if (small && completion && (capabilities.includes("insert") || reserved)) group = "autocomplete";
  group = override.group ?? group;
  if (group === "autocomplete" && (!small || !completion))
    throw new PolicyError(409, "Autocomplete requires a verified small completion model");
  const auxiliaryGroups = ["embedding", "reranker", "auxiliary", "autocomplete"];
  // Large or ambiguous metadata is always charged to the single main lane.
  const role = small && auxiliaryGroups.includes(group) ? group : "llm";
  const protectedModel = reserved && role === "autocomplete" && Boolean(config.groups.autocomplete);
  const architecture = info["general.architecture"];
  const n = (field) => {
    const value = Number(info[architecture + "." + field]);
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  const headSize = n("attention.head_count")
    ? n("embedding_length") / n("attention.head_count")
    : 0;
  const blocks = n("block_count");
  const layerHeads = info[architecture + ".attention.head_count_kv"];
  const splitHeads = Array.isArray(layerHeads) && layerHeads.length === blocks &&
    layerHeads.every(count => Number.isSafeInteger(count) && count >= 0 && count <= 65536);
  const kvHeads = splitHeads ? layerHeads.reduce((sum, count) => sum + count, 0) :
    blocks * n("attention.head_count_kv");
  const recurrentLayers = splitHeads ? layerHeads.filter(count => count === 0).length : 0;
  const recurrentBytes = recurrentLayers * 4 * (
    n("ssm.inner_size") * n("ssm.state_size") +
    n("ssm.conv_kernel") * (n("ssm.inner_size") + 2 * n("ssm.group_count") * n("ssm.state_size"))
  );
  return {
    name: tag.name,
    digest: tag.digest,
    bytes,
    parameters,
    group,
    role,
    format: tag.details?.format,
    attentionLayout: show.attentionLayout,
    servingContext: show.servingContext || n("context_length_serving") || undefined,
    residency: override.residency === "always" && role === "llm" ? "global" : override.residency ?? "global",
    protected: protectedModel,
    pinned: protectedModel,
    displayName: override.displayName?.trim() || tag.name.split(":")[0].replace(/[-_]+/g, " "),
    purpose: override.purpose?.trim() || "",
    parameterSize: tag.details?.parameter_size,
    quantization: tag.details?.quantization_level,
    contextLength: n("context_length") || undefined,
    weight: show.weight || undefined,
    parent: tag.details?.parent_model || show.parent || undefined,
    priority: override.priority ?? 4,
    capabilities,
    width: n("embedding_length"),
    blocks,
    kvHeads,
    recurrentBytes,
    keyLength: n("attention.key_length") || headSize,
    valueLength: n("attention.value_length") || headSize,
  };
}
// An upper bound for the backend's runner count, separate from memory admission.
export function runnerLimit(total = os.totalmem()) {
  return total <= 32 * GiB ? 4 : total <= 64 * GiB ? 6 : 8;
}

export function predictedMemory(model, { context = 0, operation, observed = 0, samples = 0,
  defaultContext = 0, parallel = 1, batch = 0 } = {}) {
  if (!(model.bytes > 0)) throw new PolicyError(503, "Model size unavailable");
  const tokens = Math.min(context || model.servingContext || defaultContext || 32768, model.contextLength || Infinity);
  const headWidth = (model.kvHeads || 0) * ((model.keyLength || 0) + (model.valueLength || 0));
  const vectorWork = ["embedding", "reranker"].includes(operation ?? model.role);
  const layout = model.attentionLayout;
  const contextBytes = layout
    ? (tokens * layout.fullWidth + Math.min(tokens, layout.window) * layout.slidingWidth) * 2 +
      layout.linear * (GiB / 32)
    : tokens * (headWidth || (model.blocks || 0) * 2 * (model.width || 0)) * 2 + (model.recurrentBytes || 0);
  const kv = vectorWork ? 0 : Math.max(1, parallel) * contextBytes;
  if (!kv && tokens > 8192 && !observed && !vectorWork)
    throw new PolicyError(503, "Insufficient metadata for this context length");
  const base = model.bytes * 1.08 + Math.max(kv, model.bytes * 0.08, GiB / 4);
  // Only an exact model, runner configuration and context profile is eligible
  // to calibrate this estimate. Never budget below the measured runner.
  const runtime = Math.max(samples >= 3 ? base * 0.9 : base, observed * (samples >= 3 ? 1.06 : 1.12));
  const transient = Math.max(GiB / 4, runtime * 0.06, batch * (model.width || 0) * 16);
  const peak = runtime + transient;
  if (!Number.isSafeInteger(Math.ceil(peak))) throw new PolicyError(503, "Cannot verify memory estimate");
  return { runtime: Math.ceil(runtime), peak: Math.ceil(peak), context: tokens };
}

export function estimateMemory(model, options = {}) {
  if (options.resident && !options.reload &&
      (!options.context || options.context <= (options.resident.context_length ?? 0))) return 0;
  // A reload may overlap the old allocation. Do not credit that allocation
  // until the scheduler explicitly removes it and remeasures headroom.
  return predictedMemory(model, options).peak;
}

export function safeContextLength(model, available, options = {}) {
  if (!Number.isFinite(available) || available <= 0) return 0;
  let low = 0, high = Math.min(model.contextLength || options.defaultContext || 262144, 1_048_576);
  while (low < high) {
    const context = Math.floor((low + high + 1) / 2);
    let fits = false;
    try { fits = predictedMemory(model, { ...options, context }).peak <= available; }
    catch { /* Missing metadata cannot authorize a larger context. */ }
    if (fits) low = context;
    else high = context - 1;
  }
  return low;
}

export function admit(model, host, config, options = {}) {
  const extra = estimateMemory(model, options);
  if (extra === 0) return;
  if (host.pressure !== "normal")
    throw new PolicyError(503, `System memory pressure: ${host.pressure}`);
  const need = extra + config.reserveGiB * GiB + (options.reservedBytes ?? 0);
  if (!Number.isFinite(need) || !Number.isFinite(host.available))
    throw new PolicyError(503, "Cannot verify memory budget");
  if (need > host.available)
    throw new PolicyError(
      507,
      `Insufficient memory: estimated ${(need / 1e9).toFixed(1)} GB including reserve, ${(host.available / 1e9).toFixed(1)} GB available`,
    );
}

export function evictionOrder(rows) {
  const order = { auxiliary: 0, autocomplete: 0, embedding: 1, reranker: 1, llm: 2 };
  const tier = entry => entry.protected ? 3 : (order[entry.role] ?? 2);
  return [...rows].sort((a, b) =>
    tier(a) - tier(b) || Number(Boolean(a.preferred)) - Number(Boolean(b.preferred)) ||
    a.priority - b.priority || a.lastUsed - b.lastUsed);
}
