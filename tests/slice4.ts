import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync,mkdtempSync} from "node:fs";
import {join,resolve} from "node:path";
import sharp from "sharp";
import {execute,type Request} from "../src/backend.js";
import {readVisionPlane} from "../src/vision/index.js";
import {playback} from "./playback.js";

mkdirSync("scratch",{recursive:true});
const root=mkdtempSync(resolve("scratch","slice4-")),dir=join(root,"edit");
const range:[string,string]=["0s","1s"],times:Record<string,number>={};
const W=540,H=960;
console.log(root);
let rev=0;
async function call(req:Request,label?:string){
  const t=performance.now(),r=await execute(dir,req);
  if(label)console.log(label,times[label]=Math.round(performance.now()-t));
  assert(r.ok&&(r.state==="ready"||req.op==="apply"&&req.base===0),JSON.stringify(r.diagnostics));
  rev=r.rev!;
  return r.result as Record<string,any>;
}
const set=(path:string,value:unknown)=>call({op:"apply",base:rev,set:[{path,value}]});
const movie=(name:string)=>call({op:"render",kind:"mp4",lossless:true,verify:true,rev,out:join(root,name+".mp4")},name);
async function still(name:string){
  const {path}=await call({op:"render",kind:"png",rev,at:"0f",out:join(root,name+".png")},name);
  return sharp(path).removeAlpha().raw().toBuffer();
}
function ff(file:string,...args:string[]){
  return execFileSync("ffmpeg",["-v","error","-i",file,...args,"-"],{encoding:"utf8",windowsHide:true});
}
const video=(file:string)=>ff(file,"-an","-f","framehash").split(/\r?\n/).filter(x=>x.startsWith("0,")).map(x=>x.split(",").at(-1));
const audio=(file:string)=>ff(file,"-vn","-c:a","pcm_f32le","-f","hash","-hash","sha256");
const pts=(file:string)=>execFileSync("ffprobe",["-v","error","-show_entries","packet=stream_index,pts,duration","-of","csv",file],{encoding:"utf8",windowsHide:true});
function average(x:number,y:number,w:number,h:number,f:(k:number)=>number){
  let sum=0;
  for(let i=y;i<y+h;i++)for(let j=x;j<x+w;j++)sum+=f(3*(i*W+j));
  return sum/(w*h);
}
const detail=(p:Buffer)=>(k:number)=>Math.abs(p[k+4]-p[k+1]);
const delta=(a:Buffer,b:Buffer)=>(k:number)=>Math.abs(a[k+1]-b[k+1]);

const tone=join(root,"calibration.wav");
execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=1",tone],{windowsHide:true});
await call({op:"create",format:{size:[W,H],fps:[30,1],range},assets:{tone:{path:tone},file:{path:"_test/sample video to edit (3).mp4"}}});
await call({op:"apply",base:rev,add:[
  {id:"host",type:"video",asset:"file",src:range,gain:-6},
  {id:"head",type:"track",part:"face",clip:"host"},
  {id:"person",type:"matte",clip:"host"},
  {id:"room",type:"reconstruct",clip:"host",subject:"person",ref:"0f"}
]});
await call({op:"prepare",targets:["head","room"],base:rev,range},"prepare");
const reference=await movie("reference");
const {Z}=await call({op:"measure",id:"head",scene:"room",at:"0f",what:"at_depth"});
const effect={target:"host",scene:"room"};
const lens={...effect,id:"lens",type:"depth_blur",gain:0,limit:18,focus:{track:"head"}};
const lamp={...effect,id:"key",type:"world_light",pos:[-.3,-.15,.5],reach:.4,power:0,shadows:"visible"};
const marker={id:"mark",type:"shape",geometry:"rect",size:[.06,.09],position:[-.22,-.45],camera:"room",z:Z,fill:"#0000ff"};
await call({op:"apply",base:rev,add:[marker]});
const original=await still("original");
await call({op:"apply",base:rev,add:[lens,lamp]});
assert(original.equals(await still("disabled")),"zero gain and power must be exact");
await set("lens.gain",34);
const sharpFace=await still("near");
await set("lens.focus",3.8);
const softFace=await still("far");
const eye=(a:Buffer)=>average(218,340,104,78,detail(a));
const background=(a:Buffer)=>average(15,25,125,120,detail(a));
const mark=(a:Buffer)=>average(95,146,54,30,delta(a,original));
console.log({Z,detail:[original,sharpFace,softFace].map(a=>[eye(a),background(a),mark(a)])});
assert(eye(sharpFace)>eye(original)*.7&&eye(softFace)<eye(sharpFace)*.45);
assert(background(sharpFace)<background(original));
assert(mark(sharpFace)<1&&mark(softFace)>20);
// The hand is in front of the face. Measure each sharp boundary at its
// own focus plane, then check that pulling away produces outward coverage.
const {planes:{z}}=await call({op:"measure",id:"room",at:"0f",what:"track"});
const depth=await readVisionPlane(join(dir,"vision"),z);
const handZ=depth[Math.floor(250*z.height/H)*z.width+Math.floor(100*z.width/W)];
assert(handZ<Z*.8);
await set("lens.focus",handZ);
const sharpHand=await still("hand");
const {planes:{matte}}=await call({op:"measure",id:"person",at:"0f",what:"track"});
const alpha=await readVisionPlane(join(dir,"vision"),matte);
const A=(x:number,y:number)=>alpha[Math.floor((y+.5)*matte.height/H)*matte.width+Math.floor((x+.5)*matte.width/W)];
let edges=0,dark=0,spread=0;
for(let y=205;y<365;y++)for(let x=18;x<420;x++){
  const k=3*(y*W+x)+1;
  if(A(x,y)||original[k]<180||Math.max(A(x-16,y),A(x+16,y))<250)continue;
  edges++;
  if((x<160?sharpHand:sharpFace)[k]<original[k]-16)dark++;
  if(softFace[k]<original[k]-16)spread++;
}
console.log({edges,dark,spread});
assert(edges>100&&dark===0&&spread>100);
await call({op:"apply",base:rev,set:[{path:"lens.gain",value:0},{path:"key.power",value:.6}]});
const left=await still("left");
await set("key.pos",[.3,-.15,.5]);
const right=await still("right");
const diff=delta(left,right);
const side=average(170,320,164,145,diff);
assert(side>1);
await set("key.pos",[.3,-.15,-2]);
const distant=await still("distant");
const energy=(a:Buffer)=>average(170,320,164,145,delta(a,original));
console.log({side,energy:[energy(left),energy(right),energy(distant)]});
assert(energy(right)>energy(distant)*3);
const title={id:"letter",type:"text",camera:"room",z:1.325,yaw:-37,extrusion:.084,size:.48,text:"H",fill:"#fa0000",until:"12f"};
await call({op:"apply",base:rev,remove:["mark"],set:[{path:"key.power",value:0}],add:[title]});
const solid=await still("solid");
await set("letter.depth_occlusion",{subject:"person",scene:"room",band:.005});
const gated=await still("crossing");
let face=0,wall=0,hidden=0;
for(let y=320;y<560;y++)for(let x=140;x<360;x++){
  const k=(y*W+x)*3;
  if(solid[k+1]>2||solid[k]<145||A(x,y)<254)continue;
  if(gated[k+1]<2&&gated[k]>240)face++;
  if(gated[k+1]<2&&gated[k]>150&&gated[k]<230)wall++;
  if(Math.abs(gated[k+1]-original[k+1])<=1&&original[k+1]>25)hidden++;
}
console.log({face,wall,hidden});
assert(Math.min(face,wall,hidden)>100);
await call({op:"apply",base:rev,set:[{path:"lens.gain",value:24},{path:"key.power",value:.4}],add:[
  {id:"rack",target:"lens.focus",ease:"linear",keys:[{at:"0f",value:Z},{at:"29f",value:3.8}]},
  {id:"move",target:"key.pos",ease:"linear",keys:[{at:"0f",value:[-.3,-.15,.5]},{at:"29f",value:[.3,-.15,.5]}]}
]});
const a=await movie("optics");
await set("letter.extrusion",.025);
const b=await movie("revision");
assert.equal(b.reused,18);
assert(b.audio.cached&&b.audio.samples===48000);
const before=video(a.path),after=video(b.path);
assert.equal(before.length,30);
assert(before.slice(0,12).every((v,i)=>v!==after[i]));
assert.deepEqual(before.slice(12),after.slice(12));
assert.equal(pts(a.path),pts(b.path));
assert.equal(audio(a.path),audio(b.path));
await playback(b.path);

