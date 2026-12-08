import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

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

export const residencySeconds = { eco: 180, balanced: 900, performance: -1 };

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
    groups: { llm: 1, autocomplete: 1, embedding: 1 },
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
  if (!record(config) || Object.keys(config).some((k) => !Object.hasOwn(defaults(), k)))
    throw new PolicyError(400, "Unknown setting");
  bounded(config.maxResident, 1, 2, "maxResident");
  bounded(config.reserveGiB, 1, 2048, "reserveGiB");
  if (!Object.hasOwn(residencySeconds, config.workMode))
    throw new PolicyError(400, "Unknown work mode");
  config.idleSeconds = residencySeconds[config.workMode];
  bounded(config.queueTimeoutSeconds, 1, 86400, "queueTimeoutSeconds");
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
      Object.keys(rule).some((k) => !["group", "pinned", "priority", "displayName", "purpose"].includes(k))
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
  }
  return config;
}

// Read only on demand. Free + inactive is an admission estimate, not physical footprint.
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
      const [vm, pressure] = await Promise.all([
        execute("/usr/bin/vm_stat", [], opts),
        execute("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], opts),
      ]);
      const number = (regex) => Number(regex.exec(vm.stdout)?.[1]);
      const page = number(/page size of (\d+)/);
      const available = page * (number(/Pages free:\s+(\d+)/) + number(/Pages inactive:\s+(\d+)/));
      const level = { 1: "normal", 2: "warning", 4: "critical" }[pressure.stdout.trim()];
      if (!Number.isFinite(available) || !level)
        throw new PolicyError(503, "Cannot measure system memory");
      sampledAt = Date.now();
      return (lastMemory = { total: os.totalmem(), available, pressure: level });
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
  const reserved = id === key(config.autocomplete);
  let group = capabilities.includes("embedding") && !completion ? "embedding" : "llm";
  if (small && completion && (capabilities.includes("insert") || reserved)) group = "autocomplete";
  group = override.group ?? group;
  if (group === "autocomplete" && (!small || !completion))
    throw new PolicyError(409, "Autocomplete requires a verified small completion model");
  // Only the selected model gets a dedicated lane. Other insert-capable models share the exclusive lane.
  const protectedModel = reserved && group === "autocomplete";
  const architecture = info["general.architecture"];
  const n = (field) => {
    const value = Number(info[architecture + "." + field]);
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  const headSize = n("attention.head_count")
    ? n("embedding_length") / n("attention.head_count")
    : 0;
  return {
    name: tag.name,
    digest: tag.digest,
    bytes,
    parameters,
    group,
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
    blocks: n("block_count"),
    heads: n("attention.head_count_kv"),
    keyLength: n("attention.key_length") || headSize,
    valueLength: n("attention.value_length") || headSize,
  };
}
export function admit(
  model,
  host,
  config,
  { context = 0, resident, observed = 0, reservedBytes = 0 } = {},
) {
  if (resident && (!context || context <= (resident.context_length ?? 0))) return;
  if (host.pressure !== "normal")
    throw new PolicyError(503, `System memory pressure: ${host.pressure}`);
  if (!(model.bytes > 0)) throw new PolicyError(503, "Model size unavailable");
  const tokens = context || 8192;
  const headWidth = model.heads * (model.keyLength + model.valueLength);
  const kv = tokens * model.blocks * (headWidth || 2 * model.width) * 2;
  if (!kv && context > 8192 && !observed)
    throw new PolicyError(503, "Insufficient metadata for this context length");
  const estimate = Math.max(
    observed,
    model.bytes * 1.1 + Math.max(kv, model.bytes * 0.1, 256 * 1024 ** 2),
  );
  const need =
    Math.max(0, estimate - (resident?.size ?? 0)) + config.reserveGiB * GiB + reservedBytes;
  if (!Number.isFinite(need) || !Number.isFinite(host.available))
    throw new PolicyError(503, "Cannot verify memory budget");
  if (need > host.available)
    throw new PolicyError(
      507,
      `Insufficient memory: estimated ${(need / GiB).toFixed(1)} GiB including reserve, ${(host.available / GiB).toFixed(1)} GiB available`,
    );
}
