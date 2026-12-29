/** Three real edits. Keep direction in the JSON files, exercise only the public client here. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {parseArgs} from "node:util";
import {client} from "./client.js";
import type {Request} from "../src/backend.js";

const {positionals:[shot,run],values:options}=parseArgs({allowPositionals:true,options:{
  "allow-groq":{type:"boolean"},reuse:{type:"string",multiple:true},prepare:{type:"boolean"}
}});
assert.ok(["desk","kitchen","park"].includes(shot),"Choose desk, kitchen or park.");
assert.match(run,/^[\w-]+$/,"Choose a fresh name under _test/runs.");
const {dir,root,send,save,file}=client(run);
assert.ok(!fs.existsSync(path.join(root,"HEAD")),"Choose a fresh run name.");
const read=(name:string)=>JSON.parse(fs.readFileSync(new URL("./"+shot+"/"+name+".json",import.meta.url),"utf8").replace(/^\uFEFF/,""));

// Only copy provider observations and receipts. The normal prepare call must
// still prove their source, request and content. Never import a graph or pictures.
for(const from of options.reuse??[]){
  assert.match(from,/^[\w-]+$/);
  const project=path.join("_test","runs",from,"edit");
  assert.ok(fs.existsSync(path.join(project,"HEAD")),from+" is not an existing project");
  for(const location of ["vision","cache/sound/receipts/groq"]){
    const src=path.join(project,location);
    if(!fs.existsSync(src))continue;
    for(const key of fs.readdirSync(src)){
      if(!/^[0-9a-f]{64}(?:\.json|\.submitted)?$/.test(key))continue;
      const dest=path.join(root,location,key);
      if(!fs.existsSync(dest))fs.cpSync(path.join(src,key),dest,{recursive:true});
    }
  }
}
const call=(name:string,r:Request,expected=0)=>send(name,r,expected,true);
console.log("Project",dir);
let rev=-1;
const setup:Request[]=read("setup");
for(const [i,request] of setup.entries()){
  const speech=request.targets?.includes("speech:talk");
  if(speech)request.allowRemote=options["allow-groq"]?["speech"]:[];
  const label=String(i+1).padStart(2,"0")+"-"+(request.targets?.join("-").replaceAll(":","-")??request.op);
  const r=await call(label,request);
  assert.equal(r.rev,rev+1);
  rev=r.rev!;
  if(request.op==="prepare"){
    assert.equal(r.state,"ready",JSON.stringify(r.diagnostics));
    for(const task of r.result.tasks){
      assert.equal(task.state,"ready");
      assert.deepEqual(task.gaps,[]);
    }
  }
  if(speech){
    const words=(await call("words",{op:"measure",rev,id:"talk",what:"words"})).result;
    assert.equal(words.provider,"groq");
    console.log(words.words.map((w:{word:string})=>w.word).join(" "));
    await call("pauses",{op:"measure",rev,id:"talk",what:"pauses"});
  }
}
save("prepared.json",{shot,rev,reuse:options.reuse??[]});
if(options.prepare)process.exit(0);

const check=read("checks");
const range:[string,string]=["0f",check.end??check.frames+"f"];
for(const edit of check.edits){
  const directed=await call("direct-"+edit,{op:"apply",base:rev,...read(edit)});
  assert.equal(directed.state,"ready",JSON.stringify(directed.diagnostics));
  rev=directed.rev!;
}
const original=rev;
const endpoint=await call("end",{op:"measure",what:"time",at:range[1],rev});
assert.equal(endpoint.result.frame,check.frames);
assert.equal(endpoint.result.sample,check.samples);
const at=check.headline.at+"f";
const glyph=await call("glyph",{op:"inspect",path:"title.glyph["+check.headline.glyph+"]",at,rev});
assert.ok(glyph.result.active&&glyph.result.part.style.fill);
const part=glyph.result.part.id;
const plate=await call("plate",{op:"measure",rev,id:check.plate.id,at:check.plate.at[1]+"f"});
assert.ok(plate.result.box.top>=0&&plate.result.box.bottom<=setup[0].format!.size![1]);
const speaker=await call("crossing",{op:"measure",rev,id:"speaker",at:check.insert.at[1]+"f",what:"track"});
assert.ok(speaker.result.separation&&speaker.result.confidence>0);

async function deliver(label:string,rev:number){
  const movie=await call(label,{op:"render",rev,kind:"mp4",out:file(label+".mp4"),range});
  const wav=await call(label+"-wav",{op:"render",rev,kind:"wav",out:file(label==="original"?"mix.wav":"revised.wav"),range});
  const {audit}=movie.result;
  assert.equal(movie.state,"ready");
  assert.equal(wav.state,"ready");
  assert.equal(audit.video.decoded,check.frames);
  assert.equal(audit.video.maxDriftTicks,0);
  assert.equal(audit.audio.decoded,check.samples);
  assert.equal(wav.result.verification.decoded,audit.audio.decoded);
  assert.ok(audit.audio.correlation20ms.every((v:number)=>v>0.98)&&!audit.audio.silent);
  return movie.result;
}
const first=await deliver("original",original);
const refusal=await call("unsupported",{op:"apply",base:original,set:check.unsupported},3);
assert.equal(refusal.diagnostics[0].code,"background_unsupported");
assert.ok(refusal.diagnostics[0].observed);
assert.equal(refusal.rev,original);
const revision=await call("change",{op:"apply",base:original,...read("revise")});
assert.equal(revision.state,"ready");
assert.deepEqual(revision.result.changed,["title.text","title.at","title.fill","title.position"]);
const revised=revision.rev!;
save("pins.json",{shot,original,revised,part});
const second=await deliver("revised",revised);

// Each request runs in a fresh process. With unchanged cached pictures we
// expect the very same bytes. A full re-encode can emit different H.264 SEI
// at a batch boundary. Compare *decoded* pictures and sound in gate-compare.
async function reopen(label:string,rev:number,prior:Record<string,any>){
  const graph=await call(label+"-graph",{op:"inspect",rev});
  const ink=await call(label+"-ink",{op:"inspect",path:"title.part["+part+"]",at,rev});
  assert.equal(graph.rev,rev);
  assert.ok(ink.result.active);
  assert.equal(ink.result.text.text,glyph.result.text.text);
  assert.deepEqual(ink.result.part.style,glyph.result.part.style);
  const warm=await call(label+"-warm",{op:"render",rev,kind:"mp4",range,out:file(label+"-warm.mp4")});
  assert.equal(warm.result.reused,check.frames);
  assert.equal(warm.result.digest,prior.digest);
  const cold=await call(label+"-reopen",{op:"render",rev,kind:"mp4",range,cache:"off",out:file(label+"-reopened.mp4")});
  assert.equal(cold.result.reused,0);
  assert.equal(cold.result.audit.video.decoded,check.frames);
  assert.equal(cold.result.audit.video.maxDriftTicks,0);
  assert.deepEqual(cold.result.chunks.map((p:any)=>p.key),prior.chunks.map((p:any)=>p.key));
  return graph.result;
}
const before=await reopen("original",original,first);
const after=await reopen("revised",revised,second);
for(const k of ["bindings","artifacts","order","format","assets","fonts"])assert.deepEqual(before[k],after[k]);
for(const key of before.order)if(key!=="title")assert.deepEqual(before.nodes[key],after.nodes[key]);
const stale=await call("stale",{op:"apply",base:original,...read("revise")},5);
assert.equal(stale.diagnostics[0].code,"revision_conflict");
assert.equal((await call("head",{op:"inspect",id:"title",at})).rev,revised);
console.log("Pinned",file("pins.json"));

