"""Use two real, initially closed macOS applications, a private model store and a local test registry."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib, json, os, re, secrets, signal, socket, subprocess, tempfile, threading, time, urllib.request

root = Path(__file__).resolve().parents[1]
profile = "test-lifecycle-" + str(os.getpid())
service = root/"dist/Ollama Residency Scheduler.app/Contents/Resources/service.mjs"
support = Path.home()/"Library/Application Support"/("Ollama Residency Manager "+profile)
domain = "gui/"+str(os.getuid())+"/org.ollama-residency.manager."+profile
temp = tempfile.TemporaryDirectory(prefix="ors-lifecycle-")
env = dict(os.environ, ORS_TEST_PROFILE=profile, ORS_TEST_MODELS=temp.name+"/models")
def command(*args):
    return subprocess.check_output(args, env=env, text=True, timeout=100).strip()
def cli(*args): return command("node", str(service), *args)
def jobpid():
    r=subprocess.run(["launchctl","print",domain+".gateway"],text=True,capture_output=True)
    m=re.search(r"(?m)^\s*pid = (\d+)$",r.stdout)
    return int(m[1]) if m else None
def expect(fn, seconds=30):
    end=time.monotonic()+seconds
    while time.monotonic()<end:
        if value:=fn(): return value
        time.sleep(.25)
    raise RuntimeError("Timed out waiting for "+str(fn))
def port():
    with socket.socket() as s:s.bind(("127.0.0.1",0));return s.getsockname()[1]
front,back=port(),port()
assert front!=back
def api(path,body=None):
    r=urllib.request.Request("http://127.0.0.1:"+str(front)+path,data=None if body is None else json.dumps(body).encode(),
                             headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(r, timeout=180) as response:return json.load(response)
def control(action):
    return command("curl","--unix-socket",str(support/"control.sock"),"-s","-w"," %{http_code}","-X","POST","http://localhost/"+action)
def digest(data):return "sha256:"+hashlib.sha256(data).hexdigest()
class Registry(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def serve(self,body):
        path=self.path.split("?")[0]
        if "/manifests/" in path: data=manifest
        elif digest(blob) in path: data=blob
        elif digest(config) in path: data=config
        else: self.send_error(404);return
        if body and "/blobs/" in path:
            self.send_response(307)
            self.send_header("Location", "http://127.0.0.1:"+str(self.server.server_port)+"/storage/"+digest(data))
            self.end_headers()
            return
        request_range=self.headers.get("Range")
        if request_range and data is blob:
            match=re.fullmatch(r"bytes=(\d+)-(\d*)",request_range)
            assert match,request_range
            start=int(match[1]); end=int(match[2]) if match[2] else len(data)-1
            self.send_response(206)
            self.send_header("Content-Range",f"bytes {start}-{end}/{len(data)}")
            payload=data[start:end+1]
        else:
            self.send_response(200)
            payload=data
        if not request_range and "/storage/" in path:
            self.send_header("Location", "http://127.0.0.1:"+str(self.server.server_port)+path)
        self.send_header("Accept-Ranges","bytes")
        self.send_header("Content-Type","application/vnd.docker.distribution.manifest.v2+json" if data is manifest else "application/octet-stream")
        self.send_header("Content-Length",str(len(payload)))
        self.send_header("Docker-Content-Digest",digest(data))
        self.end_headers()
        if body:
            if data is blob and request_range:
                downloading.set()
                # Ollama retries stalled transfers; deliver real progress throughout the test.
                for offset in range(0,len(payload),256):
                    self.wfile.write(payload[offset:offset+256]); self.wfile.flush()
                    if not hold.is_set(): hold.wait(0.9)
            else: self.wfile.write(payload)
    def do_HEAD(self):self.serve(False)
    def do_GET(self):self.serve(True)
blob=b"local download verification fixture"*1024
config=b'{"model_format":"gguf","model_family":"fixture","rootfs":{"type":"layers","diff_ids":[]}}'
def layer(data,typ):return {"mediaType":typ,"digest":digest(data),"size":len(data)}
manifest=json.dumps({"schemaVersion":2,"mediaType":"application/vnd.docker.distribution.manifest.v2+json",
    "config":layer(config,"application/vnd.docker.container.image.v1+json"),
    "layers":[layer(blob,"application/vnd.ollama.image.model")]}).encode()
downloading,hold=threading.Event(),threading.Event()
registry=ThreadingHTTPServer(("127.0.0.1",0),Registry)
threading.Thread(target=registry.serve_forever,daemon=True).start()
def printcase(**kw):print(json.dumps(kw),flush=True)
def main_pid(name):
    r=subprocess.run(["pgrep","-x",name],capture_output=True,text=True)
    return r.stdout.strip()
oc="/Applications/OpenCode.app"
code="/Applications/Visual Studio Code.app/Contents/MacOS/Code"
oc_exe=command("/usr/libexec/PlistBuddy","-c","Print CFBundleExecutable",oc+"/Contents/Info.plist")
def oc_pid():
    proc=subprocess.check_output(["ps","-axo","pid=,comm="],text=True)
    return next((int(line.split()[0]) for line in proc.splitlines() if line.strip().endswith(oc+"/Contents/MacOS/"+oc_exe)),None)
assert not oc_pid() and not main_pid("Code"), "Run when OpenCode and VS Code are closed"
installed=False; opened=None; vscode=None
marker_env = "ORS_LIFECYCLE_TEST=" + secrets.token_hex(16)
def stop_private_opencode_service():
    # Desktop may leave a detached CLI service. Match only the inherited per-run marker.
    procs=subprocess.check_output(["ps","-axo","pid=,comm="],text=True)
    for line in procs.splitlines():
        fields=line.strip().split(None,1)
        if len(fields)!=2 or not fields[1].endswith("/opencode-cli"):continue
        pid=int(fields[0])
        args=subprocess.run(["ps","eww","-p",str(pid),"-o","command="],capture_output=True,text=True).stdout
        if marker_env in args.split():os.kill(pid,signal.SIGTERM)

try:
    cli("install",str(front),str(back),"demand",json.dumps(["ai.opencode.desktop","com.microsoft.VSCode"]))
    installed=True
    expect(lambda:(support/"workspace.json").exists())
    assert not jobpid()
    command("open","-g","--env",marker_env,"-a",oc)
    opened=expect(oc_pid)
    pid=expect(jobpid)
    assert api("/api/version")["version"]
    printcase(opencode_woke_gateway=True)
    extension=Path(temp.name)/"extension"
    extension.mkdir()
    (extension/"package.json").write_text(json.dumps({"name":"scheduler-lifecycle-probe","publisher":"local",
        "version":"1.0.0","engines":{"vscode":"^1.90.0"},"activationEvents":["*"],"main":"./extension.cjs"}))
    marker=Path(temp.name)/"editor-result"
    (extension/"extension.cjs").write_text("exports.activate=async()=>{const r=await fetch("+
        json.dumps("http://127.0.0.1:"+str(front)+"/api/version")+");require('node:fs').writeFileSync("+
        json.dumps(str(marker))+",JSON.stringify(await r.json()));};")
    vscode=subprocess.Popen([code,"--user-data-dir="+temp.name+"/vscode","--extensions-dir="+temp.name+"/extensions",
        "--disable-updates","--skip-welcome","--extensionDevelopmentPath="+str(extension)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    expect(lambda:marker.exists(),60)
    # Only terminate the instances started by this test. Do not touch another session.
    os.kill(opened,signal.SIGTERM);expect(lambda:oc_pid()!=opened);opened=None
    assert jobpid()==pid and json.loads(marker.read_text())["version"]
    printcase(vscode_extension_api=True, gateway_retained_after_opencode_exit=True)
    with ThreadPoolExecutor(1) as ex:
        pull=ex.submit(api,"/api/pull",{"model":"127.0.0.1:"+str(registry.server_port)+"/library/ors-fixture:latest","insecure":True,"stream":False})
        try:
            if not downloading.wait(12):
                if pull.done():
                    try: printcase(pull_response=pull.result())
                    except urllib.error.HTTPError as e: printcase(pull_error=e.read().decode())
                raise RuntimeError("Fixture download did not reach the local registry")
            vscode.terminate();vscode.wait(timeout=12);vscode=None
            expect(lambda:not json.loads((support/"workspace.json").read_text())["running"])
            time.sleep(93)
            assert jobpid()==pid and control("drain").endswith("409")
            printcase(download_protected_beyond_debounce=True)
        finally: hold.set()
        assert pull.result()["status"]=="success"
    expect(lambda:not jobpid(),105)
    printcase(idle_stopped=True)
    assert api("/api/version")["version"]
    printcase(api_wake=True)
    # Updating associated applications must preserve both jobs and their helpers.
    observer = command("launchctl", "print", domain+".workspace")
    observer_pid = re.search(r"(?m)^\s*pid = (\d+)$", observer)[1]
    gateway_before = jobpid()
    registered = json.loads((support/"installation.json").read_text())["jobs"]
    cli("configure","demand",json.dumps(["com.apple.finder"]))
    expect(lambda:json.loads((support/"workspace.json").read_text())["running"])
    observer_after = command("launchctl", "print", domain+".workspace")
    assert re.search(r"(?m)^\s*pid = (\d+)$", observer_after)[1] == observer_pid
    assert jobpid() == gateway_before
    assert json.loads((support/"installation.json").read_text())["jobs"] == registered
    cli("configure","demand",json.dumps(["com.apple.finder"]))
    assert jobpid() == gateway_before
    printcase(association_update_kept_gateway_and_observer=True)
    cli("configure","manual","[]")
    assert not jobpid()
    try:
        socket.create_connection(("127.0.0.1",front),timeout=.5).close()
        raise AssertionError("Manual mode woke on connection")
    except ConnectionRefusedError:pass
    cli("start");assert jobpid() and api("/api/version")["version"]
    cli("stop");assert not jobpid()
    cli("configure","login","[]");assert jobpid() and api("/api/version")["version"]
    printcase(manual_start_stop=True,login_bootstrap=True)
finally:
    hold.set()
    if opened and opened==oc_pid():os.kill(opened,signal.SIGTERM)
    if vscode and vscode.poll() is None:vscode.terminate();vscode.wait(timeout=12)
    stop_private_opencode_service()
    if installed:cli("remove")
    registry.shutdown()
    temp.cleanup()
