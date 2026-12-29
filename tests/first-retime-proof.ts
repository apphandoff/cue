import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {client,inputs} from "./client.js";
import type {Request} from "../src/backend.js";

// Run against the checkout containing the original media and the two saved
// Groq receipts. Never request remote access, even on a cache miss.
process.chdir(path.resolve(process.argv[2]??"."));
const {root,send,save}=client("first-retime","edit-"+Date.now());
const range:["0s","12s"]=["0s","12s"];
const speech=(base:number,range:Request["range"],language?:string):Request=>({
  op:"prepare",base,targets:["speech:talk"],range,language
});
await send("create",{op:"create",format:{size:[270,480],fps:[30,1],range},assets:{desk:inputs.desk}});
fs.cpSync("_test/runs/first-speech/cache/receipts/groq",path.join(root,"cache/sound/receipts/groq"),{recursive:true});
await send("talk",{op:"apply",base:0,add:[
  {id:"talk",type:"video",asset:"desk",src:["2.9s","14.9s"]},
  {id:"label",type:"shape",geometry:"rectangle",size:[20,20],at:"word:part.start",until:"talk.end"},
  {id:"move",target:"label.position",keys:[{at:"word:best.start",value:[0,0]},{at:"word:best.end",value:[4,4]}]},
  {id:"level",target:"talk.gain",keys:[{at:"word:best.start",value:-3},{at:"word:best.end",value:0}]}
]});
// The shorter receipt observes 3–10s. The requested word is outside it.
const short=await send("short",speech(1,["0.1s","7.1s"],"en"));
const subset=await send("subset",{op:"measure",id:"talk",what:"words"});
const pending=await send("pending",{op:"measure",what:"time",at:"word:part.start"},3);
const full=await send("full",speech(short.rev!,range,"en"));
const joined=await send("joined",{op:"measure",id:"talk",what:"words"});
const good=await send("good",speech(full.rev!,["2s","6s"],"en"));
assert.equal(pending.diagnostics[0].code,"evidence_pending");
assert.equal(subset.result.state,"partial");
assert.equal(subset.result.words.length,24);
assert.deepEqual(subset.result.valid,[[[3,1],[10,1]]]);
assert.deepEqual(subset.result.gaps,[
  {code:"evidence_pending",range:[[29,10],[3,1]]},
  {code:"evidence_pending",range:[[10,1],[149,10]]}
]);
assert.equal(short.state,"ready");
assert.equal(full.state,"partial");
assert.equal(joined.result.state,"partial");
assert.deepEqual(joined.result.gaps.map((g:any)=>g.code),["speech_ambiguous","speech_ambiguous"]);
assert.equal(good.state,"ready");
assert.equal(good.rev,full.rev);
assert.deepEqual(good.result.tasks[0].valid,[[[49,10],[89,10]]]);
assert.deepEqual(good.result.tasks[0].gaps,[]);
const inherited=await send("label",{op:"prepare",base:full.rev!,targets:["label"],range:["8s","12s"]});
assert.equal(inherited.state,"ready");
assert.equal(inherited.rev,full.rev);
assert.equal(inherited.result.tasks[0].cached,true);
const unknown=await send("unknown",{op:"measure",what:"time",at:"word:absent.start"},3);
assert.equal(unknown.diagnostics[0].code,"word_missing");
const disputed=await send("disputed",{op:"measure",what:"time",at:"word:head.start"},3);
assert.equal(disputed.diagnostics[0].code,"speech_ambiguous");
const edge=await send("edge",{op:"measure",what:"time",at:"word:now.start"},3);
assert.equal(edge.diagnostics[0].code,"speech_ambiguous");
const best=(result:Record<string,any>)=>result.words.find((w:any)=>w.normalized==="best");
assert.equal(best(subset.result).token,best(joined.result).token);
assert.notDeepEqual(best(subset.result).start,best(joined.result).start);
for(const id of ["talk","label"])for(const [rev,word] of [
  [short.rev!,best(subset.result)],[full.rev!,best(joined.result)]
] as const) {
  const node=await send(id+"-"+rev,{op:"inspect",id,rev});
  assert.deepEqual(node.result.drivers[0].keys.map((k:any)=>k.at),[word.start,word.end]);
}
const trimmed=await send("trim",{op:"apply",base:full.rev!,set:[
  {path:"talk.at",value:"1s"},{path:"talk.rate",value:2},{path:"talk.src",value:["4.5s","14.9s"]}
]});
const fast=await send("fast",{op:"measure",id:"talk",what:"words"});
assert.equal(fast.result.state,"ready");
assert.deepEqual(fast.result.valid,[[[9,2],[149,10]]]);
assert.deepEqual(fast.result.gaps,[]);
assert.deepEqual(fast.result.unresolved,[]);
assert.equal(fast.result.artifact,joined.result.artifact);
assert.deepEqual(best(fast.result).start,[111,100]);
assert.deepEqual(best(fast.result).source,best(joined.result).source);
assert.deepEqual((await send("earlier",{op:"measure",rev:full.rev!,id:"talk",what:"words"})).result,joined.result);
const wider=await send("extend",{op:"apply",base:trimmed.rev!,set:[{path:"talk.src",value:["2s","14.9s"]}]});
const extended=await send("extended",{op:"measure",id:"talk",what:"words"});
assert.equal(extended.result.state,"partial");
assert.deepEqual(extended.result.gaps[0],{code:"evidence_pending",range:[[2,1],[29,10]]});
assert.equal(extended.result.artifact,joined.result.artifact);

