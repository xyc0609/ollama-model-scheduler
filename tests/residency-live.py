"""Hardware acceptance against an isolated, packaged launchd service on unused ports.
Set ORS_MAIN, ORS_SECOND, ORS_COMPLETION to three installed, distinct model names.
"""
import json
import os
from pathlib import Path
import socket
import subprocess
import time
import urllib.request
from datetime import datetime, timezone

project = Path(__file__).resolve().parents[1]
main, second, small = [os.environ[k] for k in ("ORS_MAIN", "ORS_SECOND", "ORS_COMPLETION")]
profile = "test-residency-" + str(os.getpid())
env = dict(os.environ, ORS_TEST_PROFILE=profile)
support = Path.home() / "Library/Application Support" / ("Ollama Residency Manager " + profile)
service = project / "dist/Ollama Residency Scheduler.app/Contents/Resources/service.mjs"

def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]

front, back = free_port(), free_port()
assert front != back
def command(*args):
    return subprocess.check_output(args, text=True, env=env, timeout=150)
def ctl(route, body=None):
    args = ["/usr/bin/curl", "-fsS", "--max-time", "150", "--unix-socket", str(support/"control.sock")]
    if body is not None: args += ["-H","Content-Type: application/json","-d",json.dumps(body)]
    return json.loads(command(*args, "http://localhost/"+route))
def api(port, path, body=None):
    request = urllib.request.Request("http://127.0.0.1:"+str(port)+path,
        data=json.dumps(body).encode() if body is not None else None, headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(request, timeout=180) as r: return json.load(r)
def residents(): return {m["name"]:m for m in api(back,"/api/ps")["models"]}
def output(**kw): print(json.dumps(kw),flush=True)
def infer(model, native, supplied):
    if native:
        return api(front,"/api/generate",{"model":model,"prompt":"Say OK.","stream":False,
            "keep_alive":supplied,"options":{"num_ctx":2048,"num_predict":2}})
    return api(front,"/v1/chat/completions",{"model":model,"messages":[{"role":"user","content":"Say OK."}],
        "stream":False,"max_tokens":2,"keep_alive":supplied})
def lease(model):
    t = datetime.fromisoformat(residents()[model]["expires_at"].replace("Z","+00:00"))
    return (t - datetime.now(timezone.utc)).total_seconds()
def change(mode):
    config = ctl("status")["settings"]
    config.update(workMode=mode,autocomplete=small)
    ctl("settings",config)
def wait_empty(mode, seconds):
    deadline = time.time() + seconds + 40
    while time.time() < deadline:
        current = residents()
        if main not in current:
            assert small in current
            events = ctl("status")["activity"]
            last = next(r for r in reversed(events) if r["event"] == "finished" and r.get("model") == main.lower())
            release = next(r for r in reversed(events) if r["event"] == "unloaded" and
                           r.get("reason") == "idle-timeout" and main in r.get("models", []))
            stamp = lambda row: datetime.fromisoformat(row["at"].replace("Z", "+00:00"))
            elapsed = (stamp(release) - stamp(last)).total_seconds()
            assert seconds - 1 <= elapsed <= seconds + 12, (mode, elapsed)
            return round(elapsed, 2)
        time.sleep(2)
    raise RuntimeError(f"{mode} did not release the main model")

command("node",str(service),"install",str(front),str(back),"login")
try:
    output(profile=profile,front=front,back=back)
    change("performance")
    infer(main,True,0)
    assert lease(main)>86400 and lease(small)>86400
    infer(second,False,1)
    native_lease=round(lease(second))
    output(openai_performance_seconds=native_lease, residents=list(residents()))
    assert native_lease>86400 and set(residents())=={small,second}
    change("eco")
    infer(main,True,-1)
    output(eco_released_after_s=wait_empty("eco", 180))
    change("balanced")
    infer(main,False,0)
    output(balanced_released_after_s=wait_empty("balanced", 900), remaining=list(residents()))
finally:
    command("node",str(service),"remove")
