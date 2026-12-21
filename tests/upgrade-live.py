"""Exercise the packaged upgrade and restoration with private launchd jobs."""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import tempfile
import time

from importlib.util import module_from_spec, spec_from_file_location

spec = spec_from_file_location("live", Path(__file__).with_name("intelligent-live.py"))
live = module_from_spec(spec)
spec.loader.exec_module(live)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def save_fixture_models(folder):
    source = Path(os.getenv("OLLAMA_MODELS", Path.home() / ".ollama/models"))
    manifest = Path("manifests/registry.ollama.ai/library/bge-m3/latest")
    dest = folder / manifest
    dest.parent.mkdir(parents=True)
    shutil.copyfile(source / manifest, dest)
    (folder / "blobs").mkdir()
    data = json.loads(dest.read_text())
    for layer in [data["config"], *data["layers"]]:
        name = layer["digest"].replace(":", "-")
        blob = folder / "blobs" / name
        if not blob.exists():
            os.link(source / "blobs" / name, blob)


def main():
    name = "test-intelligent-" + secrets.token_hex(4)
    support = Path.home() / "Library/Application Support"
    daily = support / "Ollama Residency Manager"
    root = support / ("Ollama Residency Manager " + name)
    settings = root / "settings.json"
    gateway = f"gui/{os.getuid()}/org.ollama-residency.manager.{name}.gateway"
    backend = gateway.removesuffix(".gateway") + ".backend"
    front, back = live.endpoint(), live.endpoint()
    assert front != back and not root.exists()
    daily_files = [p for p in (daily / "settings.json", daily / "startup.json", daily / "installation.json") if p.exists()]
    before_daily = {path: digest(path) for path in daily_files}
    app_path = "Contents/Resources"
    candidate, baseline = live.CANDIDATE / app_path, live.BASELINE / app_path

    def pid(label):
        result = subprocess.run(["/bin/launchctl", "print", label], capture_output=True, text=True, timeout=5)
        found = re.search(r"^\s*pid = (\d+)$", result.stdout, re.M)
        return int(found[1]) if found else None

    def cli(package, *args, ok=True, input=None):
        result = subprocess.run(["node", str(package / "service.mjs"), *map(str, args)],
                                env=env, capture_output=True, text=True, timeout=130, input=input)
        if ok and result.returncode != 0:
            raise RuntimeError(result.stderr.strip())
        return result

    def embedding():
        response = live.api(front, "/api/embed", {"model": "bge-m3:latest", "input": "isolated recovery check"})
        return len(response["embeddings"][0])

    def private(route, payload):
        return json.loads(subprocess.check_output(["/usr/bin/curl", "-fsS", "--max-time", "20",
            "--unix-socket", str(root / "control.sock"), "-H", "Content-Type: application/json",
            "--data-binary", json.dumps(payload), "http://localhost/" + route], text=True))

    def verify_controls():
        exported = json.loads(cli(candidate, "config-export").stdout)
        invalid = cli(candidate, "config-import", ok=False, input='{"schema":842}')
        assert invalid.returncode != 0 and json.loads(cli(candidate, "config-export").stdout) == exported
        imported = json.loads(json.dumps(exported))
        imported["settings"]["workMode"] = "adaptive"
        imported["settings"]["appPriorities"] = {"org.example.probe": 8}
        imported["associatedApps"] = ["org.example.probe"]
        cli(candidate, "config-validate", input=json.dumps(imported))
        cli(candidate, "config-import", input=json.dumps(imported))
        applied = json.loads(cli(candidate, "config-export").stdout)
        assert applied["settings"]["workMode"] == "adaptive" and applied["associatedApps"] == imported["associatedApps"]
        adaptive = live.control(root, "status")["adaptive"]
        assert adaptive["state"]
        token = private("caller", {"app": "org.example.probe"})["token"]
        assert token.startswith("ors_") and token not in cli(candidate, "config-export").stdout
        assert private("caller", {"app": "org.example.probe", "revoke": True})["revoked"]
        assert embedding() == 1024
        assert private("performance", {"model": "bge-m3:latest", "hours": 1})["successful"] >= 1
        assert private("resources", {"action": "pause"})["paused"]
        try:
            embedding()
        except live.urllib.error.HTTPError as error:
            assert error.code == 503
        else:
            raise AssertionError("A paused scheduler accepted new inference")
        private("resources", {"action": "completion-only"})
        live.wait_until(lambda: not live.inventory(back), seconds=25)
        assert not private("resources", {"action": "resume"})["paused"]
        assert embedding() == 1024
        cli(candidate, "config-restore")
        assert json.loads(cli(candidate, "config-export").stdout) == exported
        live.report(stage="adaptive-controls", config_roundtrip=True, invalid_rejected=True, caller_key_private=True,
                    power=adaptive.get("power"), statistics=True, pause_release_resume=True)

    with tempfile.TemporaryDirectory(prefix="ors-upgrade-", dir="/private/tmp") as folder:
        stage = Path(folder)
        models = stage / "models"
        save_fixture_models(models)
        env = dict(os.environ, ORS_TEST_PROFILE=name, ORS_TEST_MODELS=str(models))
        root.mkdir(mode=0o700)
        settings.write_text(json.dumps({"maxResident": 2, "reserveGiB": 8, "workMode": "performance",
            "idleSeconds": -1, "queueTimeoutSeconds": 180, "autocomplete": "",
            "groups": {"llm": 1, "embedding": 1, "autocomplete": 1, "reranker": 1, "auxiliary": 1},
            "models": {"bge-m3:latest": {"displayName": "Private fixture", "purpose": "Isolated test"}}}))
        settings.chmod(0o600)
        state_path = root / "installation.json"
        original_settings = settings.read_bytes()
        try:
            cli(baseline, "install", front, back, "login")
            original_state = state_path.read_bytes()
            original_backend = pid(backend)
            assert original_backend and embedding() == 1024
            live.report(stage="baseline-ready", registered=True)

            broken = stage / "fault" / app_path
            shutil.copytree(candidate.parent, broken.parent)
            scheduler = broken / "scheduler.mjs"
            scheduler.write_text(scheduler.read_text().replace('"GET /diagnostics"', '"GET /disabled-diagnostics"'))
            result = cli(broken, "upgrade", ok=False)
            assert result.returncode != 0, "A candidate with a failed health check was accepted"
            assert json.loads(state_path.read_bytes()) == json.loads(original_state)
            assert pid(backend) == original_backend and settings.read_bytes() == original_settings
            live.wait_until(lambda: live.api(front, "/api/version", timeout=2))
            assert embedding() == 1024
            live.report(stage="failed-upgrade", rolled_back=True, backend_preserved=True, settings_preserved=True)

            cli(candidate, "upgrade")
            assert pid(backend) == original_backend and settings.read_bytes() == original_settings
            assert "bge-m3:latest" in live.inventory(back)
            assert live.control(root, "diagnostics")["backendVersion"]
            diagnostics = json.loads(cli(candidate, "diagnose").stdout)
            assert diagnostics["checks"]["gateway"] == diagnostics["checks"]["backend"] == "healthy"
            assert "Private fixture" not in json.dumps(diagnostics)
            live.report(stage="upgrade", backend_preserved=True, resident_preserved=True, redacted_diagnostics=True)
            if json.loads(state_path.read_bytes())["version"] >= 7:
                verify_controls()

            old_gateway = pid(gateway)
            subprocess.run(["/bin/launchctl", "kill", "SIGKILL", gateway], check=True)
            assert live.wait_until(lambda: pid(gateway) not in (None, old_gateway)) and embedding() == 1024
            assert pid(backend) == original_backend
            subprocess.run(["/bin/launchctl", "kill", "SIGKILL", backend], check=True)
            assert live.wait_until(lambda: pid(backend) not in (None, original_backend)) and embedding() == 1024
            live.report(stage="recovery", gateway_restarted=True, backend_restarted=True, embedding_dimensions=1024)

            cli(candidate, "configure", "demand", "[]")
            assert embedding() == 1024 and pid(gateway)
            start = time.monotonic()
            live.wait_until(lambda: not pid(gateway), seconds=100)
            live.report(stage="on-demand", idle_stop_seconds=round(time.monotonic() - start, 2))
            cli(candidate, "configure", "manual", "[]")
            assert not pid(gateway)
            cli(candidate, "start")
            assert embedding() == 1024
            cli(candidate, "stop")
            assert not pid(gateway) and not pid(backend)
            live.report(stage="manual", start_stop=True)
        finally:
            if state_path.exists():
                cli(candidate, "remove")
            assert not pid(gateway) and not pid(backend) and not state_path.exists()
            shutil.rmtree(root)
            assert all(digest(path) == want for path, want in before_daily.items())
            live.report(stage="cleanup", daily_files_unchanged=True, test_jobs_removed=True)


if __name__ == "__main__":
    main()
