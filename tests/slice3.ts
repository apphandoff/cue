import {project,projective} from "../src/renderer/mat.js";
import {Gpu} from "../src/renderer/browser.js";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync,mkdtempSync} from "node:fs";
import {join,resolve} from "node:path";
import sharp from "sharp";
import {execute,type Request} from "../src/backend.js";
import {playback} from "./playback.js";

mkdirSync("scratch",{recursive:true});
const root=mkdtempSync(resolve("scratch","slice3-"));
let dir=join(root,"edit");
console.log(root);
const range:[string,string]=["0s","1s"],times:Record<string,number>={};
let rev=0;
async function call(req:Request,label?:string){
  const t=performance.now(),r=await execute(dir,req);
  if(label)console.log(label,times[label]=Math.round(performance.now()-t));
  assert(r.ok&&(r.state==="ready"||req.op==="apply"&&req.base===0),JSON.stringify(r.diagnostics));
  rev=r.rev!;
  return r.result as Record<string,any>;
}
const set=(path:string,value:unknown)=>call({op:"apply",base:rev,set:[{path,value}]});
const box=async(id:string,at="15f")=>(await call({op:"measure",what:"box",id,at})).box;
const value=async(path:string,at="15f")=>(await call({op:"measure",what:"value",path,at})).value;
const movie=(name:string)=>call({op:"render",kind:"mp4",lossless:true,verify:true,rev,out:join(root,name+".mp4")},name);
async function still(name:string,at="15f"){
  const {path}=await call({op:"render",kind:"png",rev,at,out:join(root,name+".png")},name);
  const pixels=await sharp(path).ensureAlpha().raw().toBuffer();
  return (x:number,y:number)=>[...pixels.subarray(4*(540*y+x),4*(540*y+x)+3)];
}
const near=(a:number,b:number,eps=1e-6)=>assert(Math.abs(a-b)<eps,a+" != "+b);
await call({op:"create",format:{size:[540,960],fps:[30,1],range},assets:{file:{path:"_test/sample video to edit (3).mp4"}}});
await call({op:"apply",base:rev,add:[
  {id:"host",type:"video",asset:"file",src:range,gain:-6},
  {id:"head",type:"track",clip:"host",part:"face"},
  {id:"hand",type:"track",clip:"host",part:"right_hand",ref:"16f"},
  {id:"person",type:"matte",clip:"host"},
  {id:"room",type:"reconstruct",clip:"host",subject:"person"}
]});
await call({op:"prepare",targets:["head","hand","room"],range,base:rev},"prepare");
const rect={type:"shape",geometry:"rect"};
const gate={subject:"person",scene:"room"};
await call({op:"apply",base:rev,set:[{path:"host.lock",value:{anchor:[276,380],track:"head",zoom:1.2,strength:.5}}],add:[
  {id:"stage",type:"group",mode:"unbound",at_depth:{scene:"room",track:"head"}},
  {...rect,id:"front",parent:"stage",position:[0,-.055],size:[1.25,.1],yaw:-60,depth_occlusion:{...gate,band:.015}},
  {...rect,id:"back",parent:"stage",position:[0,.055],size:[1.25,.1],yaw:-60,depth_occlusion:{...gate,band:.12}},
  {...rect,id:"under",parent:"stage",position:[0,.2],size:[1,.09],behind:"person",fill:"#00ff00"},
  {...rect,id:"ramp",size:[60,120],position:[60,100],fill:{gradient:["#ff0000","#0000ff"]}},
  {id:"slide",target:"ramp.position",mode:"add",ease:{hermite:[[0,0],[0,0]]},keys:[{at:"0f",value:[0,0]},{at:"30f",value:[40,0]}]},
  {...rect,id:"base",size:[120,120],position:[440,100],fill:"#000000"},
  {...rect,id:"live",size:[80,80],position:[440,100],fill:{picture:"host"}},
  {id:"line",type:"shape",geometry:"M 0 0 L 160 0",position:[270,185],trim:[0,.5],weight:8,stroke:"#00ff00"},
  {id:"words",type:"text",text:"I I",position:[270,90],size:60,fill:"#0000ff",spans:[{range:[0,1],fill:"#ff0000"}]},
  {id:"layout",type:"distribute_collection",items:"words.words",rule:"line",start:[-60,0],step:[120,0]}
]});
const head=await call({op:"measure",id:"head",at:"15f",what:"track"});
near(head.output[0],(270+(head.unlocked[0]-270)*1.2+276)/2);
assert.deepEqual((await box("ramp")).center,[80,100]);
const pixels=await still("gate");
assert(pixels(80,50)[0]>235&&pixels(80,150)[2]>235);
assert.deepEqual(pixels(210,90),[255,0,0]);
assert.deepEqual(pixels(330,90),[0,0,255]);
assert.deepEqual(pixels(210,185),[0,255,0]);
assert(pixels(300,185)[0]>100&&pixels(440,100)[0]>100);
for(const y of [337,415]){
  assert(Math.min(...pixels(220,y))>250);
  assert(pixels(355,y)[2]<190);
}
assert(pixels(420,528)[1]>250&&pixels(240,528)[1]<140);
const plan=(await call({op:"measure",what:"plan",at:"15f"})).plan;
const crossing=plan.exposures[0].layers[0].split.crossing;
assert.deepEqual(crossing.layers.map((l:{band:number})=>l.band).sort(),[.015,.12]);