// Keep the independent unpinned face references on opposite sides of the
// desk cut. A prompt at 13f remains a distinct consumer of this same clip.
const reset=await send("subjects",{op:"apply",base:wider.rev!,set:[
  {path:"talk.src",value:["2.9s","14.9s"]},{path:"talk.at",value:"0f"},{path:"talk.rate",value:1}
],add:[
  {id:"face",type:"track",clip:"talk",part:"face",seed:[.50,.46]},
  {id:"speaker",type:"matte",clip:"talk",provider:"edgesam-matanyone-e",seed:[.47,.46],ref:"13f"}
]});
const first=await send("first",{op:"prepare",base:reset.rev!,targets:["face"],range:["88f","93f"]});
const second=await send("second",{op:"prepare",base:first.rev!,targets:["face"],range:["93f","99f"]});
assert.equal(first.state,"ready");
assert.equal(second.state,"ready");
assert.deepEqual(first.result.tasks[0].domain[1],[6,1]);
assert.deepEqual(second.result.tasks[0].domain[0],[6,1]);
const before=await send("before-cut",{op:"measure",id:"face",at:"92f"});
const after=await send("after-cut",{op:"measure",id:"face",at:"93f"});
assert.equal(before.result.artifact,first.result.artifacts[0]);
assert.equal(after.result.artifact,second.result.artifacts[0]);
const seam=await send("between",{op:"measure",id:"face",at:"92.5f"},3);
assert.equal(seam.diagnostics[0].code,"track_gap");
const across=await send("cross-cut",{op:"prepare",base:second.rev!,targets:["face"],range:["89.5f","95.5f"]});
assert.equal(across.rev,second.rev);
assert.equal(across.state,"ready");
assert.deepEqual(across.result.artifacts,[before.result.artifact,after.result.artifact]);
assert.deepEqual(across.result.tasks.map((t:any)=>t.domain),[[[353,60],[6,1]],[[6,1],[73,12]]]);
assert.ok(across.result.tasks.every((t:any)=>t.cached&&t.gaps.length===0));
const stillSeparate=await send("retained-cut",{op:"measure",id:"face",at:"92.5f"},3);
assert.equal(stillSeparate.diagnostics[0].code,"track_gap");
const pinned=await send("speaker",{op:"inspect",id:"speaker"});
assert.equal(pinned.result.source.request.ref,100000);
assert.equal(pinned.state,"partial");
assert.equal(pinned.result.evidence.speaker[0].gaps[0].code,"evidence_pending");
assert.deepEqual(pinned.result.evidence.speaker[0].valid,[]);
const snapshot=await send("snapshot",{op:"inspect"});
assert.equal(snapshot.result.bindings.speaker,undefined);
assert.deepEqual(snapshot.result.bindings.face,[before.result.artifact,after.result.artifact]);
// A cut removing "best" cannot leave motion or audio attached to that word.
const set=[{path:"talk.src",value:["6s","14.9s"]}];
const rejected=await send("remove-anchor",{op:"apply",base:second.rev!,set},3);
assert.equal(rejected.diagnostics[0].code,"word_missing");
assert.equal(rejected.rev,second.rev);
const changed=await send("trim-face",{op:"apply",base:second.rev!,set,remove:["move","level"]});
const kept=await send("trimmed-face",{op:"inspect"});
assert.deepEqual(kept.result.bindings.face,[after.result.artifact]);
assert.equal((await send("retained",{op:"measure",id:"face",at:"0f"})).result.artifact,after.result.artifact);
const moved=await send("move",{op:"apply",base:changed.rev!,set:[{path:"talk.src",value:["15s","17s"]}]});
assert.equal(moved.state,"pending");
assert.deepEqual((await send("disjoint",{op:"inspect"})).result.bindings,{});
assert.deepEqual((await send("original",{op:"inspect",rev:second.rev!})).result,snapshot.result);
save("evidence.json",{root,short:short.rev,full:full.rev,digest:joined.result.artifact,cut:second.rev});
