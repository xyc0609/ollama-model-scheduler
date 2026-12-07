"""Real single-backend comparison. Run only in an exclusive test window.
OLLAMA backend, reference proxy and candidate proxy must already be running.
Never removes user models. An interrupted run can be resumed after checking /api/ps.
"""
import concurrent.futures
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time
import urllib.request

Q = os.environ.get("BENCH_Q", "qwen3.8:27b-mlx-bf16")
M = os.environ.get("BENCH_M", "muse-glimmer:30b-mxfp8-dflash")
SMALL = os.environ.get("BENCH_SMALL", "qwen2.5-coder:7b-base")
NATIVE = os.environ.get("BENCH_NATIVE", "http://127.0.0.1:11435")
CANDIDATE = os.environ.get("BENCH_CANDIDATE", "http://127.0.0.1:11434")
REFERENCE = os.environ.get("BENCH_REFERENCE", "http://127.0.0.1:18737")
OUT = Path(os.environ["BENCH_OUTPUT"])
OUT.mkdir(parents=True, exist_ok=True)
http = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def request(url, path, body=None, timeout=180):
    data = None if body is None else json.dumps(body).encode()
    return http.open(urllib.request.Request(url+path,data=data,headers={"content-type":"application/json"}),timeout=timeout)

def call(url,path,body=None,timeout=180):
    with request(url,path,body,timeout) as response:
        return json.load(response)

def residents():
    return {r["name"]:r for r in call(NATIVE,"/api/ps")["models"]}

def clear_shared():
    for name in residents():
        if name==SMALL:continue
        if name not in {Q,M,"bge-m3:latest"}:raise RuntimeError("Unexpected resident; stopping test")
        call(NATIVE,"/api/generate",{"model":name,"stream":False,"keep_alive":0})
        deadline=time.monotonic()+60
        while name in residents():
            if time.monotonic()>deadline:raise RuntimeError("Could not confirm unload")
            time.sleep(.15)

def generate(url,model,small=False):
    prompt="<|fim_prefix|>def add(a,b):\n    <|fim_suffix|>\n<|fim_middle|>" if small else "Say OK."
    body={"model":model,"prompt":prompt,"stream":True,
          "options":{"num_ctx":2048,"num_predict":8,"temperature":0,"seed":42}}
    if small:body.update(raw=True,keep_alive=-1)
    else:
        body["think"]=False
        body["messages"]=[{"role":"user","content":body.pop("prompt")}]
        body["options"]["num_predict"]=128
    wall=time.time();start=time.monotonic();first=None;end=None
    with request(url,"/api/generate" if small else "/api/chat",body) as r:
        for line in r:
            item=json.loads(line)
            if item.get("error"):raise RuntimeError(item["error"])
            if first is None and (item.get("response") or item.get("thinking") or item.get("message",{}).get("content") or item.get("message",{}).get("thinking")):first=time.monotonic()
            if item.get("done"):end=item
    if first is None or not end:raise RuntimeError(f"Incomplete stream for {model}: reason={(end or {}).get('done_reason')}, tokens={(end or {}).get('eval_count')}")
    return {"wall_start":wall,"wall_end":time.time(),"ttft_ms":round(1000*(first-start),2),"elapsed_ms":round(1000*(time.monotonic()-start),2),
            "ollama_load_ms":round(end.get("load_duration",0)/1e6,2),"tokens":end.get("eval_count")}

