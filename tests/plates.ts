import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {realpathSync} from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {client,inputs} from "./client.js";
import {playback} from "./playback.js";

// Run with node --import tsx tests/plates.ts from the checkout containing _test.
const {dir,file,send,save}=client("plates-"+Date.now());
const still=file("gesture.png"),voice=file("voice.wav"),movie=file("gesture.mp4");
const source=inputs.desk.path!,range:["0f","21f"]=["0f","21f"];
const src=["90f","111f"],ref="10f",seed=[.714,.702],corners=[[.62,.66],[.704,.63],[.79,.75],[.70,.79]];
const offset=[-92,-439];
const ffmpeg=(...args:string[])=>execFileSync("ffmpeg",["-nostdin","-v","error","-threads","2",...args],{windowsHide:true,encoding:"utf8"});
console.log(dir);
ffmpeg("-ss","3","-i",source,"-an","-vf","crop=384:288:96:966","-frames:v","1",still);
ffmpeg("-i",source,"-vn","-af","atrim=start_sample=144000:end_sample=177600","-c:a","pcm_f32le",voice);
await send("create",{op:"create",root:path.dirname(realpathSync("_test")),format:{size:[432,768],fps:[30,1],range},
  assets:{desk:inputs.desk,freeze:{path:still,kind:"image"},voice:{path:voice,kind:"audio"}}});
await send("edit",{op:"apply",base:0,add:[
  {id:"talk",type:"video",asset:"desk",src,audio:false},
  {id:"mic",type:"track",clip:"talk",part:"point",ref,seed},
  {id:"badge",type:"track",clip:"talk",part:"plane",ref,corners},
  {id:"lens",type:"camera",focal:820},
  {id:"pair",type:"group",mode:"plate",size:[816,336],width:340,at:"2f",until:"19f",camera:"lens",z:820,
    follow:{track:"mic",offset},rotation:-2,shadow:{offset:[2,9],blur:8,color:"#27190E66"}},
  {id:"paper",type:"shape",parent:"pair",geometry:"rectangle",size:[816,336],fill:"#FDF5DF"},
  {id:"then",type:"image",parent:"pair",asset:"freeze",position:[208,168],width:384},
  {id:"now",type:"group",parent:"pair",mode:"plate",position:[608,168],size:[384,288]},
  // Nested aperture sees exactly the same source crop as the registered still.
  // Let only the outer plate trim the live picture and its production sound.
  {id:"gesture",type:"video",parent:"now",asset:"desk",at:"0f",src,audio:true,width:1080,position:[444,-6]},
  {id:"tally",type:"shape",parent:"now",geometry:"ellipse",size:[24,24],position:[352,32],fill:"#FF4E28"},
  {id:"turn",target:"pair.yaw",ease:"out",keys:[{at:"2f",value:-17},{at:"18f",value:5}]},
  {id:"expose",target:"pair.opacity",ease:"smooth",keys:[
    {at:"2f",value:.2},{at:"5f",value:1},{at:"15f",value:1},{at:"18f",value:.2}]},
  {id:"lead",type:"audio",asset:"voice",src:["0f","2f"]},
  {id:"tail",type:"audio",asset:"voice",at:"19f",src:["19f","21f"]}
]});
const prepared=await send("tracks",{op:"prepare",base:1,range,targets:["mic","badge"]});
assert.equal(prepared.state,"ready");
const rejected=await send("border",{op:"apply",base:2,set:[{path:"talk.lock",value:{track:"mic",anchor:[30,30]}}]},3);
assert.equal(rejected.diagnostics[0].code,"crop_unsupported");
assert.equal(rejected.rev,2);
const before=await send("before",{op:"inspect"});
for(const f of [0,5,10,15,20]){
  const at=f+"f";
  const {result:point}=await send("point-"+f,{op:"measure",id:"mic",what:"track",at});
  const {result:plane}=await send("plane-"+f,{op:"measure",id:"badge",what:"track",at});
  assert.equal(point.source.displayID,90+f);
  assert.equal(plane.source.displayID,90+f);
  assert.ok(point.confidence>0&&plane.confidence>0);
  const {result:clip}=await send("gesture-"+f,{op:"inspect",id:"gesture",at});
  assert.equal(clip.active,f>=2&&f<19);
  if(clip.active){
    const {result:plate}=await send("plate-"+f,{op:"measure",id:"pair",what:"outline",at});
    const m:number[]=plate.outlines[0].matrix;
    for(const k of [0,1])assert.ok(Math.abs(m[12+k]/m[15]-point.output[k]-offset[k])<1e-6);
  }
  // A rigid reference square must still land on the four corners of the mic badge.
  const h:number[]=plane.H;
  for(const [i,[u,v]] of [[0,0],[1,0],[1,1],[0,1]].entries()){
    const project=(k:number)=>(h[k]*u+h[k+1]*v+h[k+2])/(h[6]*u+h[7]*v+h[8]);
    assert.ok(Math.hypot(project(0)-corners[i][0],project(3)-corners[i][1])<.005);
  }
}
const original=file("color.mp4");
await send("original",{op:"render",kind:"mp4",lossless:true,verify:true,rev:2,out:original});
await send("desaturate",{op:"apply",base:2,set:[{path:"then.grade",value:{saturation:0}}]});
const reopened=await send("reopen",{op:"inspect",rev:3},0,true);
assert.deepEqual(reopened.result.bindings,before.result.bindings);
assert.deepEqual(reopened.result.nodes,{...before.result.nodes,then:{...before.result.nodes.then,grade:{saturation:0}}});
assert.deepEqual((await send("pinned",{op:"inspect",rev:2})).result,before.result);
await send("proof",{op:"render",kind:"png",transfer:"bt709",at:ref,rev:3,out:file("pair.png")});
const {result}=await send("movie",{op:"render",kind:"mp4",lossless:true,verify:true,rev:3,out:movie});
assert.equal(result.audit.video.decoded,21);
assert.equal(result.audit.audio.decoded,33600);
await playback(movie);

