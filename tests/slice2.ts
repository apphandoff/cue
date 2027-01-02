import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync,mkdtempSync} from "node:fs";
import {join,resolve} from "node:path";
import {execute,type Request} from "../src/backend.js";
import {readVisionPlane} from "../src/vision/index.js";
import {playback} from "./playback.js";

mkdirSync("scratch",{recursive:true});
const root=mkdtempSync(resolve("scratch","slice2-")),dir=join(root,"edit");
const src="_test/sample video to edit (3).mp4",range:[string,string]=["0s","1s"];
const times:Record<string,number>={};
let rev=0;
async function call(req:Request,label?:string){
  const t=performance.now(),r=await execute(dir,req);
  if(label)times[label]=Math.round(performance.now()-t);
  assert(r.ok&&(r.state==="ready"||req.op==="apply"&&req.base===0),JSON.stringify(r.diagnostics));
  rev=r.rev!;
  return r.result as Record<string,any>;
}
console.log(root);
await call({op:"create",format:{range,size:[540,960],fps:[30,1]},assets:{file:{path:src}}},"create");
await call({op:"apply",base:rev,add:[
  {type:"video",id:"host",asset:"file",src:range,gain:-6},
  {type:"track",id:"head",part:"face",clip:"host"},
  {type:"matte",id:"person",clip:"host"},
  {type:"reconstruct",id:"room",clip:"host",ref:"0f",subject:"person"}
]});
const pending=await execute(dir,{op:"measure",what:"at_depth",id:"head",scene:"room",at:"0f"});
assert(pending.diagnostics.some(d=>d.code==="evidence_pending"&&d.requestId==="person"));
for(const key of ["person","head","room"]){
  const {tasks}=await call({op:"prepare",base:rev,targets:[key],range},key);
  assert.equal(tasks.at(-1).cached,false);
  if(key==="room")assert.equal(tasks.at(-1).provider,"depth-anything-v2-small");
}
const scene=(await call({op:"inspect",id:"room"})).effective;
assert.equal(scene.precision,"float32");
assert.equal(scene.poseSupport,"view");
const cached=await call({op:"prepare",base:rev,targets:["room"],range},"cached");
assert(cached.tasks.every((t:{cached:boolean})=>t.cached));
const lift=(at:string)=>call({op:"measure",what:"at_depth",id:"head",scene:"room",at});
const value=async(path:string,at="6f")=>(await call({op:"measure",what:"value",path,at})).value;
const box=async(id:string,at="6f")=>(await call({op:"measure",what:"box",id,at})).box;
const movie=(id:string)=>call({op:"render",kind:"mp4",lossless:true,verify:true,out:join(root,id+".mp4"),rev},id);
const plate=await movie("plate");
await call({op:"apply",base:rev,add:[
  {type:"group",mode:"unbound",id:"stage",at_depth:{track:"head",scene:"room"},
    depth_occlusion:{subject:"person",scene:"room",band:.045}},
  {type:"group",mode:"unbound",id:"inner",parent:"stage",yaw:-60,z:.12},
  {type:"shape",geometry:"rect",id:"card",parent:"inner",size:[1.5,1.15],fill:"#ffffff"},
  {type:"shape",geometry:"rect",id:"dots",parent:"stage",size:[.05,.05],until:"16f",
    rotation:{each:{a:0,b:0,c:0,d:0}},fill:"#0000ff"},
  {type:"distribute_collection",id:"ring",items:"dots",rule:"orbit",center:[0,-.29,-.35],
    rx:.13,ry:.04,rz:.08,facing:"camera",phase:30},
  {type:"event",id:"hit",at:"1f",peak:"4f",release:"12f"},
  {id:"fade",target:"dots.opacity",event:"hit",offset:"1f",stagger:"1f",ease:"linear",
    keys:[{at:"0f",value:.3},{at:"on_peak",value:1},{at:"on_release",value:.3}]},
  {id:"pulse",target:"dots.a.scale",event:"hit",offset:"1f",ease:"linear",
    keys:[{at:"0f",value:1},{at:"on_peak",value:1.5},{at:"on_release",value:1}]}
]},"graph");
const change=(path:string,value:unknown)=>call({op:"apply",base:rev,set:[{path,value}]});
const channels=(at:string)=>Promise.all(["dots.a.opacity","dots.a.scale","dots.b.opacity"].map(k=>value(k,at)));
assert.deepEqual(await channels("6f"),[1,1.5,.825]);
const invalid=await execute(dir,{op:"apply",base:rev,set:[{path:"hit.peak",value:"13f"}]});
assert(!invalid.ok&&invalid.diagnostics.some(d=>d.code==="event_order"));
const peak=await change("hit.peak","7f");
assert.deepEqual(peak.changed,["hit.peak"]);
for(const id of ["fade","pulse"])assert(peak.affected.nodes.includes(id));
const shifted=await channels("9f");
assert.deepEqual(shifted.slice(0,2),[1,1.5]);
assert(Math.abs(shifted[2]-.9)<1e-12);
assert.equal(await value("dots.b.opacity","10f"),1);
const [opacity,scale]=await channels("6f");
assert(opacity<1&&scale<1.5);
await change("dots.a.fill","#ff0000");
await change("dots.fill","#00ff00");
const slots=()=>value("dots.slots"),members=await slots();
const centers=async()=>Promise.all(["a","b","c","d"].map(async key=>(await box("dots."+key)).center));
const original=await centers();
assert.equal(new Set(original.map(x=>x[0])).size,4);
const before=await movie("original");
const radius=await change("ring.rx",.21);
assert.deepEqual(radius.changed,["ring.rx"]);
assert.deepEqual(await slots(),members);
assert.equal(await value("dots.a.fill"),"#ff0000");
assert.equal(await value("dots.b.fill"),"#00ff00");
const revised=await centers();
assert(revised.every(([x,y],i)=>Math.abs(x-original[i][0])>15&&y===original[i][1]));
const after=await movie("revised");
assert.equal(after.reused,14);
assert.equal(after.audio.cached,true);
assert.equal(after.audio.samples,48000);
function ff(file:string,...args:string[]){
  return execFileSync("ffmpeg",["-v","error","-i",file,...args,"-"],{encoding:"utf8",windowsHide:true});
}
const video=(file:string)=>ff(file,"-an","-f","framehash").split(/\r?\n/).filter(x=>x.startsWith("0,"));
const audio=(file:string)=>ff(file,"-vn","-c:a","pcm_f32le","-f","hash","-hash","sha256");
const pts=(file:string)=>execFileSync("ffprobe",["-v","error","-show_entries","packet=stream_index,pts,duration","-of","csv",file],{encoding:"utf8",windowsHide:true});
const first=video(before.path),second=video(after.path);
assert.equal(first.length,30);
assert(first.slice(0,16).every((v,i)=>v!==second[i]));
assert.deepEqual(first.slice(16),second.slice(16));
assert.equal(pts(before.path),pts(after.path));
assert.equal(audio(before.path),audio(after.path));