// Test exact decoded presentations, including both sides of the named cut.
const map={ramp:[["0f","0f"],["12f","6f"],["24f","24f"]],tail:[["24f","18f"],["30f","24f"]]};
await call({op:"apply",base:rev,remove:["rack","move","key","lens","letter","person","room","head"],
  set:[{path:"host.map",value:map}]});
const ramp=await movie("ramp"),base=video(reference.path);
assert.equal(ramp.audio.samples,48000);
const expected=base.map((_,i)=>i<12?Math.floor(i/2):i<24?6+Math.floor((i-12)*1.5):i-6);
assert.deepEqual(video(ramp.path),expected.map(i=>base[i]));
for(const i of [0,11,12,13,23,24,29]){
  const {sample}=await call({op:"measure",id:"host",what:"source",at:i+"f"});
  assert.equal(sample.displayID,expected[i]);
}
for(const end of ["15f","0f"]){
  const bad=await execute(dir,{op:"apply",base:rev,set:[{path:"host.map",value:[["0f","15f"],["30f",end]]}]});
  assert(!bad.ok&&bad.diagnostics[0].code==="audio_reverse");
}
await set("host.map",{hold:{audio:false,knots:[["0f","15f"],["15f","15f"]]},back:{audio:false,knots:[["15f","15f"],["30f","0f"]]}});
const reverse=await movie("reverse");
assert.deepEqual(video(reverse.path),base.map((_,i)=>base[i<=15?15:30-i]));
assert(!reverse.audio);
// Calibrate pitch independently of the changing voice. Measure both
// stretches and the post-cut tail on the exact 48 kHz output grid.
await call({op:"apply",base:rev,add:[{type:"audio",id:"calibration",asset:"tone",map}]});
const wave=await call({op:"render",kind:"wav",rev,out:join(root,"mapped.wav")},"wave");
assert.equal(wave.samples,48000);
const pitch=[];
for(const [start,end] of [[0,19200],[19200,38400],[38400,48000]]){
  const filter="atrim=start_sample="+start+":end_sample="+end+",asetnsamples=n="+(end-start)+":p=0,"+
    "astats=metadata=1:reset=1,ametadata=mode=print:key=lavfi.astats.1.Zero_crossings:file=-";
  const metrics=ff(wave.path,"-af",filter,"-f","null");
  const crossings=Number(metrics.match(/Zero_crossings=([0-9.]+)/)?.[1]);
  const hz=crossings*24000/(end-start);
  assert(Math.abs(hz-440)<4,"Pitch changed to "+hz);
  pitch.push(hz);
}
console.log({pitch});
console.log({times,reused:b.reused,frames:before.length,device:a.device});
