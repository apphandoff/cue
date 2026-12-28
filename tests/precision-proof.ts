import {client,inputs} from "./client.js";
import assert from "node:assert/strict";
import fs from "node:fs";
const {file,save,send}=client(process.argv[2]??"A-precision");
const provenance="Explicit test interpretation only. Camera transfer unknown.";
await send("01-create",{op:"create",format:{range:["0s","8s"]},assets:{
  kitchen:inputs.kitchen,unknown:inputs.studio,studio:{...inputs.studio,color:{transfer:"bt709",provenance}}
}});
const cue=save("precision.cue",`room = footage("kitchen", src=[0s,6s])
unidentified = footage("unknown", src=[0s,1s], at=6s, fit="contain")
assumed = footage("studio", src=[0s,1s], at=7s, fit="contain")`);
await send("02-direct",{op:"apply",base:0,file:cue});
const kitchen=(await send("03-upright",{op:"inspect",id:"kitchen"})).result.asset.video;
assert.deepEqual(kitchen.displaySize,[2160,3840]);
assert.deepEqual([kitchen.rotation,kitchen.declaredFrames,kitchen.presentable,kitchen.discarded],[-90,206,198,8]);
for(const [t,pts] of [[2760,2740],[2761,2761],[2781,2781],[2800,2800],[2821,2821]]){
  const query=await send("04-time-"+t,{op:"measure",expr:"box(room,t)",at:[t,600]});
  assert.equal(query.result.sourceSamples.find((s:any)=>s.occurrence==="room")?.pts,pts);
}
const png={op:"render" as const,rev:1,kind:"png" as const,transfer:"bt709" as const,out:file("kitchen.png")};
const room=await send("05-room",{...png,at:[2760,600]});
assert.equal(room.result.samples[0].pts,2740);
const bad=await send("06-unknown",{...png,at:"6.5s"},3);
assert.equal(bad.diagnostics[0].code,"transfer_unknown");
assert(fs.existsSync(room.result.path));
const ok=await send("07-assumed",{...png,out:file("studio.png"),at:"7.5s"});
assert.equal(ok.result.sources[0].format,"yuv422p10le");
assert.equal(ok.result.sources[0].color.assumption.provenance,provenance);
assert.equal(ok.result.samples[0].pts,240);
