#!/usr/bin/env node
// Per-user launchd installation and rollback of previous services.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readSync,
  writeFileSync,
  copyFileSync,
  mkdirSync,
  unlinkSync,
  renameSync,
  chmodSync,
  constants,
} from "node:fs";
import { defaults, migrateSettings, runnerLimit } from "./policy.mjs";
import { settingsStore, rotatePrivateBackups } from "./control.mjs";
import { performanceStore } from "./telemetry.mjs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const src = dirname(fileURLToPath(import.meta.url));
const test = process.env.ORS_TEST_PROFILE ?? "";
if (test && !/^test-[a-z0-9-]{1,30}$/.test(test)) throw Error("Invalid test profile");
const name = "Ollama Residency Manager" + (test ? " " + test : "");
const root = join(homedir(), "Library/Application Support", name);
const agents = join(homedir(), "Library/LaunchAgents");
const label = "org.ollama-residency.manager" + (test ? "." + test : "");
const domain = "gui/" + process.getuid();
const statePath = join(root, "installation.json");
const serviceVersion = 7;
const legacy = "com.xyc.ollama-residency.";
const ollamaApp = "/Applications/Ollama.app",
  ollama = ollamaApp + "/Contents/Resources/ollama";
const file = (l) => join(agents, l + ".plist");
const jobPath = j => j.path ?? file(j.id);
const jobRunning = id => {
  const info = spawnSync("/bin/launchctl", ["print", domain + "/" + id], {encoding: "utf8"});
  return info.status === 0 && /^\s*pid = \d+$/m.test(info.stdout);
};
const control = path => run("/usr/bin/curl", ["-fsS", "--max-time", "65", "-X", "POST",
  "--unix-socket", join(root, "control.sock"), "http://localhost/" + path]);
const drain = () => {
  try { control("drain"); } catch { throw Error("Wait for active requests or backend recovery"); }
};
const modes = ["login", "demand", "manual"];
function choice(mode, ids) {
  if (!modes.includes(mode) || !Array.isArray(ids) || ids.length > 100 ||
      ids.some(id => typeof id !== "string" || !/^[a-zA-Z0-9.-]{1,240}$/.test(id)))
    throw Error("Invalid startup settings");
  return { mode, apps: [...new Set(ids)] };
}
function configEnvelope(settings, apps) {
  return { schema: 1, settings, associatedApps: choice("demand", apps).apps };
}
function validateEnvelope(input) {
  if (Buffer.byteLength(input) > 65536) throw Error("Configuration file exceeds 64 KiB");
  const value = JSON.parse(input);
  if (!value || value.schema !== 1 || Object.keys(value).some(key =>
    !["schema", "settings", "associatedApps"].includes(key)))
    throw Error("Unsupported configuration file");
  return configEnvelope(migrateSettings(value.settings), value.associatedApps);
}
function readConfigInput() {
  const input = Buffer.alloc(65537);
  let length = 0;
  while (length < input.length) {
    const count = readSync(0, input, length, input.length - length, null);
    if (!count) break;
    length += count;
  }
  if (length > 65536) throw Error("Configuration file exceeds 64 KiB");
  return input.toString("utf8", 0, length);
}
const run = (bin, args, options = {}) =>
  execFileSync(bin, args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...options }).trim();
const launch = (...args) => run("/bin/launchctl", args);
const live = (l) =>
  spawnSync("/bin/launchctl", ["print", domain + "/" + l], { stdio: "ignore" }).status === 0;
