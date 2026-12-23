// The per-user manager owns this process and its Ollama child. Management
// uses inherited stdio only. No TCP management endpoint or admin service.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { arch, cpus, release, totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createScheduler } from "../scheduler.mjs";
import { defaults, runnerLimit, validate, PolicyError } from "../policy.mjs";
import { activityLog, allocationGuard, callerRegistry, settingsStore, configEnvelope, validateEnvelope } from "../control.mjs";
import { cpuSampler, deviceReserve, executionDevice, windowsMemory } from "../resources.mjs";
import { performanceStore } from "../telemetry.mjs";

const loopback = "127.0.0.1";
const execute = promisify(execFile);
const fail = message => { throw new PolicyError(409, message); };

async function listen(server, port) {
  server.listen({host: loopback, port, exclusive: true});
  await once(server, "listening");
  return server.address().port;
}

async function launchOllama(port, maxRunners) {
  const executable = process.env.ORS_OLLAMA;
  if (!executable || !existsSync(executable)) fail("ollama-missing");
  const child = spawn(executable, ["serve"], {
    stdio: "ignore", windowsHide: true, env: {
      ...process.env, OLLAMA_HOST: loopback + ":" + port, OLLAMA_NOPRUNE: "1",
      OLLAMA_KEEP_ALIVE: "-1", OLLAMA_MAX_LOADED_MODELS: String(maxRunners),
      OLLAMA_NUM_PARALLEL: "1",
    }
  });
  try {
    await once(child, "spawn");
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline && child.exitCode === null) {
      await delay(300);
      const owner = await execute(process.env.ORS_MANAGER, ["--owner", String(port)], {
        windowsHide: true, timeout: 5000,
      });
      if (Number(owner.stdout) === child.pid && child.exitCode === null) return child;
      if (Number(owner.stdout) > 0) fail("backend-port-conflict");
    }
    fail("backend-start-failed");
  } catch (error) {
    if (child.exitCode === null && child.pid) child.kill();
    throw error;
  }
}

function saveJson(path, data) {
  const temporary = path + "." + process.pid + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(data), {mode: 0o600});
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* No partial file. */ }
    throw error;
  }
}

function preferences(value) {
  if (!["manual", "login", "demand"].includes(value.mode) ||
      !Number.isSafeInteger(value.port) || value.port < 1024 || value.port > 65535)
    fail("invalid-startup");
  return { mode: value.mode, port: value.port, apps: configEnvelope({}, value.apps).associatedApps };
}

