import { GiB, key } from "./policy.mjs";

export function adaptivePolicy(clock = Date.now) {
  let state = "balanced", pending, since = 0;
  return {
    update(host, power, reserve, associated, busy) {
      const hot = ["serious", "critical"].includes(power?.thermal);
      const lowBattery = power?.source === "battery" && power.percent <= 30;
      const headroom = host.available - reserve;
      const limited = host.pressure !== "normal" || host.paging || headroom < 4 * GiB;
      const generous = power?.source === "ac" && ["nominal", "fair"].includes(power.thermal) &&
        headroom > Math.max(12 * GiB, 0.15 * host.total);
      const target = limited || hot || lowBattery ? "eco" : generous && (associated || busy) ? "retaining" : "balanced";
      const now = clock();
      if (target === state) pending = undefined;
      else {
        if (pending !== target) { pending = target; since = now; }
        const wait = target === "eco" ? 15_000 : state === "eco" ? 60_000 : 30_000;
        if (host.pressure === "critical" || power?.thermal === "critical" || now - since >= wait) {
          state = target;
          pending = undefined;
        }
      }
      return state;
    },
    state: () => state,
    seconds(profile) {
      if (state === "eco") return 180;
      const usedRecently = profile && clock() - (profile.lastTaskAt ?? 0) < 3_600_000;
      const costly = (profile?.loadMs ?? 0) >= 1500;
      const frequent = (profile?.useScore ?? 0) >= 3;
      if (state === "retaining" && usedRecently && (costly || frequent)) return 1800;
      if (!usedRecently && profile && !costly) return 300;
      return 900;
    }
  };
}

export function taskKind(model, operation, batch) {
  return model.role === "autocomplete" ? "autocomplete" :
    operation === "embedding" && batch >= 8 ? "embedding-batch" :
    operation === "generation" ? model.role : operation;
}

export function schedulingPriority(config, model, operation, batch, client) {
  const task = taskKind(model, operation, batch);
  const fallback = task === "autocomplete" ? 7 : task === "embedding-batch" ? 1 : 4;
  return (client ? config.appPriorities?.[client] : undefined) ?? config.models[key(model.name)]?.priority ??
    config.taskPriorities?.[task] ?? fallback;
}
