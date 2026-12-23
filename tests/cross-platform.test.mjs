import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { configEnvelope, validateEnvelope } from "../src/control.mjs";
import { GiB, defaults } from "../src/policy.mjs";
import { executionDevice, graphicsBudget, ramRequirement, reclaimableRAM, windowsMemory } from "../src/resources.mjs";
import { createWindowsHost } from "../src/windows/agent.mjs";

const card = {unified:false,dedicated:8*GiB,used:GiB,shared:12*GiB};
test("shared memory, UMA and ambiguous placements never expand available RAM", () => {
  const host = windowsMemory({at:Date.now(),adapters:[{...card,unified:true}]},16*GiB,6*GiB);
  assert.equal(host.available,6*GiB);
  assert.equal(host.graphics.credit,0);
  assert.equal(host.graphics.total,undefined);
  assert.equal(graphicsBudget([card,card]).credit,0);
  assert.equal(graphicsBudget([card,{...card,unified:null}]).credit,0);
  assert.equal(graphicsBudget([{...card,used:undefined}]).pressure,"unknown");
  const row = {size:5*GiB,size_vram:4*GiB};
  assert.equal(reclaimableRAM(host,row),row.size);
  assert.equal(reclaimableRAM({...host,adapters:[card]},row),GiB);
  const discrete = {graphics:graphicsBudget([card])};
  assert.equal(ramRequirement(row.size,discrete,{samples:0,observedVRAM:row.size_vram}),row.size);
  assert.equal(ramRequirement(row.size,discrete,{samples:1,observedVRAM:row.size_vram}),2*GiB);
  assert.equal(executionDevice(row),"mixed");
  assert.equal(executionDevice({size:10,size_vram:0}),"cpu");
  assert.equal(executionDevice({size:10,size_vram:10}),"gpu");
  assert.equal(executionDevice({size:10}),"unknown");
});

test("VRAM pressure follows the tightest card, stale samples remove placement credit", () => {
  assert.equal(graphicsBudget([card,{...card,used:7.5*GiB}]).pressure,"warning");
  assert.equal(graphicsBudget([card,{...card,used:8*GiB}]).pressure,"critical");
  assert.equal(graphicsBudget([{...card,used:8*GiB},{...card,used:undefined}]).pressure,"critical");
  const sample = {at:Date.now(),adapters:[card],lowMemory:true};
  assert.equal(windowsMemory(sample,16*GiB,8*GiB).pressure,"critical");
  const stale = windowsMemory({...sample,at:Date.now()-30000},16*GiB,8*GiB);
  assert.equal(stale.graphics.credit,0);
  assert.equal(stale.degraded,true);
  assert.equal(windowsMemory(undefined,0,0).pressure,"unknown");
});

test("configuration import checks schema and recomputes unsafe reserve on smaller machines", () => {
  const source = configEnvelope({...defaults(),workMode:"adaptive",reserveGiB:16},["Code.exe","My Editor.exe","org.example.ide"]);
  const smaller = validateEnvelope(JSON.stringify(source),8*GiB);
  assert.equal(smaller.settings.reserveGiB,1);
  assert.equal(smaller.settings.workMode,"adaptive");
  assert.deepEqual(smaller.associatedApps,source.associatedApps);
  for (const patch of [{schema:9},{performance:{}},{associatedApps:["../bad.exe"]},{settings:{...defaults(),command:"bad"}}])
    assert.throws(()=>validateEnvelope(JSON.stringify({...source,...patch})));
});

async function listen(server,port=0) {
  server.listen(port,"127.0.0.1");
  await once(server,"listening");
  return server.address().port;
}
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"ors-platform-"));
  const stub = createServer();
  const port = await listen(stub);
  await new Promise(resolve => stub.close(resolve));
  const owned = [];
  const host = createWindowsHost(dir,{async launch(privatePort) {
    const backend = createServer((req,res)=>res.end(JSON.stringify(req.url==="/api/version" ?
      {version:"unverified"}:{models:[]})));
    await listen(backend,privatePort);
    const child = Object.assign(new EventEmitter(),{exitCode:null,pid:51000+owned.length,kill() {
      if (this.exitCode!==null) return;
      this.exitCode=1;
      backend.closeAllConnections();
      backend.close();
      this.emit("exit",1);
    }});
    owned.push(child);
    return child;
  }});
  t.after(async ()=>{
    await host("quit");
    rmSync(dir,{recursive:true,force:true});
  });
  return {host,owned,port,url:"http://127.0.0.1:"+port};
}
async function until(test) {
  for (let i=0;i<160;i++) {
    if (await test()) return;
    await delay(25);
  }
  assert.fail("condition timed out");
}
test("manual start, no duplicate instances, occupied port rollback and no foreign shutdown",async t=>{
  const {host,port,owned,url}=await fixture(t);
  await host("startup",{mode:"manual",port,apps:[]});
  await host("boot");
  assert.equal((await host("status")).state,"stopped");
  await Promise.all([host("start"),host("start")]);
  assert.equal(owned.length,1);
  const other=createServer((req,res)=>res.end("foreign"));
  t.after(()=>{other.closeAllConnections();other.close();});
  const occupied=await listen(other);
  await assert.rejects(host("startup",{mode:"login",port:occupied,apps:[]}),/port-in-use/);
  assert.equal((await host("status")).startup.port,port);
  assert.equal((await (await fetch(url+"/api/version")).json()).version,"unverified");
  await host("stop");
  assert.equal(await (await fetch("http://127.0.0.1:"+occupied)).text(),"foreign");
});
test("on demand, app activation, resume notification, pause across backend crash and recovery",async t=>{
  const {host,port,owned,url}=await fixture(t);
  await host("startup",{mode:"demand",port,apps:["Code.exe"]});
  assert.equal((await host("status")).state,"standby");
  await host("sample",{apps:["code.exe"],adapters:[]});
  await until(async ()=>(await host("status")).state==="running");
  await host("sample",{apps:["code.exe"],adapters:[],wake:true});
  await until(async ()=>(await host("status")).activity.some(r=>r.reason==="system-resumed"));
  await host("resources",{action:"pause"});
  owned[0].kill();
  await until(async ()=>owned.length===2 && (await host("status")).state==="running");
  assert.equal((await host("status")).execution.mode,"unsupported-backend");
  const response=await fetch(url+"/api/generate",{method:"POST",body:JSON.stringify({model:"test"})});
  assert.equal(response.status,503);
  await response.text();
  await host("resources",{action:"resume"});
  assert.equal((await host("status")).paused,false);
});
test("demand connections share a cold launch and import can restore the previous policy",async t=>{
  const {host,owned,port,url}=await fixture(t);
  await host("mode",{mode:"eco"});
  const saved=await host("export");
  await host("mode",{mode:"performance"});
  await host("import",{json:JSON.stringify(saved)});
  assert.equal((await host("status")).settings.workMode,"eco");
  await host("restore");
  assert.equal((await host("status")).settings.workMode,"performance");
  await host("startup",{mode:"demand",port,apps:[]});
  const results=await Promise.all(Array.from({length:4},async()=> (await (await fetch(url+"/api/ps")).json()).models));
  assert.deepEqual(results,[[],[],[],[]]);
  assert.equal(owned.length,1);
});