const hash = (b) => createHash("sha256").update(b).digest("hex");
const plist = (f) => JSON.parse(run("/usr/bin/plutil", ["-convert", "json", "-o", "-", f]));
function installHelper(name, build) {
  const helpers = join(root, "Helpers");
  mkdirSync(helpers, { recursive: true, mode: 0o700 });
  const destination = join(helpers, name);
  const bundled = join(src, "../Helpers", name);
  const temporary = join(helpers, "." + name + "-" + randomUUID());
  try {
    if (existsSync(bundled)) copyFileSync(bundled, temporary, constants.COPYFILE_EXCL);
    else build(temporary);
    if (existsSync(destination) && readFileSync(destination).equals(readFileSync(temporary)))
      return destination;
    chmodSync(temporary, 0o700);
    renameSync(temporary, destination);
    return destination;
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}
const atomic = (path, obj) => {
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
};
function rollbackFile(path, bytes) {
  if (bytes === undefined) {
    if (existsSync(path)) unlinkSync(path);
    return;
  }
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}
function port(arg, def) {
  const p = Number(arg ?? def);
  if (!Number.isInteger(p) || p < 1024 || p > 65535) throw Error("Invalid non-privileged port");
  return p;
}
function listeners(p) {
  const v = spawnSync("/usr/sbin/lsof", ["-nP", "-t", "-iTCP:" + p, "-sTCP:LISTEN"], {
    encoding: "utf8",
  });
  if (v.status !== 0 && (v.status !== 1 || v.stderr.trim()))
    throw Error("Cannot verify port ownership");
  return [...new Set(v.stdout.trim().split(/\s+/).filter(Boolean))];
}
// The official GUI can start an empty duplicate in the short interval between
// two launchd jobs on the default port. Reclaim only that verified idle child.
function competingChild(p) {
  if (test || p !== 11434) return null;
  const owners = listeners(p);
  if (owners.length !== 1) return null;
  const pid = owners[0];
  if (run("/bin/ps", ["-p",pid,"-o","comm="]) !== ollama) return null;
  const parent = run("/bin/ps",["-p",pid,"-o","ppid="]);
  return run("/bin/ps",["-p",parent,"-o","comm="]) === ollamaApp + "/Contents/MacOS/Ollama" ? Number(pid) : null;
}
async function portReleased(p) {
  return new Promise(resolve => {
    const connection = connect(p, "127.0.0.1");
    connection.once("error", e => resolve(e.code === "ECONNREFUSED"));
    connection.once("connect", () => { connection.destroy(); resolve(false); });
  });
}
async function bootstrapGateway(id, path, p, previous) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const duplicate = previous === "legacy" ? competingChild(p) : null;
    if (duplicate) {
      const result = JSON.parse(run("/usr/bin/curl", ["-fsS","--max-time","2","-H","Connection: close",
        "http://127.0.0.1:"+p+"/api/ps"]));
      const activity = spawnSync("/usr/sbin/lsof",["-nP","-a","-p",String(duplicate),"-iTCP","-sTCP:ESTABLISHED"],{encoding:"utf8"});
      if (!Array.isArray(result.models) || result.models.length || activity.status !== 1 || activity.stderr.trim() ||
          /partial-|\/models\/blobs\//.test(run("/usr/sbin/lsof",["-p",String(duplicate)])))
        throw Error("Competing Ollama service has active work; wait for it to finish");
      if (live(id)) launch("bootout",domain+"/"+id);
      if (competingChild(p) !== duplicate) continue;
      process.kill(duplicate,"SIGTERM");
      const until = Date.now() + 2000;
      while (!(await portReleased(p)) && Date.now() < until) await delay(5);
    }
    try { if (!live(id)) launch("bootstrap",domain,path); }
    catch (error) {
      if (previous !== "legacy" || !competingChild(p)) throw error;
      continue;
    }
    if (previous !== "legacy" || !competingChild(p)) return;
  }
  throw Error("Could not reserve the proxy port");
}
async function waitHealth(p, managed, reclaim) {
  const until = Date.now() + 75000;
  while (Date.now() < until) {
    let conflict = false;
    try {
      const r = await fetch("http://127.0.0.1:" + p + "/api/version", {
        signal: AbortSignal.timeout(750), headers: {connection:"close"},
      });
      if (
        r.ok &&
        (!managed || r.headers.get("x-ollama-residency") === "1") &&
        (await r.json()).version
      )
        return;
      conflict = managed && r.ok && r.headers.get("x-ollama-residency") !== "1";
      await r.body?.cancel();
    } catch {}
    if (conflict && reclaim) await reclaim();
    await delay(250);
  }
  throw Error("Service health check failed on port " + p);
}
const vendorLogin = "com.ollama.ollama";
function competingLogin(publicPort) {
  if (test || publicPort!==11434) return false;
  const info = spawnSync("/bin/launchctl",["print",domain+"/"+vendorLogin],{encoding:"utf8"});
  if (info.status!==0 || !info.stdout.includes("parent bundle identifier = com.electron.ollama") ||
      !info.stdout.includes("Contents/Frameworks/Squirrel.framework/Versions/A/Squirrel")) return false;
  return !launch("print-disabled",domain).includes('"'+vendorLogin+'" => disabled');
}
function formatJob(id, args, env, options = {}) {
  const log = join(root, id + ".log");
  return (
    run("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "--", "-"], {
      input: JSON.stringify({
        Label: id,
        ProgramArguments: args,
        EnvironmentVariables: env,
        ...(env.RESIDENCY_PORT && args[0] !== process.execPath ? {Sockets:{Gateway:{SockFamily:"IPv4",SockType:"stream",SockNodeName:"127.0.0.1",SockServiceName:Number(env.RESIDENCY_PORT)}}}:{}),
        RunAtLoad: true,
        KeepAlive: true,
        ...options,
        ThrottleInterval: 5,
        WorkingDirectory: root,
        StandardOutPath: log,
        StandardErrorPath: log,
      }),
    }) + "\n"
  );
}
function safeRemoveJob(j) {
  if (existsSync(jobPath(j)) && hash(readFileSync(jobPath(j))) !== j.hash)
    throw Error("Changed LaunchAgent; restore requires review: " + j.id);
  if (live(j.id)) launch("bootout", domain + "/" + j.id);
  if (existsSync(jobPath(j))) unlinkSync(jobPath(j));
}
function restoreLegacyBackend(backup, expected) {
  const saved = join(backup, "backend.plist");
  const original = readFileSync(saved);
  if (hash(original) !== expected) throw Error("Ollama backend backup checksum mismatch");
  const path = file(legacy + "backend");
  if (!existsSync(path)) copyFileSync(saved, path, constants.COPYFILE_EXCL);
  if (hash(readFileSync(path)) !== expected) throw Error("Existing Ollama backend plist conflicts with backup");
  if (!live(legacy + "backend")) launch("bootstrap", domain, path);
}