// Use the same occurrence for real hand reads, camera lock and plate playback.
const remove=["stage","front","back","under","ramp","slide","base","live","line","words","layout"];
const tool={type:"add_tool",id:"lift",version:1,params:{hand:"track",amount:"number",color:"color"},body:[
  {...rect,id:"dots",size:[18,18],position:{each:{left:[110,610],right:[300,610]}},fill:"$color"},
  {type:"field",id:"weight",items:"@dots",expression:"1-smoothstep(0,800,distance(p,$hand.xy))"},
  {type:"property_relationship",id:"rise",target:"@dots.position.y",mode:"add",expression:"-$amount * @weight"},
  {id:"shift",type:"motion",target:"@dots.position",mode:"add",ease:"linear",
    keys:[{at:"0f",value:[0,0]},{at:"30f",value:[0,20]}]}
]};
await call({op:"apply",base:rev,remove,add:[tool,
  {type:"use",id:"wave",tool:"lift@1",args:{hand:"hand",amount:30,color:"#ff0000"}},
  {...rect,id:"follow",size:[12,12],follow:{track:"head",axes:"similarity",offset:[20,0]}},
  {type:"camera",id:"eye",focal:500},
  {...rect,id:"offset",size:[10,10],camera:"eye",z:500,follow:{track:"head",offset:[0,0,100]}}
]});
const start=await call({op:"measure",id:"head",what:"track",at:"0f"});
const c=head.axes[0]*start.axes[0]+head.axes[2]*start.axes[2];
near((await box("follow")).center[0],head.output[0]+20*c*head.scale/start.scale);
near((await box("offset")).center[0],270+(head.output[0]-270)*5/6);
const y=async(slot:string,at="15f")=>(await box("wave__dots."+slot,at)).center[1];
const check=async(amount:number,i=15)=>{
  const at=i+"f",xy=(await call({op:"measure",what:"track",id:"hand",at})).output;
  for(const [key,x] of [["left",110],["right",300]] as const){
    const f=Math.min(1,Math.hypot(x-xy[0],610-xy[1])/800);
    near(await y(key,at),610+20*i/30-amount*(1-f*f*(3-2*f)));
  }
};
await check(30);
await set("wave__dots.left.fill","#0000ff");
await call({op:"apply",base:rev,set:[{path:"wave.amount",value:85},{path:"wave.color",value:"#00ff00"}]});
for(const i of [0,15,29])await check(85,i);
const ink=await still("tool");
assert.deepEqual(ink(110,Math.round(await y("left"))),[0,0,255]);
assert.deepEqual(ink(300,Math.round(await y("right"))),[0,255,0]);
await call({op:"apply",base:rev,unset:["wave__dots.left.fill"],add:[{...tool,version:2}]});
assert.equal(await value("wave__dots.left.fill"),"#00ff00");
assert.equal((await call({op:"inspect",id:"wave__dots.left"})).origin.version,"lift@1");
const panel={type:"group",mode:"plate",id:"panel",parent:"rig",size:[540,960],width:405,z:500,yaw:-15};
await call({op:"apply",base:rev,remove:["wave","follow","offset"],set:[{path:"host.show",value:false}],add:[
  {type:"group",id:"rig",mode:"unbound",camera:"eye"},
  {id:"move",target:"eye.position",ease:"linear",keys:[{at:"0s",value:[-20,0,0]},{at:"1s",value:[20,0,0]}]},
  panel,{id:"picture",type:"compose.video",parent:"panel",clip:"host"},
  {...rect,id:"bar",parent:"panel",size:[540,80],position:[270,410],behind:"person",fill:"#00ff00"},
  {id:"label",parent:"panel",type:"text",text:"I",position:[270,145],size:100,fill:"#ff0000",until:"12f"}
]});
const coord=async(id:string,at:string,u:number,v:number)=>{
  const {outlines}=await call({op:"measure",id,at,what:"outline"});
  return project(outlines[0].matrix,u,v).map(Math.round);
};
const ref=await coord("picture","0f",0,0),last=await coord("picture","29f",0,0);
assert(ref[0]-last[0]>35);
const a=await movie("plate");
await set("label.fill","#0000ff");
const b=await movie("revision");
assert.equal(b.reused,18);
assert(b.audio.cached&&b.audio.samples===48000);
function ff(file:string,...args:string[]){
  return execFileSync("ffmpeg",["-v","error","-i",file,...args,"-"],{encoding:"utf8",windowsHide:true});
}
const video=(file:string)=>ff(file,"-an","-f","framehash").split(/\r?\n/).filter(x=>x.startsWith("0,"));
const audio=(file:string)=>ff(file,"-vn","-c:a","pcm_f32le","-f","hash","-hash","sha256");
const pts=(file:string)=>execFileSync("ffprobe",["-v","error","-show_entries","packet=stream_index,pts,duration","-of","csv",file],{encoding:"utf8",windowsHide:true});
const first=video(a.path),second=video(b.path);
assert.equal(first.length,30);
assert(first.slice(0,12).every((v,i)=>v!==second[i]));
assert.deepEqual(first.slice(12),second.slice(12));
assert.equal(pts(a.path),pts(b.path));
assert.equal(audio(a.path),audio(b.path));
function rgb(file:string,w=540,h=960){
  const bytes=execFileSync("ffmpeg",["-v","error","-i",file,"-an","-pix_fmt","rgb24","-f","rawvideo","-"],
    {maxBuffer:96*1024*1024,windowsHide:true});
  return (i:number,[x,y]:number[])=>{
    const k=3*((i*h+y)*w+x);
    return [...bytes.subarray(k,k+3)];
  };
}
const original=rgb(a.path),revised=rgb(b.path);
for(const i of [0,10]){
  const at=i+"f",label=await coord("label",at,0,0);
  const right=await coord("bar",at,200,0),center=await coord("bar",at,0,0);
  assert(original(i,label)[0]>225&&revised(i,label)[2]>225);
  assert(original(i,right)[1]>230&&original(i,center)[1]<220);
  assert.deepEqual(original(i,[10,10]),[0,0,0]);
}
await playback(b.path);
const cut={id:"cut",type:"transition",at:"5f",until:"25f",a:"one",b:"two"};
const layer={...rect,size:[540,960]};
const invalid=await execute(dir,{op:"apply",base:rev,add:[
  {...layer,id:"one",until:"19f"},{...layer,id:"two"},cut
]});
assert(!invalid.ok&&invalid.diagnostics[0].code==="missing_handle");
assert.deepEqual(invalid.diagnostics[0].project,[[19,30],[5,6]]);
await call({op:"apply",base:rev,remove:["picture","bar","label","panel","rig","move","eye"],add:[
  {...layer,id:"one",fill:"#ff0000"},{...layer,id:"two",fill:"#0000ff"},
  {...rect,id:"mask",opacity:0,size:[60,60]},cut
]});
const dissolve=await still("dissolve");
assert(dissolve(270,480).every((v,i)=>Math.abs(v-[188,0,188][i])<=1));
await call({op:"apply",base:rev,set:[{path:"cut.keep",value:"mask.coverage"},
  {path:"cut.expand",value:10},{path:"cut.tint",value:"#00ff00"},{path:"cut.mix",value:.5}]});
