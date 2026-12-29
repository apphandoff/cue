/** Reproduce the rejected park preview without speech or a dependency on a prior run. */
import assert from "node:assert/strict";
import fs from "node:fs";
import {client,inputs} from "./client.js";

const run=process.argv[2]??"park-refusal-"+Date.now();
assert.match(run,/^[\w-]+$/);
const {root,send,save}=client(run);
assert.ok(!fs.existsSync(root+"/HEAD"),"Choose a fresh run.");
await send("01-create",{op:"create",format:{size:[720,1280],fps:[30,1],range:["0f","90f"]},assets:{take:inputs.park}});
await send("02-take",{op:"apply",base:0,add:[
  {id:"talk",type:"video",asset:"take",src:["30f","120f"]},
  {id:"speaker",type:"matte",clip:"talk",ref:"0f",provider:"rvm",flow:"dis"}
]});
const matte=await send("03-matte",{op:"prepare",base:1,targets:["speaker"],range:["0f","60f"]});
assert.equal(matte.state,"ready");
const at="0.1s";
const source=await send("04-source",{op:"measure",rev:2,id:"talk",what:"source",at});
const obs=await send("05-matte",{op:"measure",rev:2,id:"speaker",what:"track",at});
assert.deepEqual(obs.result.source,source.result.sample);
assert.equal(source.result.sample.pts,32032);
const refused=await send("06-stripe",{op:"apply",base:2,add:[
  {id:"stripe",type:"shape",geometry:"rect",size:[820,26],position:[360,470],fill:"#F2461C",behind:"speaker",at,until:"55f"}
]},3,true);
const diagnostic=refused.diagnostics[0];
assert.equal(diagnostic.code,"background_unsupported");
assert.deepEqual(diagnostic.project,[[1,10],[1,10]]);
assert.equal(diagnostic.node,"stripe");
assert.equal(diagnostic.requestId,"speaker");
const after=await send("07-head",{op:"inspect"},0,true);
assert.equal(after.rev,matte.rev);
assert.ok(!after.result.nodes.stripe);
save("comparison.json",{source:obs.result.source,unsupported:obs.result.separation.unsupported,head:after.rev,diagnostic});
