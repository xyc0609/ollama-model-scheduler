import { PolicyError } from "./policy.mjs";
export function modelQueue() {
  const waiting = [];
  let active = null,
    last = "",
    completed = 0;
  function pump() {
    if (active || !waiting.length) return;
    const now = Date.now();
    // Aging eventually outranks any static priority. Limit consecutive affine choices.
    const score = (x) =>
      x.priority + Math.floor((now - x.at) / 2000) + (x.model === last && completed < 3 ? 1 : 0);
    let best = 0;
    for (let i = 1; i < waiting.length; i++) if (score(waiting[i]) > score(waiting[best])) best = i;
    const [job] = waiting.splice(best, 1);
    active = job;
    job.cleanup();
    Promise.resolve()
      .then(() => {
        job.signal.throwIfAborted();
        return job.run();
      })
      .then(job.resolve, job.reject)
      .finally(() => {
        completed = last === job.model ? completed + 1 : 1;
        last = job.model;
        active = null;
        pump();
      });
  }
  return {
    status: () => ({ active: active?.model ?? null, waiting: waiting.length, pending: waiting.map((job) => job.model) }),
    submit(model, priority, timeout, signal, run) {
      if (waiting.length >= 32) throw new PolicyError(429, "Model queue full");
      signal.throwIfAborted();
      return new Promise((resolve, reject) => {
        const job = { model, priority, at: Date.now(), signal, run, resolve, reject };
        function remove(reason) {
          const i = waiting.indexOf(job);
          if (i >= 0) {
            waiting.splice(i, 1);
            job.cleanup();
            reject(reason);
          }
        }
        const abort = () => remove(signal.reason);
        const timer = setTimeout(
          () => remove(new PolicyError(504, "Queue wait timed out")),
          timeout,
        );
        job.cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        };
        signal.addEventListener("abort", abort, { once: true });
        waiting.push(job);
        pump();
      });
    },
  };
}