async function restore(s) {
  for (const j of s.jobs) {
    if (existsSync(jobPath(j)) && hash(readFileSync(jobPath(j))) !== j.hash)
      throw Error("Changed LaunchAgent; restore requires review: " + j.id);
  }
  if (s.previous === "legacy" && hash(readFileSync(join(s.backup, "gateway.plist"))) !== s.legacyHash)
    throw Error("Backup checksum mismatch");
  if (s.legacyBackendHash && hash(readFileSync(join(s.backup, "backend.plist"))) !== s.legacyBackendHash)
    throw Error("Ollama backend backup checksum mismatch");
  for (const j of [...s.jobs].reverse()) safeRemoveJob(j);
  if (s.previous === "legacy") {
    if (s.legacyBackendHash) restoreLegacyBackend(s.backup, s.legacyBackendHash);
    const f = file(legacy + "gateway");
    const original = readFileSync(join(s.backup, "gateway.plist"));
    if (hash(original) !== s.legacyHash) throw Error("Backup checksum mismatch");
    if (!existsSync(f)) copyFileSync(join(s.backup, "gateway.plist"), f, constants.COPYFILE_EXCL);
    if (hash(readFileSync(f)) !== s.legacyHash)
      throw Error("Existing gateway plist conflicts with backup");
    await bootstrapGateway(legacy + "gateway", f, s.port, "legacy");
    await waitHealth(s.port, true, () => bootstrapGateway(legacy + "gateway", f, s.port, "legacy"));
  } else if (s.previous === "app") {
    run("/usr/bin/open", ["-gj", "-a", ollamaApp]);
    await waitHealth(s.port, false);
  }
  if (s.vendorLoginHeld) launch("enable",domain+"/"+vendorLogin);
  if (existsSync(statePath)) unlinkSync(statePath);
}
async function install(p, b, startup = choice("login", []), startManual = true, prior = null) {
  if (!prior && existsSync(statePath))
    throw Error("Already installed or a recovery is pending; disable first");
  if (p === b) throw Error("Choose distinct proxy and backend ports");
  if (!existsSync(ollama)) throw Error("Ollama.app is required");
  mkdirSync(agents, { recursive: true });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const gateway = label + ".gateway",
    backend = label + ".backend";
  for (const l of [gateway, backend, label + ".workspace"])
    if (!prior?.jobs.some(j => j.id === l) && (live(l) || existsSync(file(l))))
      throw Error("LaunchAgent already exists: " + l);
  const backup = join(
    root,
    "backups",
    new Date().toISOString().replaceAll(":", "-") + "-" + randomUUID().slice(0, 8),
  );
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  const runtime = join(backup, "runtime");
  mkdirSync(runtime, { mode: 0o700 });
  for (const f of ["scheduler.mjs", "policy.mjs", "queue.mjs", "control.mjs", "profiles.mjs", "layouts.mjs", "adaptive.mjs", "telemetry.mjs"])
    copyFileSync(join(src, f), join(runtime, f), constants.COPYFILE_EXCL);
  if (existsSync(join(src, "memory-monitor.node")))
    copyFileSync(join(src, "memory-monitor.node"), join(runtime, "memory-monitor.node"), constants.COPYFILE_EXCL);
  // Keep argv[1] distinct from the module so the import check never starts a listener.
  run(process.execPath, ["--input-type=module", "-e",
    "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[2]));",
    "check-runtime", join(runtime, "scheduler.mjs")], { timeout: 8000 });
  for (const f of ["settings.json", "installation.json"])
    if (existsSync(join(root, f))) copyFileSync(join(root, f), join(backup, f));
  const owned = listeners(p),
    up = listeners(b);
  let previous = prior?.previous ?? "none", legacyHash = prior?.legacyHash ?? "";
  const previousJobs = [];
  if (prior) {
    for (const job of prior.jobs) {
      const contents = readFileSync(jobPath(job));
      if (hash(contents) !== job.hash) throw Error("Changed LaunchAgent: " + job.id);
      copyFileSync(jobPath(job), join(backup, job.id + ".plist"));
      previousJobs.push({ ...job, contents, registered: live(job.id) });
    }
  } else if (!test && p === 11434 && b === 11435 && live(legacy + "gateway") && live(legacy + "backend")) {
    const g = plist(file(legacy + "gateway")),
      be = plist(file(legacy + "backend"));
    const pidMatch = (l, pids) =>
      pids.length === 1 &&
      launch("print", domain + "/" + l)
        .split("\n")
        .some((line) => line.trim() === "pid = " + pids[0]);
    if (
      g.Label !== legacy + "gateway" ||
      !g.ProgramArguments?.includes(
        join(homedir(), "Library/Application Support/Ollama Residency Scheduler/scheduler.mjs"),
      ) ||
      be.ProgramArguments?.[0] !== ollama ||
      be.EnvironmentVariables?.OLLAMA_HOST !== "127.0.0.1:11435" ||
      be.EnvironmentVariables?.OLLAMA_MAX_LOADED_MODELS !== "2" ||
      !pidMatch(legacy + "gateway", owned) ||
      !pidMatch(legacy + "backend", up)
    )
      throw Error("Previous scheduler ownership or backend policy could not be verified");
    previous = "legacy";
    copyFileSync(file(legacy + "gateway"), join(backup, "gateway.plist"));
    copyFileSync(file(legacy + "backend"), join(backup, "backend.plist"));
    legacyHash = hash(readFileSync(join(backup, "gateway.plist")));
  } else if (owned.length || up.length) {
    if (test || up.length || p !== 11434 || owned.length !== 1)
      throw Error("Requested port is in use");
    const owner = owned[0];
    const parent = run("/bin/ps", ["-p", owner, "-o", "ppid="]);
    if (
      run("/bin/ps", ["-p", owner, "-o", "comm="]) !== ollama ||
      run("/bin/ps", ["-p", parent, "-o", "comm="]) !== ollamaApp + "/Contents/MacOS/Ollama"
    )
      throw Error("Unknown process owns proxy port");
    previous = "app";
  }
  if (!prior && owned.length) {
    // The previous gateway keeps idle backend connections briefly after a
    // successful health check. Give them time to close before declaring it busy.
    const idleDeadline = Date.now() + 10000;
    while (true) {
      const active = spawnSync("/usr/sbin/lsof",
        ["-nP","-a","-p",owned[0],"-iTCP","-sTCP:ESTABLISHED"], {encoding:"utf8"});
      if (active.status === 1 && !active.stderr.trim()) break;
      if (active.status !== 0) throw Error("Cannot verify whether clients are idle");
      if (Date.now() >= idleDeadline) throw Error("Existing service has open connections; wait until clients are idle");
      await delay(400);
    }
  }
  if (!prior && previous === "legacy" && !existsSync(join(root, "settings.json"))) {
    const oldJob = plist(file(legacy + "gateway"));
    const script = readFileSync(oldJob.ProgramArguments.at(-1), "utf8");
    const selected = oldJob.EnvironmentVariables?.RESIDENCY_AUTOCOMPLETE ??
      /process\.env\.RESIDENCY_AUTOCOMPLETE\s*\?\?\s*"([^"]+)"/.exec(script)?.[1];
    if (selected) settingsStore(root).save({ ...defaults(), autocomplete: selected });
  }
  const rollbackDir = prior?.backup ?? backup;
  let legacyBackendHash = prior?.legacyBackendHash;
  let legacyBackend = null;
  let oldBackendPrefs = {};
  const previousBackend = previousJobs.find(job => job.id === backend);
  if (previousBackend) oldBackendPrefs = plist(jobPath(previousBackend)).EnvironmentVariables ?? {};
  if (previous === "legacy" && !legacyBackendHash) {
    const id = legacy + "backend";
    const original = join(rollbackDir, "backend.plist");
    const active = file(id);
    const priorBytes = readFileSync(original);
    if (!existsSync(active) || !readFileSync(active).equals(priorBytes) || !live(id) ||
        up.length !== 1 || !launch("print", domain + "/" + id).split("\n")
          .some(line => line.trim() === "pid = " + up[0]))
      throw Error("Cannot verify ownership of the existing Ollama backend");
    const definition = plist(active);
    if (definition.Label !== id || definition.ProgramArguments?.[0] !== ollama ||
        definition.ProgramArguments?.[1] !== "serve" ||
        definition.EnvironmentVariables?.OLLAMA_HOST !== "127.0.0.1:" + b)
      throw Error("Unexpected Ollama backend settings");
    oldBackendPrefs = definition.EnvironmentVariables;
    legacyBackendHash = hash(priorBytes);
    legacyBackend = { id, hash: legacyBackendHash };
  }
  const activator = startup.mode === "manual" ? null : installHelper("socket-launch", target =>
    run("/usr/bin/xcrun", ["clang", "-Os", "-Wall", "-Werror", join(src, "macos/activate.c"), "-o", target]));
  const observer = startup.mode !== "demand" ? null : installHelper("workspace-observer", target =>
    run("/usr/bin/xcrun", ["swiftc", "-O", join(src, "macos/WorkspaceObserver.swift"), "-o", target]));
  const privateJobs = join(backup, "jobs");
  mkdirSync(privateJobs, { mode: 0o700 });
  const entries = [];
  const backendEnv = { ...oldBackendPrefs, OLLAMA_HOST: "127.0.0.1:" + b,
    OLLAMA_MAX_LOADED_MODELS: String(runnerLimit()), OLLAMA_KEEP_ALIVE: "-1", OLLAMA_NO_CLOUD: "1",
    ...(test && process.env.ORS_TEST_MODELS ? { OLLAMA_MODELS: process.env.ORS_TEST_MODELS } : {}) };
  const backendConfig = {
    managed: true,
    context: Number(backendEnv.OLLAMA_CONTEXT_LENGTH) || 0,
    parallel: Number(backendEnv.OLLAMA_NUM_PARALLEL) || 1,
    maxRunners: Number(backendEnv.OLLAMA_MAX_LOADED_MODELS),
    kvCache: backendEnv.OLLAMA_KV_CACHE_TYPE,
    modelsDirectory: backendEnv.OLLAMA_MODELS,
    fingerprint: hash(JSON.stringify(Object.entries(backendEnv).filter(([key]) => key !== "OLLAMA_HOST")
      .sort(([a], [b]) => a.localeCompare(b)))),
  };
  entries.push([
      backend,
      [ollama, "serve"],
      backendEnv,
      startup.mode === "demand" ? { RunAtLoad: false, KeepAlive: false } : {},
    ]);
  entries.push([
    gateway,
    // Register the listener before Node starts, including during a legacy migration.
    [...(activator ? [activator] : []), process.execPath, join(runtime, "scheduler.mjs")],
    { RESIDENCY_HOME: root, RESIDENCY_PORT: String(p), RESIDENCY_BACKEND_PORT: String(b),
      RESIDENCY_STARTUP: startup.mode, RESIDENCY_BACKEND_CONFIG: JSON.stringify(backendConfig),
      RESIDENCY_BACKEND_JOB: domain + "/" + backend,
      RESIDENCY_SERVICE_LABEL: label,
      ...(startup.mode === "demand" ? { RESIDENCY_OWN_BACKEND: domain + "/" + backend } : {}) },
    startup.mode === "demand" ? { RunAtLoad: false, KeepAlive: false } : {},
  ]);
  if (startup.mode === "demand")
    entries.push([label + ".workspace", [observer, root, String(p), "2"], {}, {}]);
  const retained = new Set();
  const jobs = entries.map(([id, args, env, opts]) => {
    const xml = formatJob(id, args, env, opts);
    const previous = previousJobs.find(job => job.id === id);
    if (previous?.hash === hash(xml) && startup.mode === prior?.startup?.mode) {
      retained.add(id);
      return { id, xml, path: jobPath(previous) };
    }
    return { id, xml, path: startup.mode === "manual" ? join(privateJobs, id + ".plist") : file(id) };
  });
  const s = {
    previous,
    legacyHash, legacyBackendHash,
    vendorLoginHeld: prior?.vendorLoginHeld ?? competingLogin(p),
    backup: rollbackDir,
    runtime,
    port: p,
    backendPort: b,
    startup, version: serviceVersion,
    jobs: jobs.map((j) => ({ id: j.id, path: j.path, hash: hash(j.xml) })),
  };
  const removed = [], created = [];
  let legacyBackendStopped = false;
  const wasRunning = prior && jobRunning(gateway);
  try {
    if (prior) {
      if (jobRunning(gateway)) {
        drain();
        if (prior.version >= 2 && startup.mode !== prior.startup?.mode && startup.mode !== "login")
          control("release-idle");
      }
      for (const j of [...previousJobs].reverse()) {
        if (retained.has(j.id)) continue;
        safeRemoveJob(j);
        removed.push(j);
      }
    }
    atomic(statePath, s);
    for (const j of jobs) {
      if (retained.has(j.id)) continue;
      writeFileSync(jobPath(j), j.xml, { mode: 0o600, flag: "wx" });
      created.push(j);
    }
    if(!prior && s.vendorLoginHeld) launch("disable",domain+"/"+vendorLogin);
    if (!prior && previous === "legacy") {
      launch("bootout", domain + "/" + legacy + "gateway");
      unlinkSync(file(legacy + "gateway"));
    }
    if (!prior && previous === "app") {
      run("/usr/bin/osascript", ["-e", 'tell application id "com.electron.ollama" to quit']);
      for (let i = 0; i < 30 && listeners(p).length; i++) await delay(200);
      if (listeners(p).length) throw Error("Ollama did not release its port");
    }
    if (legacyBackend) {
      // The legacy backend has no request accounting for direct connections.
      // The gateway is drained. Refuse migration when another client still
      // holds an open connection to the old backend.
      const owner = up[0];
      const deadline = Date.now() + 6000;
      while (true) {
        const active = spawnSync("/usr/sbin/lsof",
          ["-nP", "-a", "-p", owner, "-iTCP", "-sTCP:ESTABLISHED"], { encoding: "utf8" });
        if (active.status === 1 && !active.stderr.trim()) break;
        if (active.status !== 0 || Date.now() >= deadline)
          throw Error("Existing Ollama backend has open connections; wait for active requests");
        await delay(300);
      }
      safeRemoveJob(legacyBackend);
      legacyBackendStopped = true;
    }
    // Register the backend before the gateway becomes visible to socket clients.
    for (const j of jobs) {
      if (startup.mode === "manual" && !startManual) continue;
      if (retained.has(j.id) && live(j.id)) continue;
      if (j.id === gateway) await bootstrapGateway(j.id, jobPath(j), p, previous);
      else launch("bootstrap", domain, jobPath(j));
    }
    if (startup.mode === "login" || (startup.mode === "manual" && startManual) ||
        (startup.mode === "demand" && wasRunning)) {
      const j = jobs.find(job => job.id === gateway);
      await waitHealth(p, true, previous === "legacy" ? () => bootstrapGateway(gateway,jobPath(j),p,previous) : undefined);
      const diagnostic = JSON.parse(run("/usr/bin/curl", ["-fsS", "--max-time", "5", "--unix-socket",
        join(root, "control.sock"), "http://localhost/diagnostics"]));
      if (diagnostic.schema !== 1) throw Error("Updated gateway diagnostics did not answer");
    }
  } catch (e) {
    if (prior) {
      for (const j of created.reverse()) safeRemoveJob({ ...j, hash: hash(j.xml) });
      atomic(statePath, prior);
      if (legacyBackendStopped || (legacyBackend && !live(legacyBackend.id)))
        restoreLegacyBackend(rollbackDir, legacyBackendHash);
      for (const j of removed.reverse()) {
        writeFileSync(jobPath(j), j.contents, { mode: 0o600, flag: "wx" });
        if (j.registered) launch("bootstrap", domain, jobPath(j));
      }
      if (jobRunning(gateway)) { try { control("resume"); } catch {} }
    } else await restore(s);
    throw e;
  }
  try {
    atomic(join(backup, "scheduler-managed.json"), { version: serviceVersion });
    const paths = [backup, rollbackDir, prior?.runtime && dirname(prior.runtime), ...jobs.map(job => job.path)]
      .filter(Boolean);
    const prefix = join(root, "backups") + "/";
    const preserve = paths.filter(path => path.startsWith(prefix))
      .map(path => join(prefix, path.slice(prefix.length).split("/")[0]));
    rotatePrivateBackups(join(root, "backups"), /^\d{4}-\d\d-\d\dT[\w.\d-]+Z-[a-f0-9]{8}$/,
      5, { preserve, marker: "scheduler-managed.json" });
  } catch { /* Preserve a working installation if rotation is unavailable. */ }
  return { active: true, backup, port: p };
}