export function createWindowsHost(dir, {launch = launchOllama, idleDebounce = 60000} = {}) {
  const initial = {...defaults(), reserveGiB:deviceReserve()};
  const store = settingsStore(dir, "", initial);
  const journal = activityLog(dir);
  const callers = callerRegistry(dir);
  const prefsPath = join(dir, "startup.json");
  const restorePath = join(dir, "config-before-import.json");
  const metricsPath = join(dir, "performance.json");
  const read = path => readFileSync(path, "utf8");
  let startup = preferences(existsSync(prefsPath) ? JSON.parse(read(prefsPath)) :
    {mode:"manual", port:11434, apps:[]});
  let sample, current, listener, starting, stopping, issue, retryTimer;
  let failures = 0, paused = false, accepting = true, transitions = Promise.resolve();
  const waiting = new Set();
  const cpu = cpuSampler();
  const system = {architecture:arch(), os:release(), processor:cpus()[0]?.model, threads:cpus().length};
  let workspace = {running:false, apps:[], changed:Date.now()};
  function serialize(operation) {
    const next = transitions.then(operation);
    transitions = next.catch(() => {});
    return next;
  }
  const hostMemory = () => windowsMemory(sample);
  function power() {
    if (sample && Date.now() - sample.at < 20000) return sample.power;
  }
  function retire(instance) {
    if (!instance || current !== instance) return;
    current = undefined;
    instance.server.close();
    instance.server.closeIdleConnections();
    // Sockets accepted by the on-demand listener belong to that listener,
    // even after passing them to HTTP. Do not leave old keep-alives alive.
    for (const socket of instance.sockets) socket.destroy();
    if (instance.child.exitCode === null) instance.child.kill();
  }
  function recover() {
    if (!listener || stopping || retryTimer || (startup.mode === "demand" && !workspace.running)) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (listener && !stopping) void ensure().catch(() => {});
    }, Math.min(60000, 1000 * 2 ** Math.min(failures++, 6)));
  }
  async function activate() {
    const reserve = createServer();
    const backendPort = await listen(reserve, 0);
    await new Promise(resolve => reserve.close(resolve));
    const maxRunners = runnerLimit();
    const child = await launch(backendPort, maxRunners);
    const server = createScheduler({
      upstream:"http://" + loopback + ":" + backendPort, store, journal, callers,
      log:line => journal.write(line), metricsPath, memory:hostMemory, power,
      loadGuard:allocationGuard(dir), profilePath:join(dir, "model-profiles.json"),
      backendProcess:() => child.pid,
      backendConfig:{managed:true, parallel:1, maxRunners,
        context:Number(process.env.OLLAMA_CONTEXT_LENGTH) || 0,
        kvCache:process.env.OLLAMA_KV_CACHE_TYPE,
        fingerprint:JSON.stringify([system.architecture, totalmem(), sample?.adapters?.map(a => a.name)])},
      // Only the qualified CPU path can start a two-runner observation.
      // A placement change, stale sensor or new version disables it.
      supportsParallel:(version,rows) => version === "0.40.25" && rows.length > 1 &&
        rows.every(row => executionDevice(row) === "cpu"),
      demandState:() => ({...workspace, running:startup.mode !== "demand" || workspace.running}),
      idleDebounce,
      onIdle:() => {
        if (!waiting.size && !starting && !stopping && !workspace.running && startup.mode === "demand")
          retire(current);
      },
    });
    const instance = {server, child, sockets:new Set()};
    server.on("connection", socket => {
      instance.sockets.add(socket);
      socket.once("close", () => instance.sockets.delete(socket));
    });
    current = instance;
    child.once("exit", () => {
      if (current !== instance) return;
      issue = "backend-exited";
      retire(instance);
      recover();
    });
    try {
      if (child.exitCode !== null) fail("backend-exited");
      await listen(server, 0);
      if (paused) await server.control["POST /resources"]({action:"pause"});
      await server.initialize();
      if (current !== instance) fail("backend-exited");
      const diag = await server.control["GET /diagnostics"]();
      if (diag.backend !== "up") fail("backend-start-failed");
      issue = undefined;
      failures = 0;
      return instance;
    } catch (error) {
      retire(instance);
      throw error;
    }
  }
  async function ensure() {
    if (stopping) fail("stopping");
    if (starting) return starting;
    if (current) return current;
    starting = activate().catch(error => {
      issue = error.status ? error.message : "backend-start-failed";
      recover();
      throw error;
    }).finally(() => { starting = undefined; });
    return starting;
  }
  async function incoming(socket) {
    socket.on("error", () => socket.destroy());
    if (!accepting || waiting.size >= 32 || stopping) return socket.destroy();
    waiting.add(socket);
    try {
      const instance = await ensure();
      if (!socket.destroyed && !stopping && current === instance) {
        instance.server.emit("connection", socket);
        socket.resume();
      } else socket.destroy();
    } catch {
      if (!socket.destroyed) socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    } finally { waiting.delete(socket); }
  }
  async function start() {
    if (!listener) {
      const next = createServer({pauseOnConnect:true}, incoming);
      try { await listen(next, startup.port); }
      catch { issue = "port-in-use"; fail(issue); }
      listener = next;
      issue = undefined;
    }
    if (startup.mode !== "demand" || workspace.running) await ensure();
  }
  async function stop() {
    if (waiting.size || starting) fail("busy");
    stopping = true;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    try {
      if (current) {
        const api = current.server.control;
        try { await api["POST /drain"](); } catch { fail("busy"); }
        try { await api["POST /release-idle"](); }
        catch (error) {
          await api["POST /resume"]();
          throw error;
        }
        retire(current);
      }
      listener?.close();
      listener = undefined;
      issue = undefined;
    } finally { stopping = false; }
  }
  async function apply(settings) {
    validate(settings);
    if (settings.reserveGiB * 1024 ** 3 >= totalmem()) fail("invalid-reserve");
    if (starting) await starting;
    if (current) await current.server.control["POST /settings"](settings);
    else store.save(settings);
  }
  async function configure(next) {
    const before = startup;
    const running = Boolean(listener);
    const changed = next.port !== before.port || next.mode !== before.mode;
    if (changed && running) await stop();
    startup = next;
    try {
      if (changed && (running || startup.mode !== "manual")) await start();
      saveJson(prefsPath, next);
    } catch (error) {
      if (changed && listener) await stop();
      startup = before;
      if (running) await start();
      throw error;
    }
  }
  function observe(data) {
    sample = {...data, at:Date.now(), cpu:cpu()};
    const apps = startup.apps.filter(app => data.apps?.includes(app.toLowerCase()));
    if (data.wake || apps.join() !== workspace.apps.join()) {
      workspace = {apps, running:apps.length > 0, changed:Date.now(),
        wakeAt:data.wake ? Date.now() : workspace.wakeAt};
      if (listener && apps.length && !retryTimer && !stopping) void ensure().catch(() => {});
      if (current) void current.server.maintain().catch(() => {});
    }
  }
  async function status() {
    const api = current?.server.control;
    const live = api && !starting ? await api["GET /status"]() : undefined;
    const diagnostics = api && !starting ? await api["GET /diagnostics"]() : undefined;
    return {
      settings:store.get(), memory:hostMemory(), activity:journal.previous(), residents:[], ...live,
      system:{...system,cores:sample?.cores}, power:power(), startup, listening:Boolean(listener), issue,
      state:starting ? "starting" : live?.residencyFresh && diagnostics?.backend === "up" ? "running" :
        current || issue ? "unavailable" : listener ? "standby" : "stopped",
      backendVersion:diagnostics?.backendVersion, paused,
    };
  }
  async function command(action, data) {
    switch (action) {
      case "boot": if (startup.mode !== "manual") await start(); break;
      case "start": await start(); break;
      case "stop": await stop(); break;
      case "startup": await configure(preferences(data)); break;
      case "settings": await apply(data); break;
      case "mode": await apply({...store.get(), workMode:data.mode}); break;
      case "caller": return data.revoke ? callers.remove(data.app) : {token:callers.create(data.app)};
      case "export": return configEnvelope(store.get(), startup.apps);
      case "import":
      case "restore": {
        const next = validateEnvelope(action === "restore" ? read(restorePath) : data.json);
        const before = configEnvelope(store.get(), startup.apps);
        const prior = existsSync(restorePath) ? JSON.parse(read(restorePath)) : null;
        saveJson(restorePath, before);
        try {
          await apply(next.settings);
          await configure({...startup, apps:next.associatedApps});
        } catch (error) {
          if (store.get() !== before.settings) await apply(before.settings);
          if (prior) saveJson(restorePath, prior);
          else unlinkSync(restorePath);
          throw error;
        }
        break;
      }
      case "resources":
        if (!current && !["pause", "resume"].includes(data.action)) fail("not-running");
        if (current) await current.server.control["POST /resources"](data);
        if (["pause","resume"].includes(data.action)) paused = data.action === "pause";
        break;
      case "clear":
        if (current) await current.server.control["POST /clear"]();
        else {
          journal.clear();
          if (existsSync(metricsPath)) unlinkSync(metricsPath);
        }
        break;
      case "quit": await stop(); accepting = false; break;
      default: fail("unknown-command");
    }
    return {ok:true};
  }
  return async function request(action, data = {}) {
    if (action === "sample") return observe(data);
    if (action === "status") return status();
    if (action === "performance") {
      if (current) return current.server.control["POST /performance"](data);
      return performanceStore(metricsPath).query(data.model, data.hours * 3600000, data.kind);
    }
    if (action === "models" || action === "model") {
      if (!listener) fail("not-running");
      const {server} = await ensure();
      if (action === "models") return {models:await server.control["GET /models"]()};
      return server.control["POST /model"](data);
    }
    return serialize(() => command(action, data));
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const request = createWindowsHost(process.env.ORS_HOME);
  const input = createInterface({input:process.stdin, crlfDelay:Infinity});
  input.on("line", async line => {
    let id;
    try {
      if (line.length > 512 * 1024) fail("message-too-large");
      const message = JSON.parse(line);
      id = message.id;
      const result = await request(message.action, message.data);
      if (id) process.stdout.write(JSON.stringify({id, result}) + "\n");
    } catch (error) {
      if (id) process.stdout.write(JSON.stringify({id, error:error.status ? error.message : "operation-failed"}) + "\n");
    }
  });
  input.on("close", () => process.exit(0));
}