// Use luma to avoid 4:2:0 chroma bleed. Compare against an independent export of the source.
function luma(file:string){
  return execFileSync("ffmpeg",["-v","error","-i",file,"-an","-vf","extractplanes=y","-f","rawvideo","-"],
    {maxBuffer:16*1024*1024,windowsHide:true});
}
const reference=luma(plate.path),rendered=luma(after.path);
const observation=async(id:string,at:string)=>(await call({op:"measure",what:"track",id,at})).planes;
let edges=0,over=0,under=0;
for(let i=0;i<30;i++){
  const at=i+"f",anchor=await lift(at);
  assert.equal(anchor.basisID,scene.basisID);
  const track=await call({op:"measure",what:"track",id:"head",at});
  assert(Math.hypot(anchor.output[0]-track.output[0],anchor.output[1]-track.output[1])<1e-6);
  const [X,,Z]=anchor.position;
  const {matte}=await observation("person",at),{z}=await observation("room",at);
  const alpha=await readVisionPlane(join(dir,"vision"),matte),depth=await readVisionPlane(join(dir,"vision"),z);
  function sample(p:typeof z,data:Uint8Array|Uint16Array|Float32Array,x:number,y:number){
    const u=(x+.5)*p.width/540-.5,v=(y+.5)*p.height/960-.5;
    const a=Math.floor(u),b=Math.floor(v),t=u-a,s=v-b,k=a+p.width*b;
    return (1-s)*((1-t)*data[k]+t*data[k+1])+s*((1-t)*data[k+p.width]+t*data[k+p.width+1]);
  }
  let near=0,front=0,far=0,back=0,hair=0,mixed=0,soft=0,torso=0;
  for(let y=230;y<600;y++)for(let x=160;x<395;x++){
    const k=(960*i+y)*540+x,Y=rendered[k],base=reference[k];
    const a=sample(matte,alpha,x,y)/255;
    // Intersect the output ray with the nested plane yawed -60 degrees about the lifted head.
    const card=(Z+.12-Math.sqrt(3)*X)/(1-Math.sqrt(3)*(x+.5-270)/960);
    if(x>310&&y<345&&a>.05&&a<.95){
      mixed++;
      const lower=16+219*(1.099*(1-a)**.45-.099);
      assert(Y>=lower-6,"BT.709 luma below the white-behind bound at "+[i,x,y]);
      if(Y<215&&Y>base+10)soft++;
    }
    if(a<.999||base>190)continue;
    const d=card-sample(z,depth,x,y);
    if(d<-.09){near++;if(Y>223)front++}
    if(d>.09){
      far++;
      if(y<345&&x>305)hair++;
      if(y>540)torso++;
      if(Math.abs(Y-base)<12)back++;
    }
  }
  assert(near>1000&&front/near>.995,"Near pixels must cover the speaker at "+at);
  assert(hair>1000&&torso>10000&&back/far>.995,"Far pixels must preserve hair and torso at "+at);
  assert(mixed>300&&soft>20,"Expected a soft moving hair edge at "+at);
  edges+=mixed;over+=front;under+=back;
}
console.log({times,device:scene.device,grid:scene.grid,edges,over,under,reused:after.reused});
await playback(after.path);