// Check decoded MP4 pixels separately in the still, live crop and unedited face.
function decode(input:string,n:number){
  const rgb=execFileSync("ffmpeg",["-nostdin","-v","error","-threads","2","-ss",String(n/30),"-i",input,"-an",
    "-frames:v","1","-vf","scale=in_color_matrix=bt709","-pix_fmt","rgb24","-f","rawvideo","-"],{windowsHide:true});
  assert.equal(rgb.length,432*768*3);
  return rgb;
}
const final=decode(movie,10);
function compare(rgb:Buffer,x:number,y:number,w:number,h:number){
  let delta=0,warmth=0;
  for(let j=y;j<y+h;j++)for(let i=x;i<x+w;i++){
    const k=3*(j*432+i);
    for(let c=k;c<k+3;c++)delta+=Math.abs(rgb[c]-final[c]);
    warmth+=rgb[k]-rgb[k+2];
  }
  return {mae:delta/(w*h*3),redMinusBlue:warmth/(w*h)};
}
const crops=(rgb:Buffer)=>({still:compare(rgb,65,59,120,85),live:compare(rgb,244,59,120,85),face:compare(rgb,100,250,240,180)});
const color=crops(decode(original,10)),graded=crops(final),early=crops(decode(movie,5));
const png=crops(await sharp(file("pair.png")).removeAlpha().raw().toBuffer());
assert.ok(color.still.redMinusBlue>20&&Math.abs(graded.still.redMinusBlue)<2);
assert.ok(color.still.mae>10&&color.face.mae<1&&color.live.mae<1);
assert.ok(early.live.mae>early.still.mae+15&&graded.live.redMinusBlue>20);
assert.ok(Object.values(png).every(c=>c.mae<4));

// Subtract the continuous source from AAC playback before, during and after
// the parent trim. Omit the 2 ms edit ramps. FFmpeg emits text metrics only.
function residual(first:number,end:number){
  const graph="[1:a]volume=-1[ref];[0:a][ref]amix=inputs=2:duration=shortest:normalize=0,"+
    `atrim=start_sample=${first*1600+128}:end_sample=${end*1600-128},astats=measure_perchannel=none:measure_overall=RMS_level`;
  const out=spawnSync("ffmpeg",["-nostdin","-hide_banner","-i",movie,"-i",voice,"-filter_complex",graph,"-vn","-f","null","-"],
    {windowsHide:true,encoding:"utf8"});
  assert.equal(out.status,0,out.stderr);
  const rms=Number(/RMS level dB: (-?[\d.]+)/.exec(out.stderr)?.[1]);
  assert.ok(rms < -45,`Unexpected residual ${rms} dBFS over frames [${first},${end})`);
  return rms;
}
const residualDbfs={lead:residual(0,2),plate:residual(2,19),tail:residual(19,21)};
save("checks.json",{color,graded,early,png,residualDbfs});
console.log({color,graded,early,png,residualDbfs});
