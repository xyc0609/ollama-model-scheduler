#!/usr/bin/env python3
"""Write publishable aggregate measurements from tests/benchmark.py."""
import json
import math
import statistics
import sys
from pathlib import Path

folder = Path(sys.argv[1])
def read(name):
    return [json.loads(row) for row in (folder / name).read_text().splitlines()]
def percentiles(values):
    return {"median": round(statistics.median(values), 2),
            "p95_nearest_rank": round(sorted(values)[math.ceil(0.95 * len(values)) - 1], 2),
            "n":len(values)}

rows = read("latencies.jsonl")
os_samples = read("runners.jsonl")
ps_samples = read("ollama-ps.jsonl")
summary = {}
for system in ("native", "model-queue", "scheduler"):
    measurements = [row for row in rows if row.get("system") == system]
    warm = [row for row in measurements if row["case"] == "warm-completion"]
    cold = [row for row in measurements if row["case"] == "cold-switch"]
    info = {"completion_ttft_ms":percentiles([r["ttft_ms"] for r in warm]),
            "switch_ttft_ms":percentiles([r["switch_to_first_token_ms"] for r in cold]),
            "completion_end_ms":percentiles([r["elapsed_ms"] for r in warm])}
    proxies = [proc for row in os_samples
               if measurements[0]["wall_start"] <= row["time"] <= measurements[-1]["wall_end"]
               for proc in row["proxies"] if proc["role"] == system]
    if proxies:
        info["proxy_peak_rss_mib"] = round(max(p["rss_kib"] for p in proxies) / 1024, 2)
        info["proxy_cpu_percent"] = percentiles([p["cpu_percent"] for p in proxies])
        info["proxy_peak_cpu_percent"] = max(p["cpu_percent"] for p in proxies)
    summary[system] = info
summary["observation"] = {
    "runner_samples":len(os_samples),
    "max_runner_sample_gap_s":round(max(b["time"] - a["time"] for a,b in zip(os_samples,os_samples[1:])),3),
    "max_mlx_runners":max(len(s["large"]) for s in os_samples),
    "initial_completion_pid_always_present":bool(set.intersection(*(set(s["completion_pids"]) for s in os_samples))),
    "ps_attempts":len(ps_samples), "ps_timeouts":sum("unavailable" in s["models"] for s in ps_samples),
    "system_wired_gib":[round(fn(r["wired_bytes"] for r in os_samples) / 1024**3,2) for fn in (min,max)]
}
print(json.dumps(summary,indent=2))
