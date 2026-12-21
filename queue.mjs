import { PolicyError } from "./policy.mjs";

export function modelQueue({ plan, onWait, clock = Date.now } = {}) {
  const waiting = [], active = new Set();
  let pumping = false, dirty = false, last = "", completed = 0;
  const score = (job, now) =>
    job.priority + Math.floor((now - job.at) / 1000) + (job.model === last && completed < 3 ? 2 : 0);

  function remove(job) {
    const index = waiting.indexOf(job);
    if (index < 0) return false;
    waiting.splice(index, 1);
    job.cleanup();
    return true;
  }

  async function pump() {
    do {
      dirty = false;
      const now = clock();
      const candidates = [...waiting].sort((a, b) => score(b, now) - score(a, now));
      for (const job of candidates) {
        if (!waiting.includes(job)) continue;
        if (!plan && active.size) break;
        let decision;
        try { decision = plan ? await plan(job, active) : {}; }
        catch (error) {
          if (remove(job)) job.reject(error);
          continue;
        }
        if (decision.wait) {
          if (waiting.includes(job) && !job.waitReason) {
            job.waitReason = decision.wait;
            onWait?.(job);
          }
          if (decision.barrier) break;
          continue;
        }
        if (!remove(job)) {
          // A reservation may have been acquired just before the waiter expired.
          decision.release?.();
          continue;
        }
        active.add(job);
        Promise.resolve()
          .then(() => { job.signal.throwIfAborted(); return job.run(decision); })
          .then(job.resolve, job.reject)
          .finally(() => {
            active.delete(job);
            decision.release?.();
            completed = last === job.model ? completed + 1 : 1;
            last = job.model;
            wake();
          });
      }
    } while (dirty);
    pumping = false;
  }

  function wake() {
    dirty = true;
    if (pumping) return;
    pumping = true;
    queueMicrotask(pump);
  }

  function status(filter = () => true) {
    const pending = waiting.filter(filter), running = [...active].filter(filter);
    return { active: running[0]?.model ?? null, waiting: pending.length, pending: pending.map(job => job.model) };
  }

  return {
    status, wake,
    waiting: () => [...waiting],
    active: () => [...active],
    submit(model, priority, timeout, signal, run, fields = {}) {
      if (waiting.length >= 32) throw new PolicyError(429, "Model queue full");
      signal.throwIfAborted();
      return new Promise((resolve, reject) => {
        const wait = new AbortController();
        const job = { ...fields, model, priority, at: clock(), signal, waitSignal: wait.signal, run, resolve, reject };
        function cancel(reason) {
          if (!remove(job)) return;
          wait.abort(reason);
          reject(reason);
          wake();
        }
        const abort = () => cancel(signal.reason);
        const timer = setTimeout(() => cancel(new PolicyError(504, "Queue wait timed out")), timeout);
        job.cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        };
        signal.addEventListener("abort", abort, { once: true });
        waiting.push(job);
        wake();
      });
    },
  };
}
