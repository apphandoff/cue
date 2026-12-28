import {client,inputs,display} from "./client.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import {spawnSync} from "node:child_process";

const {send,save,file}=client(process.argv[2]??"B-public");
const rays=Array.from({length:12},(_,i)=>{
  const a=i*Math.PI/6;
  const pt=(r:number,t:number)=>[r*Math.cos(a)-t*Math.sin(a),r*Math.sin(a)+t*Math.cos(a)].map(x=>(222*x).toFixed(6)).join(" ");
  return "M"+pt(.18,-.048)+" L"+pt(.18,.048)+" L"+pt(.46,.048)+" L"+pt(.46,-.048)+" Z";
}).join(" ");
const format={range:["0s","5s"] as [string,string],seed:41};
if(process.argv[3]!=="revision"){
const project=await send("01-create",{op:"create",format,assets:{desk:inputs.desk,display},font:"display"},0,true);
assert.equal(project.rev,0);
const cue=save("desk.cue",`talk = footage("desk", src=[3s,8s])
rays = compose.shape(path("${rays}"), pos=[540px,256px], fill="#F9431D")
spin = motion(rays.turn, at=talk.start, keys=[(0f,9deg),(150f,249deg)], ease="linear")
`);
const initial=await send("02-direct",{op:"apply",base:0,file:cue},0,true);
assert.equal(initial.rev,1);
const movie=await send("03-deliver",{op:"render",rev:1,kind:"mp4",out:file("desk.mp4")});
assert.equal(movie.result.frames,150);
assert.equal(movie.result.audio.samples,240000);
const audio=await send("04-production",{op:"render",rev:1,kind:"wav",out:file("desk.wav")});
assert.equal(audio.result.clipped,0);
const frames=[0,11,82,149];
const measures=[];
for(const i of frames){
  const out=file("frame-"+i+".png");
  const still=await send("05-seek-"+i,{op:"render",rev:1,kind:"png",at:i+"f",transfer:"bt709",out});
  assert.equal(still.result.samples[0].displayID,i+90);
  const ff=spawnSync("ffmpeg",["-hide_banner","-i",movie.result.path,"-i",out,"-filter_complex",
    "[0:v]select=eq(n\\,"+i+"),setpts=PTS-STARTPTS[x];[1:v]scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[y];[x][y]psnr=shortest=1","-an","-frames:v","1","-f","null","-"],
    {encoding:"utf8",windowsHide:true});
  assert.equal(ff.status,0,ff.stderr);
  const psnr=Number(ff.stderr.match(/average:([.\d]+)/)?.[1]);
  measures.push({i,psnr,source:still.result.samples[0]});
  assert(psnr>35,ff.stderr);
}
save("comparison.json",measures);
const title=await send("06-overlay",{op:"apply",base:1,cue:`title = compose.text("One decision", width=780px, pos=[540px,1490px])
hit = event(12f, peak=7f, release=18f)
couple(hit) {
  pop = drive(title.scale, [(0f,.64),(on_peak,1.17),(13f,.96),(on_release,1)])
  sharp = drive(title.blur, [(0f,21px),(on_peak,5px),(on_release,0px)], offset=60ms)
  lift = drive(title.pos.y, [(0f,34px),(on_peak,-9px),(on_release,0px)], mode="add")
}`});
assert.equal(title.rev,2);
}
const pin={op:"render" as const,rev:2,kind:"png" as const,at:"19f",out:file("pinned.png")};
const before=await send("07-pin",pin);
const patch=`change: title.text = "Every single decision"
change: pop.keys[1].value = 1.09
change: title.word[88].fill = "#F4BD44"`;
const failed=await send("08-invalid",{op:"apply",base:2,cue:patch},2,true);
assert.equal(failed.rev,2);
assert.equal((await send("09-head",{op:"inspect"})).rev,2);
const repeat=await send("10-unchanged",{...pin,out:file("unchanged.png")});
assert.equal(repeat.result.digest,before.result.digest);
// Select against the pinned base. "decision" moves from index 1 to index 2.
const changed=await send("11-revise",{op:"apply",base:2,cue:patch.replace("[88]","[1]")},0,true);
assert.equal(changed.rev,3);
await send("12-competing",{op:"apply",base:2,cue:'change: title.fill = "#DDAA99"'},5);
const after=await send("13-reopen",{op:"inspect",id:"title.word[2]"},0,true);
assert.equal(after.rev,3);
const measure=await send("14-measure",{op:"measure",expr:"box(title.word[2])",at:"19f"});
assert(measure.result.value.width>120);
const why=await send("15-explain",{op:"explain",path:"title.scale",at:"19f"},0,true);
assert.equal(why.result.value,1.09);
assert(why.result.drivers.length>0);
const revised=await send("16-render",{...pin,rev:3,out:file("changed.png")});
assert.notEqual(revised.result.digest,before.result.digest);
assert.equal((await send("17-restore",{op:"restore",base:3,fromRev:2})).rev,4);
const restored=await send("18-render",{...pin,rev:4,out:file("restored.png")});
assert.equal(restored.result.digest,before.result.digest);
assert.equal(fs.readFileSync(pin.out).compare(fs.readFileSync(restored.result.path)),0);
const again=await send("19-cache",{op:"render",rev:1,kind:"mp4",out:file("warm.mp4")});
assert.equal(again.result.reused,5);
