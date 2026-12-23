import { readFileSync } from "node:fs";
import { join } from "node:path";
import { trimProcessLog } from "./control.mjs";
import { cpuSampler } from "./resources.mjs";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";

const execute = promisify(execFile);
const measuredCPU = cpuSampler();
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
    throw new Error("Unsupported memory pressure provider");
  if (!fresh && lastMemory && Date.now() - sampledAt < 500) return lastMemory;
  if (!pendingMemory)
    pendingMemory = (async () => {
      const opts = { timeout: 3000, env: { PATH: "/usr/bin:/bin:/usr/sbin", LC_ALL: "C" } };
      const reading = nativeMemory?.sample();
      if (reading && Number.isFinite(reading.available) && reading.pressure !== "unknown") {
        sampledAt = Date.now();
        return (lastMemory = { ...reading, cpu: measuredCPU() });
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
        throw new Error("Cannot measure system memory");
      sampledAt = Date.now();
      const usedSwap = /used\s*=\s*([\d.]+)([KMG])/i.exec(swap?.stdout ?? "");
      return (lastMemory = { total, used, available, pressure: level, compressed, cpu: measuredCPU(),
        swap: usedSwap ? Number(usedSwap[1]) * 1024 ** "KMG".indexOf(usedSwap[2].toUpperCase()) * 1024 : undefined });
    })().finally(() => {
      pendingMemory = undefined;
    });
  return pendingMemory;
}

export function launchdOptions(dir, onIdle) {
  const backendJob = process.env.RESIDENCY_OWN_BACKEND;
  const backendID = process.env.RESIDENCY_BACKEND_JOB ?? backendJob;
  const label = process.env.RESIDENCY_SERVICE_LABEL;
  let nextLogCheck = 0;
  return {
    maintainLogs: label && /^org\.ollama-residency\.manager(?:\.test-[a-z0-9-]+)?$/.test(label) ? () => {
      if (Date.now() < nextLogCheck) return;
      nextLogCheck = Date.now() + 60_000;
      for (const job of ["gateway", "backend", "workspace"]) trimProcessLog(join(dir, label + "." + job + ".log"));
    } : undefined,
    backendProcess: backendID ? () => new Promise(resolve => {
      execFile("/bin/launchctl", ["print", backendID], { timeout: 1500 }, (error, output) => {
        resolve(error ? undefined : /^\s*pid = (\d+)$/m.exec(output)?.[1]);
      });
    }) : undefined,
    subscribeMemory: watchMemory,
    wakeBackend: backendJob ? () => execFile("/bin/launchctl", ["kickstart", backendJob], () => {}) : undefined,
    demandState: process.env.RESIDENCY_STARTUP === "demand" ? () => {
      try {
        const state = JSON.parse(readFileSync(join(dir, "workspace.json"), "utf8"));
        process.kill(state.pid, 0);
        return state;
      } catch { return undefined; } // Keep serving if the observer is unavailable.
    } : undefined,
    onIdle,
  };
}
