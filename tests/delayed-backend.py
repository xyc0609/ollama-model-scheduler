from pathlib import Path
import os,subprocess,tempfile,time,concurrent.futures,json,urllib.request,socket
root=Path(__file__).resolve().parents[1]
def free():
 with socket.socket() as s:s.bind(('127.0.0.1',0));return s.getsockname()[1]
front=free();back=free()
assert front!=back
with tempfile.TemporaryDirectory(prefix='ors-start-',dir='/tmp') as temp:
 base='http://127.0.0.1:'+str(front)
 def fetch(path,body=None):
  r=urllib.request.Request(base+path,data=json.dumps(body).encode() if body else None,headers={'content-type':'application/json'})
  with urllib.request.urlopen(r,timeout=60) as f:return json.load(f)
 env=os.environ|{'RESIDENCY_HOME':temp,'RESIDENCY_PORT':str(front),'RESIDENCY_BACKEND_PORT':str(back)}
 gateway=subprocess.Popen(['/usr/local/bin/node',str(root/'dist/Ollama Residency Scheduler.app/Contents/Resources/scheduler.mjs')],env=env,stdout=subprocess.DEVNULL)
 backend=None
 try:
  for _ in range(100):
   if Path(temp,'control.sock').exists():break
   time.sleep(.05)
  with concurrent.futures.ThreadPoolExecutor(2) as ex:
   start=time.monotonic(); embed=ex.submit(fetch,'/api/embed',{'model':'bge-m3:latest','input':'Cold startup verification.'}); version=ex.submit(fetch,'/api/version')
   time.sleep(4)
   assert not embed.done() and not version.done(), 'Request ended before real backend started'
   assert gateway.poll() is None
   backend=subprocess.Popen(['/Applications/Ollama.app/Contents/Resources/ollama','serve'],env=os.environ|{'OLLAMA_HOST':'127.0.0.1:'+str(back),'OLLAMA_MAX_LOADED_MODELS':'2','OLLAMA_NO_CLOUD':'1'},stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
   result=embed.result();v=version.result()
   assert len(result['embeddings'][0])==1024 and v['version']
   for _ in range(25):
    if not fetch('/api/ps')['models']:break
    time.sleep(.15)
   assert not fetch('/api/ps')['models']
   print(json.dumps({'backend_delayed_s':4,'first_request_completed_s':round(time.monotonic()-start,2),'embedding_dimensions':1024,'version':v['version'],'temporary_model_released':True}))
 finally:
  for p in [gateway,backend]:
   if p and p.poll() is None:
    p.terminate()
    try:p.wait(timeout=8)
    except subprocess.TimeoutExpired:p.kill();p.wait()
