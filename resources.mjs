import { cpus, freemem, totalmem } from "node:os";

const GiB = 1024 ** 3;
const known = n => Number.isSafeInteger(n) && n >= 0;

// A per-process DXGI budget cannot tell us how much memory other processes
// occupy. Only adapter-wide local usage on a verified discrete device counts.
export function graphicsBudget(adapters) {
  const cards = (adapters ?? []).filter(card => card.unified === false && card.dedicated > 0);
  const measured = cards.filter(card => known(card.used) && known(card.dedicated));
  const complete = measured.length > 0 && measured.length === cards.length;
  const free = measured.map(card => Math.max(0, card.dedicated - card.used));
  const minFraction = Math.min(...measured.map((card, index) => free[index] / card.dedicated));
  const pressure = minFraction < 0.03 ? "critical" : minFraction < 0.1 ? "warning" :
    complete ? "normal" : "unknown";
  // Never pool cards. Only one verified discrete adapter with no ambiguous
  // second adapter can give a placement credit for a previous exact match.
  const credit = complete && adapters.length === 1 && pressure === "normal"
    ? Math.max(0, free[0] - cards[0].dedicated * 0.1) : 0;
  return { pressure, credit,
    total: cards.length ? cards.reduce((sum, card) => sum + card.dedicated, 0) : undefined,
    used: complete ? measured.reduce((sum, card) => sum + card.used, 0) : undefined,
    load: adapters?.length && adapters.every(card => Number.isFinite(card.load))
      ? Math.max(...adapters.map(card => card.load)) : undefined,
  };
}

export function executionDevice(row) {
  if (!known(row.size_vram) || !known(row.size) || !row.size || row.size_vram > row.size) return "unknown";
  if (!row.size_vram) return "cpu";
  return row.size_vram === row.size ? "gpu" : "mixed";
}

export function ramRequirement(extra, host, options) {
  const previous = options.observedVRAM;
  if (!known(previous) || !previous || !host.graphics?.credit || !options.samples) return extra;
  // Always keep room in RAM for host-side allocations and changes in placement.
  return Math.ceil(extra - Math.min(previous * 0.75, host.graphics.credit, extra * 0.75));
}

export function reclaimableRAM(host, row) {
  if (!known(row.size)) return 0;
  if (host.platform !== "win32" || (host.adapters?.length && host.adapters.every(card => card.unified === true))) return row.size;
  return known(row.size_vram) ? Math.max(0, row.size - row.size_vram) : 0;
}

export function windowsMemory(sample, total = totalmem(), free = freemem()) {
  const current = sample && Date.now() - sample.at >= 0 && Date.now() - sample.at < 20000;
  const adapters = current ? sample.adapters : undefined;
  const graphics = graphicsBudget(adapters);
  const fraction = free / total;
  const pressure = !known(total) || !total || !known(free) || total < free ? "unknown" :
    fraction < 0.04 || current && sample.lowMemory ? "critical" : fraction < 0.1 ? "warning" : "normal";
  return {
    platform: "win32", total, used: total - free, available: free, pressure, adapters, graphics,
    cpu: current ? sample.cpu : undefined,
    degraded: !Array.isArray(adapters) || adapters.some(card =>
      card.unified == null || card.unified === false && !known(card.used)),
  };
}

export function cpuSampler() {
  let previous;
  return () => {
    let total = 0, idle = 0;
    for (const core of cpus()) {
      idle += core.times.idle;
      total += Object.values(core.times).reduce((sum, n) => sum + n, 0);
    }
    const before = previous;
    previous = { total, idle };
    if (before && total > before.total)
      return Math.max(0, Math.min(100, 100 * (1 - (idle - before.idle) / (total - before.total))));
  };
}

export function deviceReserve(total = totalmem()) {
  return Math.max(1, Math.ceil(total / GiB * 0.1));
}
