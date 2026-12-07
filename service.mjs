#!/usr/bin/env node
// Per-user launchd installation. In migration mode the existing backend stays running.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  mkdirSync,
  unlinkSync,
  renameSync,
  constants,
} from "node:fs";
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
const legacy = "com.xyc.ollama-residency.";
const ollamaApp = "/Applications/Ollama.app",
  ollama = ollamaApp + "/Contents/Resources/ollama";
const file = (l) => join(agents, l + ".plist");
const run = (bin, args, options = {}) =>
  execFileSync(bin, args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...options }).trim();
const launch = (...args) => run("/bin/launchctl", args);
const live = (l) =>
  spawnSync("/bin/launchctl", ["print", domain + "/" + l], { stdio: "ignore" }).status === 0;
const hash = (b) => createHash("sha256").update(b).digest("hex");
const plist = (f) => JSON.parse(run("/usr/bin/plutil", ["-convert", "json", "-o", "-", f]));
const atomic = (path, obj) => {
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
};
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
async function waitHealth(p, managed) {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch("http://127.0.0.1:" + p + "/api/version", {
        signal: AbortSignal.timeout(750),
      });
      if (
        r.ok &&
        (!managed || r.headers.get("x-ollama-residency") === "1") &&
        (await r.json()).version
      )
        return;
    } catch {}
    await delay(200);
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
function formatJob(id, args, env) {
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
        ThrottleInterval: 5,
        WorkingDirectory: root,
        StandardOutPath: log,
        StandardErrorPath: log,
      }),
    }) + "\n"
  );
}
function safeRemoveJob(j) {
  if (existsSync(file(j.id)) && hash(readFileSync(file(j.id))) !== j.hash)
    throw Error("Changed LaunchAgent; restore requires review: " + j.id);
  if (live(j.id)) launch("bootout", domain + "/" + j.id);
  if (existsSync(file(j.id))) unlinkSync(file(j.id));
}
async function restore(s) {
  for (const j of [...s.jobs].reverse()) safeRemoveJob(j);
  if (s.previous === "legacy") {
    const f = file(legacy + "gateway");
    const original = readFileSync(join(s.backup, "gateway.plist"));
    if (hash(original) !== s.legacyHash) throw Error("Backup checksum mismatch");
    if (!existsSync(f)) copyFileSync(join(s.backup, "gateway.plist"), f, constants.COPYFILE_EXCL);
    if (hash(readFileSync(f)) !== s.legacyHash)
      throw Error("Existing gateway plist conflicts with backup");
    if (!live(legacy + "gateway")) launch("bootstrap", domain, f);
    await waitHealth(s.port, true);
  } else if (s.previous === "app") {
    run("/usr/bin/open", ["-gj", "-a", ollamaApp]);
    await waitHealth(s.port, false);
  }
  if (s.vendorLoginHeld) launch("enable",domain+"/"+vendorLogin);
  if (existsSync(statePath)) unlinkSync(statePath);
}
async function install(p, b) {
  if (existsSync(statePath))
    throw Error("Already installed or a recovery is pending; disable first");
  if (p === b) throw Error("Choose distinct proxy and backend ports");
  if (!existsSync(ollama)) throw Error("Ollama.app is required");
  mkdirSync(agents, { recursive: true });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const gateway = label + ".gateway",
    backend = label + ".backend";
  for (const l of [gateway, backend])
    if (live(l) || existsSync(file(l))) throw Error("LaunchAgent already exists: " + l);
  const backup = join(
    root,
    "backups",
    new Date().toISOString().replaceAll(":", "-") + "-" + randomUUID().slice(0, 8),
  );
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  const runtime = join(backup, "runtime");
  mkdirSync(runtime, { mode: 0o700 });
  for (const f of ["scheduler.mjs", "policy.mjs", "queue.mjs", "control.mjs"])
    copyFileSync(join(src, f), join(runtime, f), constants.COPYFILE_EXCL);
  for (const f of ["settings.json", "installation.json"])
    if (existsSync(join(root, f))) copyFileSync(join(root, f), join(backup, f));
  const owned = listeners(p),
    up = listeners(b);
  let previous = "none",
    legacyHash = "";
  if (!test && p === 11434 && b === 11435 && live(legacy + "gateway") && live(legacy + "backend")) {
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
  if (owned.length) {
    const active = spawnSync(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-p", owned[0], "-iTCP", "-sTCP:ESTABLISHED"],
      { encoding: "utf8" },
    );
    if (active.status === 0)
      throw Error("Existing service has open connections; wait until clients are idle");
    if (active.status !== 1 || active.stderr.trim())
      throw Error("Cannot verify whether clients are idle");
  }
  const activator=join(runtime,"socket-launch");
  const bundled=join(src,"../Helpers/socket-launch");
  if(existsSync(bundled))copyFileSync(bundled,activator,constants.COPYFILE_EXCL);
  else run("/usr/bin/xcrun",["clang","-Os","-Wall","-Werror",join(src,"macos/activate.c"),"-o",activator]);
  const entries = [];
  if (previous !== "legacy")
    entries.push([
      backend,
      [ollama, "serve"],
      { OLLAMA_HOST: "127.0.0.1:" + b, OLLAMA_MAX_LOADED_MODELS: "2", OLLAMA_NO_CLOUD: "1" },
    ]);
  entries.push([
    gateway,
    // Preserve the normal Node bind during a live handover of a previously occupied port.
    // Fresh installations can register the unused socket directly with launchd.
    [...(previous === "none" ? [activator] : []), process.execPath, join(runtime, "scheduler.mjs")],
    { RESIDENCY_HOME: root, RESIDENCY_PORT: String(p), RESIDENCY_BACKEND_PORT: String(b) },
  ]);
  const jobs = entries.map(([id, args, env]) => ({ id, xml: formatJob(id, args, env) }));
  const s = {
    previous,
    legacyHash,
    vendorLoginHeld: competingLogin(p),
    backup,
    port: p,
    backendPort: b,
    jobs: jobs.map((j) => ({ id: j.id, hash: hash(j.xml) })),
  };
  atomic(statePath, s);
  try {
    if(s.vendorLoginHeld) launch("disable",domain+"/"+vendorLogin);
    if (previous === "legacy") {
      launch("bootout", domain + "/" + legacy + "gateway");
      unlinkSync(file(legacy + "gateway"));
    }
    if (previous === "app") {
      run("/usr/bin/osascript", ["-e", 'tell application id "com.electron.ollama" to quit']);
      for (let i = 0; i < 30 && listeners(p).length; i++) await delay(200);
      if (listeners(p).length) throw Error("Ollama did not release its port");
    }
    for (const j of jobs) {
      writeFileSync(file(j.id), j.xml, { mode: 0o600, flag: "wx" });
      launch("bootstrap", domain, file(j.id));
    }
    await waitHealth(p, true);
  } catch (e) {
    await restore(s);
    throw e;
  }
  return { active: true, backup, port: p };
}
async function main() {
  const [action, p, b] = process.argv.slice(2);
  if (action === "status") {
    console.log(
      JSON.stringify({ installed: existsSync(statePath), running: live(label + ".gateway"), root }),
    );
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
    if (action === "install")
      console.log(JSON.stringify(await install(port(p, 11434), port(b, 11435))));
    else if (["disable", "remove"].includes(action)) {
      if (!existsSync(statePath)) return;
      const s = JSON.parse(readFileSync(statePath, "utf8"));
      const control = (path) =>
        run("/usr/bin/curl", [
          "-fsS",
          "--max-time",
          "5",
          "-X",
          "POST",
          "--unix-socket",
          join(root, "control.sock"),
          "http://localhost/" + path,
        ]);
      if (live(label + ".gateway")) {
        try {
          control("drain");
        } catch {
          throw Error("Could not drain the gateway; wait for active requests and retry");
        }
      }
      try {
        await restore(s);
      } catch (error) {
        if (live(label + ".gateway")) {
          try {
            control("resume");
          } catch {}
        }
        throw error;
      }
      console.log(JSON.stringify({ restored: s.previous, backup: s.backup }));
    } else throw Error("Expected status, install, disable or remove");
  } finally {
    unlinkSync(lock);
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
