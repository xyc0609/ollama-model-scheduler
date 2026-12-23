// Opt-in. Requires an installed Windows candidate and a private Ollama model
// directory. Never connects to an already-running default service.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const {ORS_MANAGER, ORS_OLLAMA, OLLAMA_MODELS} = process.env;
assert(process.platform === "win32" && ORS_MANAGER && ORS_OLLAMA && OLLAMA_MODELS);
const execute = promisify(execFile);
const {createWindowsHost} = await import(pathToFileURL(join(dirname(ORS_MANAGER),"windows/agent.mjs")));
const dir = mkdtempSync(join(tmpdir(),"ors-live-"));
const host = createWindowsHost(dir);
const probe = createServer();
probe.listen(0,"127.0.0.1");
await once(probe,"listening");
const {port} = probe.address();
await new Promise(resolve => probe.close(resolve));
const url = "http://127.0.0.1:" + port;
const embed = "bge-m3:latest", model = "qwen2.5-coder:7b-base";
const report = data => console.log(JSON.stringify(data));
async function request(endpoint, body) {
  const response = await fetch(url + endpoint, {
    method: body ? "POST" : "GET", signal:AbortSignal.timeout(120000),
    headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)
  });
  if (!response.ok) throw Error(endpoint + " " + response.status + " " + (await response.text()).slice(0,250));
  return response.json();
}
async function generate(count) {
  const result = await request("/api/generate", {model, prompt:"def square(x):", stream:false,
    options:{num_ctx:4096, num_predict:count, temperature:0}});
  assert(result.done && result.eval_count > 0);
  return result.eval_count;
}
async function sample() {
  const {stdout} = await execute(ORS_MANAGER,["--hardware"],{windowsHide:true,timeout:15000});
  const reading = JSON.parse(stdout);
  await host("sample",reading);
  return reading;
}
try {
  const hardware = await sample();
  report({adapters:hardware.adapters?.map(a=>[a.name,a.unified]),cores:hardware.cores,power:hardware.power?.source});
  await host("startup",{mode:"demand",port,apps:[]});
  assert.equal((await host("status")).state,"standby");
  const {version} = await request("/api/version");
  const models = await host("models");
  report({version, platform:process.arch, models:models.models.map(m => [m.name,m.role])});
  const vectors = await request("/api/embed",{model:embed,input:"scheduler check"});
  const dims = vectors.embeddings[0].length;
  assert.equal(dims,1024);
  const openai = await request("/v1/embeddings",{model:embed,input:"scheduler check"});
  assert.equal(openai.data[0].embedding.length,dims);
  report({nativeDimensions:dims,openAIDimensions:openai.data[0].embedding.length});
  const generated = await generate(2);
  const running = await host("status");
  report({generated,mode:running.execution.mode,models:running.residents.map(m => [m.name,m.device,m.size,m.context_length])});
  assert.equal(running.residents.length,2);
  const cli = await execute(ORS_OLLAMA, ["ps"], {env:{...process.env,OLLAMA_HOST:url}, timeout:20000});
  assert(cli.stdout.includes("bge-m3") && cli.stdout.includes("qwen2.5-coder"));
  await sample();
  const start = performance.now();
  const generation = generate(24).then(tokens => ({tokens,ms:Math.round(performance.now()-start)}));
  await wait(100);
  const vector = await request("/api/embed",{model:embed,input:"parallel check"});
  const embeddingMs = Math.round(performance.now()-start);
  assert.equal(vector.embeddings[0].length,dims);
  const inference = await generation;
  const state = await host("status");
  report({cli:true,inference,embeddingMs,mode:state.execution.mode,overlap:state.activity.some(row=>row.event==="parallel")});
  assert.equal((await request("/api/ps")).models.length,2);
  await host("resources",{action:"pause"});
  const paused = await fetch(url+"/api/embed", {method:"POST",body:JSON.stringify({model:embed,input:"paused"})});
  assert.equal(paused.status,503);
  await paused.text();
  await host("resources",{action:"resume"});
  await host("resources",{action:"completion-only"});
  for (let i=0;i<100 && (await host("status")).resources.pending;i++) await wait(150);
  assert.deepEqual((await request("/api/ps")).models,[]);
  report({paused:paused.status,release:true});
} catch (error) {
  const status = await host("status");
  report({issue:status.issue,state:status.state,events:status.activity.slice(-3)});
  throw error;
} finally {
  for (let i=0;i<40;i++) {
    try { await host("quit"); break; }
    catch (error) { if (i===39) throw error; await wait(250); }
  }
  rmSync(dir,{recursive:true,force:true});
}
