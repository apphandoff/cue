/** Run with node --import tsx tests/core-time.ts core-check-time-<run>. */
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {execute} from "../src/backend.js";
import {curve} from "../src/kinematics/curve.js";
import type {FramePlan} from "../src/renderer/plan.js";
import {client} from "./client.js";

const run=process.argv[2];
assert.match(run,/^core-check-time-[\w-]+$/);
const {send,file,save,root}=client(run);
assert.ok(!fs.existsSync(root),"Use a new run");
// Rev 5 retains the measured hand loss that the later pinned finger track excludes.
const lock="_test/runs/core-build-locks/desk/edit";
fs.cpSync(path.join(lock,"blobs"),path.join(root,"blobs"),{recursive:true});
fs.mkdirSync(path.join(root,"revisions"));
for(let i=0;i<=5;i++)fs.copyFileSync(path.join(lock,"revisions",i+".json"),path.join(root,"revisions",i+".json"));
fs.copyFileSync(path.join(root,"revisions","5.json"),path.join(root,"HEAD"));
const {result:pin}=await send("pin",{op:"inspect"});
assert.deepEqual(Object.keys(pin.assets),["desk"]);
assert.equal(path.basename(pin.assets.desk.path),"sample video to edit (3).mp4");
assert.deepEqual(pin.nodes.talk.src,["15s","25s"]);
const clean=await send("tracks",{op:"apply",base:5,
  remove:pin.order.filter((id:string)=>!["talk","face","hand"].includes(id))});
assert.equal(clean.state,"ready");

const origin=2**24+.375;
const camera={camera:"eye",z:1024,type:"shape",geometry:"rect"};
const bezier=[1/3,1.25,2/3,-.125];
const edit={
  op:"apply" as const,base:clean.rev!,
  set:[{path:"talk.until",value:"40f"},{path:"talk.lock",value:{track:"face",anchor:[540,800],zoom:1.25}}],
  add:[
    {id:"next",type:"video",asset:"desk",src:["1s","9s"],at:"40f"},
    {id:"eye",type:"camera",position:[origin,-origin,0],focal:1024,shutter:360},
    {...camera,id:"fixed",position:[origin+200.375,-origin-330.125],size:[20,20],fill:"#FF00FF",at:"30f",until:"42f"},
    {...camera,id:"mark",follow:{track:"hand"},size:[40,40],fill:"#00FF00",at:"31f",until:"40f"},
    {id:"slide",target:"mark.follow.offset",ease:{bezier},keys:[{at:"34f",value:[32,-64]},{at:"40f",value:[80,-16]}]}
  ]};
const refused=await send("gap",edit,3);
const d=refused.diagnostics[0];
assert.equal(d.code,"track_gap");
assert.equal(d.observed,"flow_gap");
assert.equal(d.requestId,"hand");
const head=await send("intact",{op:"inspect"},0,true);
assert.equal(head.rev,clean.rev);
assert.deepEqual(head.result.nodes,{face:pin.nodes.face,hand:pin.nodes.hand,talk:pin.nodes.talk});
assert.ok(d.support);
assert.equal(d.support.failures.length,1);
const [gap]=d.support.failures;
assert.deepEqual(gap.output,[[31,30],[17,15]]);
assert.deepEqual(gap.source,[[481,30],[242,15]]);
assert.equal(gap.count,16);
assert.deepEqual(d.support.verified,[{path:"mark.at",value:[17,15]}]);
const fixed=await send("repair",{...edit,set:[...edit.set,...d.support.verified]});
assert.equal(fixed.state,"ready");

// Unit-linear Bézier time gives a closed form for both the film's order-zero
// samples and the helper's derivative. No render request accepts an order.
const amount=(u:number)=>3*1.25*u*(1-u)**2-3*.125*u*u*(1-u)+u**3;
const close=(actual:number,expected:number,tol=1e-7)=>
  assert.ok(Math.abs(actual-expected)<tol,actual+" vs "+expected);
const delta:number[][]=[];
for(let i=34;i<=39;i++){
  const uv=async(id:string)=>{
    const {result:r}=await send(id+i,{op:"measure",rev:fixed.rev!,what:"track",id,at:i+"f"});
    assert.equal(r.pts,1000*(450+i));
    return r.uv as number[];
  };
  const hand=await uv("hand"),face=await uv("face");
  delta.push([1080,1920].map((size,k)=>1.25*size*(hand[k]-face[k])));
}
const centers:number[][]=[];
let worst=0;
for(let i=35;i<=40;i++){
  const {result}=await send("plan"+i,{op:"measure",what:"plan",at:i+"f",rev:fixed.rev!});
  const {samples,exposures}=result.plan as FramePlan;
  assert.deepEqual(samples.map(x=>x.displayID),i===40?[30]:[449+i,450+i]);
  assert.equal(exposures.length,8);
  const center=[0,0];
  for(const [j,e] of exposures.entries()){
    const t=i===40?40+(j+.5)/16:i-.5+(j+.5)/8;
    close(+e.time[0]/+e.time[1]*30,t);
    assert.equal(e.weight,1/8);
    const draw=(id:string)=>{
      const layer=e.layers.find(x=>x.id===id);
      assert.ok(layer?.op==="draw");
      return layer.matrix;
    };
    const still=draw("fixed");
    assert.deepEqual([still[12]/still[15],still[13]/still[15]],[740.375,629.875]);
    if(i===40){
      assert.deepEqual(e.layers.map(x=>x.id),["next","fixed"]);
      continue;
    }
    const m=draw("mark"),u=(t-34)/6,v=1-u;
    const slope=3*(1.25*v*v-2*1.375*u*v+1.125*u*u);
    close(curve(32,80,u*.2,.2,{call:"bezier",args:bezier},1),48*slope/.2);
    // Interpolate measured UV differences only to the final included presentation.
    const k=Math.floor(t)-34,a=delta[k],b=delta[k+1]??a;
    for(const axis of [0,1]){
      const xy=[540+32,800-64][axis]+a[axis]+(b[axis]-a[axis])*(t%1)+48*amount(u);
      const projected=m[12+axis]/m[15];
      close(projected,xy);
      worst=Math.max(worst,Math.abs(projected-xy));
      center[axis]+=e.weight*xy;
    }
  }
  if(i<40)centers.push(center);
}