const masked=await still("masked");
assert(masked(305,480).every((v,i)=>Math.abs(v-[188,188,0][i])<=1));
assert.deepEqual(masked(315,480),[0,0,255]);

// The roof moves independently of the output grid. Project four corners and a text center from each PTS.
dir=join(root,"roof");
await call({op:"create",format:{size:[960,540],fps:[50,1],range},assets:{raw:{path:"_test/sample video to edit (1).mp4"}}});
const corners=[[324,93],[427,91],[392,132],[320,137]].map(([x,y])=>[x/960,y/540]);
await call({op:"apply",base:rev,add:[
  {id:"shot",type:"video",asset:"raw",src:range,audio:false},
  {id:"roof",type:"track",part:"plane",corners,clip:"shot"},
  {...rect,id:"mark",size:[100,50],pin:{track:"roof"},fill:"#ff0000"},
  {id:"pinText",type:"text",text:"T",size:32,pin:{track:"roof"},scale:.5,fill:"#00ff00"}
]});
await call({op:"prepare",base:rev,range,targets:["pinText"]},"plane");
const pinned=await call({op:"render",kind:"mp4",verify:true,rev,out:join(root,"pin.mp4")},"pin");
// Close the editor before the 50 fps player starts its separate compositor.
await Gpu.shutdown();
const frame=rgb(pinned.path,960,540);
const centers=[];
for(let i=0;i<50;i++){
  const {H,support}=await call({op:"measure",what:"track",id:"roof",at:i+"f"});
  assert(support.inliers>=12&&support.quadrants>=3&&support.heldOutError<=2);
  for(const [u,v] of [[.1,.1],[.9,.1],[.1,.9],[.9,.9],[.5,.5]]){
    const [x,y]=project(projective(H),u,v),p=[Math.floor(x*960),Math.floor(y*540)];
    if(u===.5)centers.push(x*960);
    const [r,g]=frame(i,p);
    assert(u===.5?g>r+45:r>g+160,"Pin sample "+[i,x,y,r,g]);
  }
}
assert(Math.abs(centers[49]-centers[0])>2);
await playback(pinned.path);
console.log({times,untouched:b.reused,travel:centers[49]-centers[0]});
