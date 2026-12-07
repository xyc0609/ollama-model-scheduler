"""Verify launchd socket ownership and backend recovery on unused test ports."""
from pathlib import Path
import errno
import json
import os
import re
import socket
import subprocess
import time
import urllib.request

root = Path(__file__).resolve().parents[1]
profile = "test-recovery-" + str(os.getpid())
env = dict(os.environ, ORS_TEST_PROFILE=profile)
service = root / "dist/Ollama Residency Scheduler.app/Contents/Resources/service.mjs"

def command(*args):
    return subprocess.check_output(args, env=env, text=True, timeout=90).strip()

def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]

front, back = free_port(), free_port()
assert front != back
domain = "gui/" + str(os.getuid()) + "/org.ollama-residency.manager." + profile
def pid(job):
    info = command("/bin/launchctl", "print", domain+"."+job)
    return int(re.search(r"(?m)^\s*pid = (\d+)", info)[1])
def api(path, body=None):
    url = "http://127.0.0.1:" + str(front) + path
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(req, timeout=65) as r:
        assert r.headers.get("X-Ollama-Residency") == "1"
        return json.load(r)

installed = False
try:
    command("node", str(service), "install", str(front), str(back))
    installed = True
    gateway_pid = pid("gateway")
    version = api("/api/version")["version"]
    command("/bin/launchctl","kill","SIGKILL",domain+".gateway")
    checks = 0
    for _ in range(18):
        with socket.socket() as other:
            try: other.bind(("127.0.0.1",front))
            except OSError as e:
                if e.errno != errno.EADDRINUSE: raise
                checks += 1
            else: raise RuntimeError("Competing listener acquired the public port")
        time.sleep(.1)
    assert api("/api/version")["version"] == version and pid("gateway") != gateway_pid
    backend_pid = pid("backend")
    command("/bin/launchctl","kill","SIGKILL",domain+".backend")
    start = time.monotonic()
    reply = api("/api/embed",{"model":"bge-m3:latest","input":"local recovery verification"})
    assert len(reply["embeddings"][0]) == 1024 and pid("backend") != backend_pid
    print(json.dumps({"competing_binds_refused":checks,"new_gateway":True,"new_backend":True,
                      "first_inference_seconds":round(time.monotonic()-start,2),"embedding_dimensions":1024}))
finally:
    if installed:
        command("node",str(service),"remove")