async function diagnose(state, startup) {
  const p = state?.port ?? 11434, b = state?.backendPort ?? 11435;
  const processId = id => {
    const result = spawnSync("/bin/launchctl", ["print", domain + "/" + id], { encoding: "utf8", timeout: 2000 });
    return /^\s*pid = (\d+)$/m.exec(result.stdout ?? "")?.[1];
  };
  const gatewayID = label + ".gateway", backendID = label + ".backend";
  const gateway = processId(gatewayID), backend = processId(backendID);
  const expectedIdle = startup.mode !== "login";
  const portCheck = (port, owner, socketActivation = false) => {
    try {
      const owners = listeners(port);
      if (!owners.length) return "free";
      if (owners.every(pid => pid === owner ||
          (socketActivation && pid === "1" && live(gatewayID)))) return "owned";
      return "port-conflict";
    } catch { return "unverified"; }
  };
  let runtime;
  if (gateway) {
    try {
      runtime = JSON.parse(run("/usr/bin/curl", ["-fsS", "--max-time", "3", "--unix-socket",
        join(root, "control.sock"), "http://localhost/diagnostics"]));
    } catch { /* An older gateway does not expose this read-only operation. */ }
  }
  let version;
  if (backend) {
    try {
      const response = await fetch(`http://127.0.0.1:${b}/api/version`, {
        signal: AbortSignal.timeout(1800), redirect: "error",
      });
      if (response.ok) {
        const value = (await response.json()).version;
        if (typeof value === "string" && /^[\w.+-]{1,50}$/.test(value)) version = value;
      } else await response.body?.cancel();
    } catch { /* The job exists but did not answer. */ }
  }
  const jobs = state?.jobs ?? [];
  const valid = jobs.length > 0 && jobs.every(job => {
    try { return hash(readFileSync(jobPath(job))) === job.hash && plist(jobPath(job)).Label === job.id; }
    catch { return false; }
  });
  const registration = existing => jobs.length && jobs.every(job =>
    existing ? live(job.id) : !live(job.id));
  const startupOK = state && (startup.mode === "manual" && !gateway ? registration(false) : registration(true));
  return { schema: 1, startup: startup.mode,
    checks: {
      gateway: gateway ? runtime ? "healthy" : "unverified" : expectedIdle ? "idle" : "unavailable",
      backend: version ? "healthy" : !backend && expectedIdle ? "idle" : "unavailable",
      proxyPort: portCheck(p, gateway, startup.mode !== "manual"),
      backendPort: portCheck(b, backend),
      launchAgents: state ? valid ? "healthy" : "job-mismatch" : "unconfigured",
      startup: state ? startupOK ? "healthy" : "job-mismatch" : "unconfigured",
      compatibility: runtime?.execution ?? "unverified",
      connection: runtime?.backend === "up" ? "healthy" : gateway ? "unverified" : expectedIdle ? "idle" : "unavailable",
      models: runtime ? runtime.modelIssue ?? (runtime.recentFailures > 0 ? "recent-failures" : "healthy") : "unverified",
      tasks: runtime ? (Math.max(runtime.oldestActiveSeconds, runtime.oldestWaitingSeconds) >= 120 ? "long-task" : "healthy") : "unverified",
    },
    gatewayVersion: state?.version, backendVersion: version,
    metrics: runtime ? { active: runtime.active, waiting: runtime.waiting, pressure: runtime.pressure,
      recovering: runtime.recovering, recentFailures: runtime.recentFailures,
      oldestActiveSeconds: runtime.oldestActiveSeconds, oldestWaitingSeconds: runtime.oldestWaitingSeconds } : undefined,
  };
}
async function main() {
  const [action, p, b, mode = "login", jsonApps = "[]"] = process.argv.slice(2);
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));
  const prefPath = join(root, "startup.json");
  const pref = () => existsSync(prefPath) ? JSON.parse(readFileSync(prefPath, "utf8")) : choice("manual", []);
  const configPath = join(root, "settings.json");
  const restorePath = join(root, "config-before-import.json");
  const configSnapshot = () => configEnvelope(
    existsSync(configPath) ? migrateSettings(JSON.parse(readFileSync(configPath, "utf8"))) : defaults(),
    existsSync(statePath) ? state().startup?.apps ?? [] : pref().apps,
  );
  if (action === "status") {
    console.log(
      JSON.stringify({ installed: existsSync(statePath), running: jobRunning(label + ".gateway"), startup: existsSync(statePath) ? (state().startup ?? choice("login", [])) : pref(), root }),
    );
    return;
  }
  if (action === "diagnose") {
    const current = existsSync(statePath) ? state() : null;
    console.log(JSON.stringify(await diagnose(current, current?.startup ?? pref())));
    return;
  }
  if (action === "config-export") {
    console.log(JSON.stringify(configSnapshot()));
    return;
  }
  if (action === "config-validate") {
    console.log(JSON.stringify(validateEnvelope(readConfigInput())));
    return;
  }
  if (action === "performance") {
    const hours = Number(p);
    const model = b ?? "";
    if (![1, 24, 168].includes(hours) || model.length > 256) throw Error("Invalid performance filter");
    console.log(JSON.stringify(performanceStore(join(root, "performance.json")).query(model, hours * 3_600_000)));
    return;
  }
  mkdirSync(root, { mode: 0o700, recursive: true });
  const lock = join(root, "service.lock");
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8"));
    if (!Number.isInteger(pid) || pid < 2) throw Error("Invalid service lock");
    try {
      process.kill(pid, 0);
      throw Error("Service operation already in progress");
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
    unlinkSync(lock);
  }
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  try {
    if (action === "config-import" || action === "config-restore") {
      const incoming = validateEnvelope(action === "config-restore" ? readFileSync(restorePath, "utf8") : readConfigInput());
      const previous = configSnapshot();
      const active = existsSync(statePath) ? state() : null;
      const next = choice(active?.startup?.mode ?? pref().mode, incoming.associatedApps);
      const originals = [restorePath, prefPath, statePath].map(path => [path, existsSync(path) ? readFileSync(path) : undefined]);
      atomic(restorePath, previous);
      try {
        atomic(prefPath, next);
        if (active) atomic(statePath, { ...active, startup: next });
        if (jobRunning(label + ".gateway")) {
          run("/usr/bin/curl", ["-fsS", "--max-time", "420", "--unix-socket", join(root, "control.sock"),
            "-H", "Content-Type: application/json", "--data-binary", "@-", "http://localhost/settings"], {
            input: JSON.stringify(incoming.settings)
          });
        } else settingsStore(root).save(incoming.settings);
      } catch (error) {
        for (const [path, bytes] of originals) rollbackFile(path, bytes);
        throw error;
      }
      console.log(JSON.stringify({ applied: true }));
    } else if (action === "install") {
      const startup = choice(mode, JSON.parse(jsonApps));
      const result = await install(port(p, 11434), port(b, 11435), startup);
      atomic(prefPath, startup);
      console.log(JSON.stringify(result));
    } else if (action === "configure" || action === "upgrade") {
      const oldState = existsSync(statePath) ? state() : null;
      if (action === "upgrade" && (!oldState || oldState.version >= serviceVersion)) return;
      const next = action === "upgrade" ? (oldState.startup ?? choice("login", [])) : choice(p, JSON.parse(b ?? "[]"));
      if (existsSync(statePath)) {
        const old = state();
        if (jobRunning(label + ".gateway")) {
          if (action === "upgrade" && !existsSync(join(root, "settings.json"))) {
            const snapshot = JSON.parse(run("/usr/bin/curl", ["-fsS", "--max-time", "5", "--unix-socket",
              join(root, "control.sock"), "http://localhost/status"]));
            if (snapshot.settings) settingsStore(root).save(migrateSettings(snapshot.settings));
          }
        }
        if (action === "configure" && old.version === serviceVersion && old.startup.mode === next.mode) {
          const unchanged = old.startup.apps.length === next.apps.length &&
            next.apps.every(id => old.startup.apps.includes(id));
          if (unchanged) return;
          // A directory event wakes the existing observer when this file is replaced.
          atomic(statePath, { ...old, startup: next });
        } else {
          const keepManualRunning = next.mode === "manual" && old.startup?.mode === "manual" &&
            jobRunning(label + ".gateway");
          await install(old.port, old.backendPort, next, keepManualRunning, old);
        }
      }
      atomic(prefPath, next);
    } else if (action === "start") {
      const s = state();
      for (const j of s.jobs) {
        if (hash(readFileSync(jobPath(j))) !== j.hash) throw Error("Changed LaunchAgent");
        if (!live(j.id)) {
          if (j.id === label + ".gateway") await bootstrapGateway(j.id, jobPath(j), s.port, s.previous);
          else launch("bootstrap", domain, jobPath(j));
        }
      }
      if (!jobRunning(label + ".gateway")) launch("kickstart", domain + "/" + label + ".gateway");
      await waitHealth(s.port, true);
    } else if (action === "stop") {
      const s = state();
      if (s.startup?.mode !== "manual") throw Error("Select manual startup first");
      if (jobRunning(label + ".gateway")) {
        drain();
        try { control("release-idle"); }
        catch (e) { control("resume"); throw e; }
      }
      for (const j of [...s.jobs].reverse()) if (live(j.id)) launch("bootout", domain + "/" + j.id);
    } else if (["disable", "remove"].includes(action)) {
      if (!existsSync(statePath)) return;
      const s = state();
      if (jobRunning(label + ".gateway")) drain();
      try { await restore(s); }
      catch (error) {
        if (jobRunning(label + ".gateway")) { try { control("resume"); } catch {} }
        throw error;
      }
      console.log(JSON.stringify({ restored: s.previous, backup: s.backup }));
    } else if (action === "settings") {
      if (jobRunning(label + ".gateway")) throw Error("Save through the running service");
      settingsStore(root).save(migrateSettings(JSON.parse(p)));
    } else throw Error("Unknown service action");
  } finally {
    unlinkSync(lock);
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
