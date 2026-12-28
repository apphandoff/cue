import {client,inputs,display} from "./client.js";
import assert from "node:assert/strict";
const {file,send,save}=client(process.argv[2]??"E-camera");
await send("01-create",{op:"create",assets:{desk:inputs.desk,display},font:"display",format:{range:["0s","2s"],size:[540,960]}});
const cue=save("camera.cue",`source = footage("desk", src=[3s,5s], show=false)
eye = camera(focal=540px, shutter=0deg)
stage = group("unbound", camera=eye)
page = group("plate", parent=stage, size=[540px,960px], width=3u, pos=[0u,0u,3u])
movie = compose.video(source, parent=page, width=540px)
caption = compose.text("Inside", parent=page, width=300px, pos=[270px,180px])
front = compose.text("Outside", parent=stage, width=1.1u, pos=[0u,.72u,1.8u], extrusion=.04u)
pull = motion(eye.pos.z, at=source.start, keys=[(0f,0u),(30f,-1u)], ease="linear")`);
const a=await send("02-direct",{op:"apply",base:0,file:cue});
for(const f of [0,15,30,45])await send("03-"+f,{op:"render",rev:a.rev!,kind:"png",at:f+"f",out:file(f+".png")});
const bad=await send("04-bad",{op:"measure",rev:a.rev!,expr:"box(front)",at:"1s"});
assert((bad.result.value as any).width>0);
