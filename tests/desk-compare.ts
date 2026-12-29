/** Decode the files independently of delivery. No model, project cache or private rendering imports. */
import {execFileSync,spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs";
import assert from "node:assert/strict";
import path from "node:path";
import sharp from "sharp";
import {playback} from "./playback.js";

const run=process.argv[2]??"desk";
assert.match(run,/^[\w-]+$/);
const dir=path.resolve("_test/runs",run),file=(name:string)=>path.join(dir,name);
const result=(name:string)=>JSON.parse(fs.readFileSync(file("requests/"+name+".reply.json"),"utf8"));
function ff(...args:string[]){
  return execFileSync("ffmpeg",["-hide_banner","-nostdin","-v","error",...args],{encoding:"utf8",windowsHide:true,maxBuffer:16e6}).trim();
}
function decoded(name:string){
  const data=ff("-i",file(name+".mp4"),"-map","0:v","-an","-fps_mode","passthrough","-f","framehash","-hash","SHA256","-");
  fs.writeFileSync(file(name+".framehash"),data+"\n");
  const frames=data.split(/\r?\n/).filter(line=>!line.startsWith("#")).map(line=>line.split(",").map(x=>x.trim()));
  assert.equal(frames.length,317);
  frames.forEach((line,i)=>{assert.equal(+line[2],i);assert.equal(+line[3],1)});
  return frames.map(f=>f[5]);
}
function audioHash(name:string) {
  return ff("-i",file(name),"-vn","-map","0:a:0","-c:a","pcm_f32le","-f","hash","-hash","SHA256","-");
}
function fingerprint(name:string) {
  return createHash("sha256").update(fs.readFileSync(file(name))).digest("hex");
}
const original=result("20-original"),revised=result("29-revision");
const mix=result("21-wav"),revMix=result("31-wav");
for(const response of [original,revised,mix,revMix]){
  const info=response.result;
  assert.equal(fingerprint(path.basename(info.path)),info.digest);
  if(info.audit){
    assert.equal(info.audit.video.maxDriftTicks,0);
    assert.equal(info.audit.video.decoded,317);assert.equal(info.audit.audio.decoded,507200);
    assert.ok(info.audit.audio.correlation20ms.every((x:number)=>x>0.98));
    assert.ok(info.audit.audio.truePeakDbfs<0);
  }else{
    assert.equal(info.verification.firstPTS,0);
    assert.equal(info.verification.decoded,507200);assert.equal(info.verification.clipped,0);
  }
}
const a=decoded("original"),b=decoded("revised");
const same=a.map((x,i)=>x===b[i]);
const unchanged=same.filter(Boolean).length;
const windows:number[][]=[];
for(const [i,v] of same.entries())if(!v) {
  if(windows.at(-1)?.[1]===i)windows.at(-1)![1]++;else windows.push([i,i+1]);
}
const before=result("14-original").result.nodes.title,after=result("27-reopened").result.nodes.title;
assert.equal(before.text,"THE BEST");assert.equal(after.text,"WORLD’S BEST");
assert.deepEqual(windows,[[54,92]],"Only frames with active headline ink may change");
assert.equal(unchanged,279);
const audio={original:audioHash("original.mp4"),revision:audioHash("revised.mp4"),mix:audioHash("mix.wav"),revisedMix:audioHash("revised.wav")};
assert.equal(audio.original,audio.revision);assert.equal(audio.mix,audio.revisedMix);assert.equal(mix.result.digest,revMix.result.digest);
const matches=original.result.chunks.map((c:any,i:number)=>c.key===revised.result.chunks[i].key);
assert.equal(matches.length,317);
assert.equal(matches.filter(Boolean).length,279);
assert.ok(matches.every((match:boolean,i:number)=>!match||revised.result.chunks[i].cached));
assert.equal(revised.result.chunks.filter((c:any)=>c.cached).length,revised.result.reused);
assert.deepEqual(matches,same,"The set of changed evaluated pixels and decoded frames must agree");
const still=async(name:string)=>sharp(file(name+".png")).removeAlpha().raw().toBuffer();
// Compare independent stills with their exact decoded movie presentations.
const lookup=Array.from({length:256},(_,i)=>{
  const l=i<=10?i/3294.6:((i/255+.055)/1.055)**2.4;
  return 255*(l<.018?4.5*l:1.099*l**.45-.099);
});
async function parity(movie:string,name:string,index:number,request:string){
  const png=await still(name),response=result(request).result;
  const rgb=execFileSync("ffmpeg",["-nostdin","-v","error","-i",file(movie+".mp4"),"-an",
    "-vf","select=eq(n\\,"+index+"),scale=in_color_matrix=bt709","-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"],
    {maxBuffer:8*1024*1024,windowsHide:true});
  assert.equal(png.length,rgb.length);
  assert.equal(response.frame,index);
  assert.ok(response.shutter.length===(index===122?8:1));
  let total=0,large=0;
  for(let k=0;k<rgb.length;k++){
    const err=Math.abs(lookup[png[k]]-rgb[k]);
    total+=err;
    if(err>20)large++;
  }
  const mae=total/rgb.length,highErrorFraction=large/rgb.length;
  assert.ok(mae<4&&highErrorFraction<.01,JSON.stringify({name,mae,highErrorFraction}));
  return {movie,index,exposures:response.shutter.length,mae,highErrorFraction};
}
const frameChecks=[await parity("original","behind",42,"22-edge"),await parity("original","original",65,"23-title"),
  await parity("revised","revised",65,"30-revised"),await parity("original","shutter",122,"24-shutter")];
const old=await still("original"),newer=await still("revised");
let changed=0,minX=1080,minY=1920,maxX=0,maxY=0;
for(let k=0;k<old.length;k+=3) {
  if(old[k]===newer[k]&&old[k+1]===newer[k+1]&&old[k+2]===newer[k+2])continue;
  const x=k/3%1080,y=Math.floor(k/3240);
  minX=Math.min(minX,x);minY=Math.min(minY,y);maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);changed++;
}
assert.ok(changed>20000&&maxY<500);
// Compare the decoded edit with the actual take, independent of Cue's reference
// mix. Exclude the authored head/tail fades and test both adjacent sample offsets.
const desk=JSON.parse(fs.readFileSync(file("requests/01-create.json"),"utf8")).assets.desk.path;
function residual(name:string,offset:number){
  const graph="[0:a]atrim=start_sample="+(139200+offset)+",asetpts=PTS-STARTPTS,volume=-0.7943282347242815[ref];"+
    "[1:a][ref]amix=inputs=2:duration=shortest:normalize=0,atrim=start_sample=1200:end_sample=505200,"+
    "astats=measure_perchannel=none:measure_overall=RMS_level";
  const m=spawnSync("ffmpeg",["-hide_banner","-nostdin","-nostats","-i",desk,"-i",file(name),"-vn",
    "-filter_complex",graph,"-f","null","-"],{encoding:"utf8",windowsHide:true});
  assert.equal(m.status,0,m.stderr);
  const db=Number(/RMS level dB: (-?[\d.]+|-inf)/.exec(m.stderr)?.[1]?.replace("-inf","-Infinity"));
  assert.ok(db<0);
  return db;
}
const sync=Object.fromEntries(["mix.wav","revised.wav","original.mp4","revised.mp4"].map(name=>{
  const [early,aligned,late]=[-1,0,1].map(n=>residual(name,n));
  assert.ok(aligned<(name.endsWith("wav")?-100:-50)&&aligned+20<Math.min(early,late));
  return [name,{referenceStart:139200,early,aligned,late,unit:"dBFS"}];
}));
// Decode the two delivered films, including the YUV conversion, for review.
ff("-y","-i",file("original.mp4"),"-i",file("revised.mp4"),"-filter_complex",
  "[0:v]select=eq(n\\,65),crop=1080:840:0:0,scale=648:504[a];[1:v]select=eq(n\\,65),crop=1080:840:0:0,scale=648:504[b];[a][b]hstack",
  "-frames:v","1",file("change.png"));
ff("-y","-i",file("original.mp4"),"-vf","select=eq(n\\,42),crop=1080:680:0:100","-frames:v","1",file("edge-detail.png"));
const stamps=Object.fromEntries(["25-change","29-revision","20-original"].map(x=>[x,result(x).ms]));
const report={decoded:317,unchanged,changedWindows:windows,sync,frameChecks,changedPixelsAt65:changed,box:[minX,minY,maxX+1,maxY+1],audio,
  truePeakDbfs:mix.result.verification.truePeakDbfs,integratedLufs:mix.result.verification.integratedLufs,
  correlation20ms:original.result.audit.audio.correlation20ms,stamps,reused:revised.result.reused};
fs.writeFileSync(file("comparison.json"),JSON.stringify(report,null,2)+"\n");
console.log(report);
for(const name of ["original.mp4","revised.mp4"])await playback(file(name));
