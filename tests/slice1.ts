// Explicit network smoke. Sends exactly one second of portrait audio to Groq.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync,mkdtempSync} from "node:fs";
import {join,resolve} from "node:path";
import sharp from "sharp";
import {execute,type Request} from "../src/backend.js";
import {srgbToLinear} from "../src/color.js";
import {inverse,project} from "../src/renderer/mat.js";
import {readVisionPlane} from "../src/vision/index.js";
import {playback} from "./playback.js";

assert(process.env.GROQ_API_KEY,"Set GROQ_API_KEY for the live word timing check");
mkdirSync("scratch",{recursive:true});
const root=mkdtempSync(resolve("scratch","slice1-")),dir=join(root,"edit");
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
  {type:"video",id:"host",asset:"file",src:range,gain:-6,pan:-1},
  {type:"audio",id:"bed",asset:"file",src:range,gain:-6,pan:1,duck:"host",reduction:9},
  {type:"track",id:"head",part:"face",clip:"host"},
  {type:"track",id:"palm",part:"right_hand",clip:"host",ref:"16f"},
  {type:"matte",id:"person",clip:"host"}
]});
for(const key of ["person","head","palm","speech:host"]){
  const speech=key==="speech:host";
  const prepared=await call({op:"prepare",base:rev,targets:[key],range,
    ...speech?{allowRemote:["speech"] as "speech"[],language:"en"}:{}},key);
  assert.equal(prepared.tasks[0].cached,false);
  if(speech)assert.equal(prepared.tasks[0].provider,"groq-whisper-large-v3");
}
const {clip}=await call({op:"inspect",id:"host"},"inspect");
assert.equal(clip.anchors.length,3);
const words=clip.speech.words;
assert(words.length>=2);
for(const word of words){
  assert.deepEqual((await call({op:"measure",what:"time",at:word.anchor})).at,word.output[0]);
  assert.deepEqual(word.output,word.source);
}
console.log(JSON.stringify(words.map((w:any)=>[w.word,w.output])));
await call({op:"apply",base:rev,set:[{path:"host.lock",value:{track:"head",anchor:[276,380],zoom:1.16}}],add:[
  {type:"shape",geometry:"rectangle",id:"band",size:[540,400],position:[270,420],fill:"#ffffff",behind:"person"},
  {type:"shape",geometry:"rectangle",id:"box",size:[24,24],follow:{track:"palm",offset:[110,0]},fill:"#00ff00",glow:{strength:.5,spread:3}},
  {type:"text",text:"T",id:"title",fill:"#ff0000",size:70,position:[270,90],until:"12f"}
]});
const track=(id:string,at:string)=>call({op:"measure",what:"track",id,at});
const positions=[];
for(const at of ["0f","15f","29f"]){
  const head=await track("head",at),palm=await track("palm",at);
  const [x,y]=(await call({op:"measure",what:"box",id:"box",at})).box.center;
  assert(Math.hypot(head.output[0]-276,head.output[1]-380)<.001);
  assert(Math.hypot(x-palm.output[0]-110,y-palm.output[1])<.001);
  positions.push([Math.floor(x),Math.floor(y)]);
}
assert(Math.abs(positions[0][1]-positions[1][1])>100);
const movie=(id:string)=>call({op:"render",kind:"mp4",lossless:true,verify:true,out:join(root,id+".mp4"),rev},id);
const before=await movie("original");
assert.equal(before.frames,30);
assert.equal(before.audio.samples,48000);
const still=await call({op:"render",kind:"png",at:"15f",out:join(root,"edge.png"),rev},"png");
const pixels=await sharp(still.path).raw().toBuffer();
const pixel=(x:number,y:number)=>pixels.subarray(4*(y*540+x),4*(y*540+x+1));
const [bx,by]=positions[1];
assert.deepEqual([...pixel(bx,by)],[0,255,0,255]);
assert(pixel(bx+14,by)[0]<255,"glow reaches outside the box");
const plane=(await track("person","15f")).planes.matte;
const alpha=await readVisionPlane(join(dir,"vision"),plane);
const m=inverse((await call({op:"measure",what:"source",id:"host",at:"15f"})).matrix);
const a=(x:number,y:number)=>alpha[y*plane.width+x]/255;
// For white ink behind any foreground, linear RGB is bounded below by 1-alpha.
// Double-multiplying edge colors or darkening uncovered ink violates that bound.
function edges(left:number,top:number,right:number,bottom:number){
  let mixed=0,solid=0,clear=0;
  for(let y=top;y<bottom;y++)for(let x=left;x<right;x++){
    const [u,v]=project(m,x+.5,y+.5),sx=u*plane.width-.5,sy=v*plane.height-.5;
    const i=Math.floor(sx),j=Math.floor(sy),dx=sx-i,dy=sy-j;
    const opacity=(1-dy)*((1-dx)*a(i,j)+dx*a(i+1,j))+dy*((1-dx)*a(i,j+1)+dx*a(i+1,j+1));
    const value=srgbToLinear(Math.min(...pixel(x,y))/255);
    if(opacity>.05&&opacity<.95){
      mixed++;
      assert(value>=1-opacity-.018,"Dark fringe at "+[x,y]);
    }
    if(opacity===1&&value<.8)solid++;
    if(opacity===0&&value>.98)clear++;
  }
  assert(mixed>100&&solid>100&&clear>100);
  return mixed;
}
console.log({hair:edges(130,224,400,310),hand:edges(6,460,150,612)});
const change=await call({op:"apply",base:rev,set:[{path:"title.fill",value:"#0000ff"}]},"change");
assert.deepEqual(change.changed,["title.fill"]);
const after=await movie("revised");
assert.equal(after.reused,18);
assert.equal(after.audio.cached,true);
assert.equal(after.audio.digest,before.audio.digest);
function ff(file:string,...args:string[]){
  return execFileSync("ffmpeg",["-v","error","-i",file,...args,"-"],{encoding:"utf8",windowsHide:true});
}
const video=(file:string)=>ff(file,"-an","-f","framehash").split(/\r?\n/).filter(x=>x.startsWith("0,"));
const audio=(file:string)=>ff(file,"-vn","-c:a","copy","-f","framehash");
const first=video(before.path),second=video(after.path);
assert.equal(first.length,30);
assert.deepEqual(first.slice(12),second.slice(12));
assert(first.slice(0,12).every((v,i)=>v!==second[i]));
const pts=(file:string)=>execFileSync("ffprobe",["-v","error","-show_entries","packet=stream_index,pts,duration","-of","csv",file],{encoding:"utf8",windowsHide:true});
assert.equal(pts(before.path),pts(after.path));
assert.equal(audio(before.path),audio(after.path));
function rightLevel(file:string){
  const stats=ff(file,"-t","1","-vn","-af","atrim=end=1,astats=metadata=1:reset=0,ametadata=print:key=lavfi.astats.2.RMS_level:file=-","-f","null");
  return Number(stats.trim().split("=").at(-1));
}
const duck=rightLevel(src)-6-rightLevel(before.audio.path);
assert(duck>3&&duck<=9.01,"Measured ducking in dB: "+duck);
console.log({times,duck,reused:after.reused});
await playback(after.path);