def measure():
    done=threading.Event()
    errors=[]
    def sample():
        with (OUT/"runners.jsonl").open("w") as f:
            while not done.is_set():
                listing=subprocess.check_output(["/bin/ps","-axo","pid=,rss=,pcpu=,args="],text=True)
                large=[];small_pids=[];proxies=[]
                for line in listing.splitlines():
                    z=line.strip().split(None,3)
                    if len(z)<4:continue
                    pid,rss,cpu,args=z
                    if "/Contents/Resources/ollama runner --model " in args and args.startswith("/Applications/Ollama.app/"):
                        large.append([pid,rss,args.split(" --model ",1)[1].split()[0]])
                    if args.startswith("/Applications/Ollama.app/Contents/Resources/llama-server "):small_pids.append(pid)
                    if args.startswith("/") and ("scheduler.mjs" in args or "ollama-model-queue-66fdbcc.py" in args) and ("node " in args or "ython" in args):
                        proxies.append({"role":"scheduler" if "scheduler.mjs" in args else "model-queue","pid":int(pid),"rss_kib":int(rss),"cpu_percent":float(cpu)})
                vm=subprocess.check_output(["/usr/bin/vm_stat"],text=True)
                wired=int(re.search(r"Pages wired down:\s+(\d+)",vm)[1])*int(re.search(r"page size of (\d+)",vm)[1])
                sample={"wired_bytes":wired,"time":time.time(),"large":large,"completion_pids":small_pids,"proxies":proxies}
                f.write(json.dumps(sample)+"\n");f.flush()
                if len(large)>1 or not set(initial_small)&set(small_pids):errors.append(sample)
                done.wait(.3)
    def ps_sample():
        with (OUT/"ollama-ps.jsonl").open("w") as f:
            while not done.is_set():
                try:
                    current=call(NATIVE,"/api/ps",timeout=2)["models"]
                    row={r["name"]:r["size"] for r in current}
                    if len(set(row)-{SMALL})>1 or SMALL not in row:errors.append(row)
                except OSError:row={"unavailable":True}
                f.write(json.dumps({"time":time.time(),"models":row})+"\n");f.flush()
                done.wait(.45)
    generate(CANDIDATE,SMALL,True)
    initial_small=[s.split()[0] for s in subprocess.check_output(["/bin/ps","-axo","pid=,comm="],text=True).splitlines() if s.strip().endswith("/Resources/llama-server")]
    assert initial_small
    monitors=[threading.Thread(target=fn,daemon=True) for fn in (sample,ps_sample)]
    for t in monitors:t.start()
    try:
        with (OUT/"latencies.jsonl").open("w") as f:
            def save(row):f.write(json.dumps(row)+"\n");f.flush();print(row,flush=True)
            for label,url in [("native",NATIVE),("model-queue",REFERENCE),("scheduler",CANDIDATE)]:
                clear_shared()
                for i in range(10):
                    save({"system":label,"case":"warm-completion",**generate(url,SMALL,True)})
                for model in (Q,M,Q,M):
                    before=time.monotonic()
                    if label!="scheduler":clear_shared()
                    unload_ms=1000*(time.monotonic()-before)
                    r=generate(url,model)
                    assert set(residents())=={SMALL,model}
                    save({"system":label,"case":"cold-switch","model":model,**r,
                          "switch_to_first_token_ms":round(unload_ms+r["ttft_ms"],2),"switch_to_completion_ms":round(1000*(time.monotonic()-before),2)})
                    if errors:raise RuntimeError("Residency invariant failed; see samples")
            clear_shared()
            with concurrent.futures.ThreadPoolExecutor(3) as pool:
                futures=[pool.submit(generate,CANDIDATE,m,m==SMALL) for m in (Q,M,SMALL)]
                save({"case":"concurrent","results":[s.result(timeout=240) for s in futures]})
            embed=call(CANDIDATE,"/api/embed",{"model":"bge-m3:latest","input":"local test"})
            deadline=time.monotonic()+30
            while set(residents())!={SMALL} and time.monotonic()<deadline:time.sleep(.2)
            assert len(embed["embeddings"][0])==1024 and set(residents())=={SMALL}
            save({"case":"temporary-embedding","dimensions":1024})
            if errors:raise RuntimeError("Residency invariant failed; see samples")
    finally:
        done.set()
        for t in monitors:t.join(timeout=5)
        clear_shared()

if __name__=="__main__":measure()
