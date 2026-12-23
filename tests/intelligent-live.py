"""Compare native Ollama and two packaged gateways on private loopback ports.

Uses existing local weights. It sends no model-management writes to the daily
Ollama service and disables pruning in the isolated backend.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import math
import os
import plistlib
from pathlib import Path
import socket
import statistics
import subprocess
import tempfile
import threading
import time
import urllib.request
import urllib.error

ROOT = Path(__file__).resolve().parents[1]
APP_NAME = "Ollama Residency Scheduler.app"
BASELINE = Path(os.getenv("ORS_BASELINE", ROOT / "dist" / APP_NAME))
CANDIDATE = Path(os.getenv("ORS_CANDIDATE", ROOT / "work/build" / APP_NAME))
EXE = "/Applications/Ollama.app/Contents/Resources/ollama"
MAIN = os.getenv("ORS_MAIN", "qwen4:35b-a3b-nvfp4")
SECOND = os.getenv("ORS_SECOND", "muse-glimmer:30b-mxfp8-dflash")
CODE = os.getenv("ORS_COMPLETION", "qwen2.5-coder:7b-base")
EMBED = os.getenv("ORS_EMBEDDING", "bge-m3:latest")
LONG = os.getenv("ORS_CONTEXT_MODEL", "qwen3-coder-next:80b-a3b-q4_K_M")
SAMPLES = int(os.getenv("ORS_SAMPLES", "12"))
def package_version(app, fallback):
    info = app / "Contents/Info.plist"
    return plistlib.loads(info.read_bytes())["CFBundleShortVersionString"] if info.is_file() else fallback


BASELINE_VERSION = os.getenv("ORS_BASELINE_VERSION", package_version(BASELINE, "baseline"))
CANDIDATE_VERSION = os.getenv("ORS_CANDIDATE_VERSION", package_version(CANDIDATE, "candidate"))
SYSTEMS = set(os.getenv("ORS_SYSTEMS", f"native,{BASELINE_VERSION},{CANDIDATE_VERSION}").split(","))
GIB = 1 << 30


def report(**fields):
    print(json.dumps(fields), flush=True)


def endpoint():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def open_request(port, path, data=None, timeout=90):
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}", data=None if data is None else json.dumps(data).encode(),
        headers={"Content-Type": "application/json"},
    )
    return urllib.request.urlopen(request, timeout=timeout)


def api(port, path, data=None, timeout=90):
    with open_request(port, path, data, timeout) as response:
        return json.load(response)


def control(profile, path):
    return json.loads(subprocess.check_output([
        "/usr/bin/curl", "-fsS", "--max-time", "5", "--unix-socket", str(profile / "control.sock"), f"http://localhost/{path}"
    ]))


def wait_until(predicate, seconds=25):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            if value := predicate():
                return value
        except (OSError, ValueError, subprocess.CalledProcessError):
            pass
        time.sleep(0.12)
    raise RuntimeError("Timed out waiting for test service")


@contextmanager
def child(args, env, log):
    with log.open("w") as out:
        process = subprocess.Popen(args, env=env, stdout=out, stderr=out)
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def inventory(port):
    return {row["name"]: row for row in api(port, "/api/ps", timeout=3)["models"]}


def clear(port):
    for name in inventory(port):
        api(port, "/api/generate", {"model": name, "keep_alive": 0, "stream": False})
    wait_until(lambda: not inventory(port))


def chat(name=MAIN, length=16):
    return {
        "model": name, "messages": [{"role": "user", "content":
            "Write a numbered list of 200 different short sentences about tree leaves without an introduction."}],
        "stream": True, "think": False,
        "options": {"num_ctx": 2048, "num_predict": length, "temperature": 0, "seed": 22},
    }


def completion():
    return {"model": CODE, "prompt": "def add(a, b):\n    ", "suffix": "\n\n",
            "stream": True, "options": {"num_ctx": 4096, "num_predict": 12, "temperature": 0, "seed": 22}}


def stream(port, path, body, ready=None, cancel=False):
    start = time.perf_counter()
    first = None
    tokens = 0
    with open_request(port, path, body) as response:
        for line in response:
            row = json.loads(line)
            if row.get("error"):
                raise RuntimeError(row["error"])
            message = row.get("message", {})
            text = row.get("response") or message.get("content") or message.get("thinking") or row.get("thinking")
            if text and first is None:
                first = time.perf_counter()
                if ready:
                    ready.set()
                if cancel:
                    break
            tokens = row.get("eval_count", tokens)
    if first is None:
        raise RuntimeError("No generated tokens")
    end = time.perf_counter()
    return {"first_ms": 1000 * (first - start), "first": first, "total_ms": 1000 * (end - start),
            "tokens": tokens, "end": end}


def embed(port, openai=False):
    start = time.perf_counter()
    path = "/v1/embeddings" if openai else "/api/embed"
    response = api(port, path, {"model": EMBED, "input": "A test document about local retrieval and tree leaves."})
    vector = response["data"][0]["embedding"] if openai else response["embeddings"][0]
    assert len(vector) >= 128
    end = time.perf_counter()
    return {"ms": 1000 * (end - start), "end": end, "dimensions": len(vector)}


def latency(values):
    return {"n": len(values), "mean": round(statistics.mean(values), 2),
            "p50": round(statistics.median(values), 2),
            "p95": round(sorted(values)[math.ceil(0.95 * len(values)) - 1], 2)}


def resources(process):
    readings = []
    for _ in range(4):
        time.sleep(1)
        rss, cpu = subprocess.check_output(
            ["/bin/ps", "-p", str(process.pid), "-o", "rss=,pcpu="], text=True).split()
        readings.append((int(rss) / 1024, float(cpu)))
    return {"count": len(readings), "rss_mib": round(statistics.mean(r[0] for r in readings), 1),
            "cpu_average_pct": round(statistics.mean(r[1] for r in readings), 3)}


def benchmark(label, front, back, process=None, profile=None):
    report(stage="warming", system=label)
    stream(front, "/api/chat", chat())
    stream(front, "/api/generate", completion())
    embed(front)
    assert set(inventory(back)) >= {MAIN, CODE, EMBED}
    assert embed(front, openai=True)["dimensions"] == embed(front)["dimensions"]
    idle = resources(process) if process else None
    code = [stream(front, "/api/generate", completion())["first_ms"] for _ in range(SAMPLES)]
    vectors = [embed(front)["ms"] for _ in range(SAMPLES)]
    main = [stream(front, "/api/chat", chat())["first_ms"] for _ in range(SAMPLES)]
    overlaps = []
    for _ in range(3):
        ready = threading.Event()
        with ThreadPoolExecutor(max_workers=3) as workers:
            started = time.perf_counter()
            generation = workers.submit(stream, front, "/api/chat", chat(length=384), ready)
            assert ready.wait(40)
            lookup = workers.submit(embed, front)
            code_request = workers.submit(stream, front, "/api/generate", completion())
            vector, code_result, long = lookup.result(), code_request.result(), generation.result()
        overlaps.append({
            "embedding_ms": round(vector["ms"], 2), "completion_ms": round(code_result["first_ms"], 2),
            "embedding_before_generation_end": vector["end"] < long["end"],
            "completion_before_generation_end": code_result["end"] < long["end"],
            "model_tokens": long["tokens"], "batch_tasks_per_s": round(3 / (time.perf_counter() - started), 3),
        })
    if label == CANDIDATE_VERSION:
        assert all(row["embedding_before_generation_end"] and row["completion_before_generation_end"] for row in overlaps)
        stream(front, "/api/chat", chat(length=384), cancel=True)
        wait_until(lambda: control(profile, "diagnostics")["active"] == 0)
        assert embed(front)["dimensions"] >= 128
    switch = time.perf_counter()
    if label == "native":
        api(back, "/api/generate", {"model": MAIN, "keep_alive": 0, "stream": False})
        wait_until(lambda: MAIN not in inventory(back))
    switch_request = chat(name=SECOND, length=96)
    switch_request.pop("think")
    switch_request["messages"][0]["content"] = "Explain in a short English sentence why tree leaves are green."
    cold = stream(front, "/api/chat", switch_request)
    rows = inventory(back)
    assert MAIN not in rows and set(rows) >= {SECOND, CODE, EMBED}
    report(system=label, main_warm_first_ms=latency(main), completion_warm_first_ms=latency(code),
           embedding_warm_ms=latency(vectors), concurrent=overlaps, switch_first_ms=round(1000 * (cold["first"] - switch), 2),
           idle_gateway=idle, switched=True)


def context_forecast(native, resources_dir):
    if LONG not in {item["name"] for item in api(native, "/api/tags")["models"]}:
        report(long_context="model-not-installed")
        return None
    tag = next(item for item in api(native, "/api/tags")["models"] if item["name"] == LONG)
    detail = api(native, "/api/show", {"model": LONG})
    script = """
        import { readFileSync } from 'node:fs';
        import { classify, defaults, predictedMemory, macMemory, admit } from './policy.mjs';
        const {tag, detail} = JSON.parse(readFileSync(0, 'utf8'));
        const model = classify(tag, detail, defaults());
        const context = 262144;
        const estimate = predictedMemory(model, {context});
        const host = await macMemory(true);
        let admission = 'fits measured headroom';
        try { admit(model, host, defaults(), {context}); }
        catch (error) { admission = error.status + ': ' + error.message; }
        console.log(JSON.stringify({context, kvHeads: model.kvHeads, weights: tag.size, estimate, host, admission}));
    """
    observation = subprocess.check_output(["node", "--input-type=module", "-e", script], input=json.dumps(
        {"tag": tag, "detail": detail}), cwd=resources_dir, text=True, timeout=10)
    reading = json.loads(observation)
    report(long_context=reading)
    return reading


def verify_long_context(front, back, resources_dir):
    for name in inventory(back):
        if name != CODE:
            api(front, "/api/generate", {"model": name, "keep_alive": 0, "stream": False})
    measured = context_forecast(back, resources_dir)
    if measured is None:
        return
    estimate = measured["estimate"]
    headroom = measured["host"]["available"]
    viable = measured["host"]["pressure"] == "normal" and headroom >= estimate["peak"] + 12 * GIB + 2 * GIB
    if not viable:
        report(long_context_live="skipped for measured headroom", peak=estimate["peak"], available=headroom)
        return
    try:
        response = api(front, "/api/generate", {"model": LONG, "prompt": "Return OK.", "stream": False,
            "options": {"num_ctx": 262144, "num_predict": 2, "temperature": 0}}, timeout=240)
    except urllib.error.HTTPError as error:
        if error.code not in (503, 507):
            raise
        report(long_context_live="safely refused", status=error.code)
        return
    runner = inventory(back)[LONG]
    assert runner["context_length"] == 262144 and response.get("eval_count", 0) > 0
    report(long_context_live="completed", requested=262144, actual=runner["context_length"],
           runner_bytes=runner["size"], predicted_runtime=estimate["runtime"],
           estimated_peak=estimate["peak"], eval_count=response["eval_count"])


def main():
    if BASELINE_VERSION == CANDIDATE_VERSION or BASELINE.resolve() == CANDIDATE.resolve():
        raise RuntimeError("Choose separate baseline and candidate builds and distinct version labels")
    with tempfile.TemporaryDirectory(prefix="ors-live-", dir="/private/tmp") as folder:
        data = Path(folder)
        back = endpoint()
        env = dict(os.environ, OLLAMA_HOST=f"127.0.0.1:{back}", OLLAMA_NO_CLOUD="1", OLLAMA_NOPRUNE="1",
                   OLLAMA_KEEP_ALIVE="-1", OLLAMA_MAX_LOADED_MODELS="8", OLLAMA_NUM_PARALLEL="1",
                   OLLAMA_CONTEXT_LENGTH="4096")
        with child([EXE, "serve"], env, data / "backend.log"):
            version = wait_until(lambda: api(back, "/api/version", timeout=1))["version"]
            tags = {item["name"]: item for item in api(back, "/api/tags")["models"]}
            assert {MAIN, SECOND, CODE, EMBED} <= set(tags)
            native_monitor = CANDIDATE / "Contents/Resources/memory-monitor.node"
            if not native_monitor.is_file():
                raise RuntimeError("Use a candidate built with the native memory monitor for this hardware test")
            reading = json.loads(subprocess.check_output(["node", "-e",
                "console.log(JSON.stringify(require(process.argv[1]).sample()))", str(native_monitor)]))
            expected = 1.25 * (max(tags[MAIN]["size"], tags[SECOND]["size"]) + tags[CODE]["size"] +
                               tags[EMBED]["size"]) + 12 * GIB
            if reading["pressure"] != "normal" or reading["available"] < expected:
                raise RuntimeError("Insufficient measured headroom for the isolated comparison")
            report(backend_version=version, started=datetime.now(timezone.utc).isoformat())
            context_forecast(back, CANDIDATE / "Contents/Resources")
            for label, app in [("native", None), (BASELINE_VERSION, BASELINE), (CANDIDATE_VERSION, CANDIDATE)]:
                if label not in SYSTEMS:
                    continue
                if app is None:
                    benchmark(label, back, back)
                else:
                    front = endpoint()
                    profile = data / label
                    profile.mkdir(mode=0o700)
                    cfg = {"maxResident": 2, "reserveGiB": 12, "workMode": "performance", "idleSeconds": -1,
                           "queueTimeoutSeconds": 120, "autocomplete": CODE,
                           "groups": {"llm": 1, "embedding": 1, "autocomplete": 1, "reranker": 1, "auxiliary": 1},
                           "models": {}}
                    (profile / "settings.json").write_text(json.dumps(cfg))
                    gateway_env = dict(os.environ, RESIDENCY_HOME=str(profile), RESIDENCY_PORT=str(front),
                                       RESIDENCY_BACKEND_PORT=str(back), RESIDENCY_STARTUP="manual")
                    gateway_env["RESIDENCY_BACKEND_CONFIG"] = json.dumps(
                        {"managed": True, "context": 4096, "parallel": 1, "maxRunners": 8})
                    with child(["node", str(app / "Contents/Resources/scheduler.mjs")], gateway_env, data / (label + ".log")) as gateway:
                        wait_until(lambda: api(front, "/api/version", timeout=2))
                        wait_until(lambda: CODE in inventory(back))
                        benchmark(label, front, back, gateway, profile)
                        if label == CANDIDATE_VERSION and os.getenv("ORS_LIVE_LONG") == "1":
                            verify_long_context(front, back, app / "Contents/Resources")
                clear(back)


if __name__ == "__main__":
    main()
