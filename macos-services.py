#!/usr/bin/env python3
"""Install or remove the two user LaunchAgents for the local Ollama scheduler."""
import argparse
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import time
import urllib.request

ROOT = Path(__file__).resolve().parent
AGENTS = Path.home() / "Library/LaunchAgents"
RUNTIME = Path.home() / "Library/Application Support/Ollama Residency Scheduler"
LOGS = RUNTIME / "logs"
OLLAMA = "/Applications/Ollama.app/Contents/Resources/ollama"
NODE = "/usr/local/bin/node"
DOMAIN = f"gui/{os.getuid()}"
BACKEND = "com.xyc.ollama-residency.backend"
GATEWAY = "com.xyc.ollama-residency.gateway"

JOBS = {
    BACKEND: (
        [OLLAMA, "serve"],
        {"OLLAMA_HOST": "127.0.0.1:11435", "OLLAMA_MAX_LOADED_MODELS": "2", "OLLAMA_NO_CLOUD": "1"},
    ),
    GATEWAY: (
        [NODE, str(RUNTIME / "scheduler.mjs")],
        {"RESIDENCY_PORT": "11434", "RESIDENCY_BACKEND_PORT": "11435"},
    ),
}


def plist_path(label):
    return AGENTS / f"{label}.plist"


def run(*args, check=True):
    return subprocess.run(args, check=check)


def launch(label):
    run("/bin/launchctl", "bootstrap", DOMAIN, str(plist_path(label)))


def stop(label):
    run("/bin/launchctl", "bootout", f"{DOMAIN}/{label}", check=False)


def ready(url, marker):
    for _ in range(50):
        try:
            with urllib.request.urlopen(url, timeout=1) as response:
                if marker(response):
                    return
        except OSError:
            pass
        time.sleep(0.2)
    raise RuntimeError(f"Service did not start at {url}")


def config(label):
    command, environment = JOBS[label]
    return {
        "Label": label,
        "ProgramArguments": command,
        "EnvironmentVariables": environment,
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 5,
        "WorkingDirectory": str(RUNTIME),
        "StandardOutPath": str(LOGS / f"{label}.log"),
        "StandardErrorPath": str(LOGS / f"{label}.log"),
    }


def install():
    if any(plist_path(label).exists() for label in JOBS):
        raise RuntimeError("A scheduler LaunchAgent already exists")
    for path in (NODE, OLLAMA):
        if not os.access(path, os.X_OK):
            raise RuntimeError(f"Missing executable: {path}")
    for port in (11434, 11435):
        result = subprocess.run(
            ["/usr/sbin/lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN"],
            capture_output=True, check=False,
        )
        if result.returncode == 0:
            raise RuntimeError(f"Port {port} is already in use")
    RUNTIME.mkdir(mode=0o700, exist_ok=True)
    LOGS.mkdir(mode=0o700, exist_ok=True)
    pending = RUNTIME / ".scheduler.mjs.installing"
    shutil.copyfile(ROOT / "scheduler.mjs", pending)
    pending.chmod(0o600)
    pending.replace(RUNTIME / "scheduler.mjs")
    created = []
    started = []
    try:
        for label in JOBS:
            with plist_path(label).open("xb") as output:
                created.append(label)
                plistlib.dump(config(label), output)
            run("/usr/bin/plutil", "-lint", str(plist_path(label)))
        launch(GATEWAY)
        started.append(GATEWAY)
        launch(BACKEND)
        started.append(BACKEND)
        ready("http://127.0.0.1:11434/api/version", lambda response: response.headers.get("X-Ollama-Residency") == "1")
    except BaseException:
        for label in reversed(started):
            stop(label)
        for label in created:
            plist_path(label).unlink()
        raise


def remove():
    for label in (GATEWAY, BACKEND):
        path = plist_path(label)
        if path.exists():
            if plistlib.loads(path.read_bytes()) != config(label):
                raise RuntimeError(f"LaunchAgent changed since install: {path}")
            stop(label)
            path.unlink()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("install", "remove"))
    action = parser.parse_args().action
    (install if action == "install" else remove)()
