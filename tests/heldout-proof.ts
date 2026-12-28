import {client,inputs,display} from "./client.js";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
const {file,send,save}=client(process.argv[2]??"F-heldout");
await send("01-create",{op:"create",format:{size:[540,960],range:["0s","4s"],fps:[30,1]},assets:{kitchen:inputs.kitchen,display},font:"display"});
const cue=save("treatment.cue",`take = footage("kitchen", src=[1s,5s])
headline = compose.text("A different room", width=430px, pos=[270px,170px], fill="#FFF6D5")
accent = compose.shape("ellipse", size=[190px,90px], pos=[270px,280px], fill="#E38B4A", opacity=.75)
hit = event(18f, peak=6f, release=18f)
couple(hit) {
  scale = drive(headline.scale, [(0f,.72),(on_peak,1.08),(on_release,1)])
  focus = drive(headline.blur, [(0f,12px),(on_peak,2px),(on_release,0px)])
}`);
const first=await send("02-direct",{op:"apply",base:0,file:cue},0,true);
const before=await send("03-before",{op:"render",rev:first.rev!,kind:"mp4",out:file("before.mp4")});
assert.equal(before.result.frames,120);
const changed=await send("04-revise",{op:"apply",base:first.rev!,cue:`change: headline.text = "A longer decision"
change: hit.peak = 9f
change: accent.fill = "#4CA6A8"`},0,true);
const after=await send("05-after",{op:"render",rev:changed.rev!,kind:"mp4",out:file("after.mp4")});
assert.equal(after.result.frames,120);
assert.notEqual(after.result.digest,before.result.digest);
assert.equal(after.result.audio.samples,192000);
const probe=spawnSync("ffprobe",["-v","error","-show_entries","format=duration:stream=index,codec_type,nb_frames,start_time,duration","-of","json",after.result.path],{encoding:"utf8"});
assert.equal(probe.status,0,probe.stderr);
save("ffprobe.json",JSON.parse(probe.stdout));