const movie=file("cut.mp4");
const film=await send("cut",{op:"render",kind:"mp4",rev:fixed.rev!,range:["35f","41f"],out:movie,cache:"off"});
assert.deepEqual(film.result.indices,[35,41]);
assert.deepEqual(film.result.shutter,[8]);
assert.equal(film.result.reused,0);
// Inspect actual 4:2:0 pixels in a fixed region covering the green marker's path.
const roi=execFileSync("ffmpeg",["-v","error","-i",movie,"-map","0:v","-an","-vf",
  "crop=180:180:200:980,scale=in_color_matrix=bt709","-pix_fmt","rgb24","-f","rawvideo","-"],{windowsHide:true});
assert.equal(roi.length,6*180*180*3);
const decoded=[];
for(let i=0;i<6;i++){
  let n=0,x=0,y=0;
  for(let p=0;p<180*180;p++){
    const q=(i*180*180+p)*3;
    if(roi[q+1]-Math.max(roi[q],roi[q+2])<128)continue;
    n++;x+=200+p%180+.5;y+=980+Math.floor(p/180)+.5;
  }
  decoded.push({frame:i+35,pixels:n,xy:n?[x/n,y/n]:null,expected:centers[i]});
}
save("positions.json",{worst,decoded});
for(const {xy,expected,pixels} of decoded){
  if(!expected){assert.equal(pixels,0);continue}
  assert.ok(xy&&pixels>1200);
  // One chroma sample is two luma pixels.
  close(xy[0],expected[0],2);close(xy[1],expected[1],2);
}

// Identical 8-second ramps over a nonzero range, with 375 samples per dense
// segment. Compare decoded floats, alternating order to expose startup costs.
const keys=(n:number,start:number,span:number)=>Array.from({length:n+1},(_,i)=>({
  at:(64000+384000*i/n)+"samples",value:start+span*i/n
}));
const sparse=await send("sparse",{op:"apply",base:fixed.rev!,add:[
  {id:"level",target:"next.gain",ease:"linear",keys:keys(1,-9,6)},
  {id:"balance",target:"next.pan",ease:"linear",keys:keys(1,-.25,.5)}]});
const dense=await send("dense",{op:"apply",base:sparse.rev!,set:[
  {path:"level.keys",value:keys(1024,-9,6)},
  {path:"balance.keys",value:keys(1024,-.25,.5)}]});
const hash=(out:string,filter:string[]=[])=>execFileSync("ffmpeg",[
  "-v","error","-i",out,"-map","0:a",...filter,"-c:a","pcm_f32le","-f","hash","-"
],{windowsHide:true,encoding:"utf8"}).trim();
const timings=[];
for(const [i,pin] of [fixed,sparse,dense,dense,sparse].entries()){
  const label="wav"+i,out=file(label+".wav");
  const request={op:"render" as const,kind:"wav" as const,rev:pin.rev!,range:["40f","280f"] as [string,string],out,cache:"off" as const};
  save("requests/"+label+".json",request);
  // Public progress isolates the interval from first to last mixed block.
  // It omits source verification, decoder startup and delivery verification.
  const stamps:number[]=[],start=performance.now();
  const reply=await execute(root,request,{onProgress:e=>{
    if(e.stage==="audio")stamps.push(performance.now());
  }});
  const ms=Math.round(performance.now()-start);
  save("requests/"+label+".reply.json",{...reply,ms});
  assert.equal(reply.state,"ready",JSON.stringify(reply.diagnostics));
  assert.equal(reply.result?.cached,false);
  assert.deepEqual(reply.result?.grid,[64000,448000]);
  assert.ok(stamps.length>1);
  timings.push({keysPerDriver:pin===fixed?0:pin===sparse?2:1025,ms,
    firstToLastBlockMs:Math.round(stamps.at(-1)!-stamps[0]),pcm:hash(out)});
}
save("drivers.json",timings);
assert.notEqual(timings[0].pcm,timings[1].pcm);
assert.equal(new Set(timings.slice(1).map(x=>x.pcm)).size,1);

// Start exactly on a late dense key and finish between keys. Compare a cold
// public seek against a sample-exact FFmpeg slice of the sparse full ramp.
const a=711*375,b=901*375+123,out=file("seek.wav");
const seek=await send("seek",{op:"render",rev:dense.rev!,kind:"wav",cache:"off",out,
  range:[(64000+a)+"samples",(64000+b)+"samples"]},0,true);
assert.equal(seek.result.samples,b-a);
const full=hash(file("wav1.wav"),["-af","atrim=start_sample="+a+":end_sample="+b]);
const partial=hash(out);
save("seek.json",{a,b,full,partial});
assert.equal(partial,full);
