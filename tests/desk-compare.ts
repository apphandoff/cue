/** Decode the files independently of delivery. No model, project cache or private rendering imports. */
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs";
import assert from "node:assert/strict";
import path from "node:path";
import sharp from "sharp";
import {playback} from "./playback.js";

const run=process.argv[2]??"first-version";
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
assert.equal(matches.filter(Boolean).length,revised.result.reused);
assert.deepEqual(matches,same,"The set of changed evaluated pixels and decoded frames must agree");
const still=async(name:string)=>sharp(file(name+".png")).removeAlpha().raw().toBuffer();
const old=await still("original"),newer=await still("revised");
let changed=0,minX=1080,minY=1920,maxX=0,maxY=0;
for(let k=0;k<old.length;k+=3) {
  if(old[k]===newer[k]&&old[k+1]===newer[k+1]&&old[k+2]===newer[k+2])continue;
  const x=k/3%1080,y=Math.floor(k/3240);
  minX=Math.min(minX,x);minY=Math.min(minY,y);maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);changed++;
}
assert.ok(changed>20000&&maxY<500);
const stamps=Object.fromEntries(["25-change","29-revision","20-original"].map(x=>[x,result(x).ms]));
const report={decoded:317,unchanged,changedWindows:windows,changedPixelsAt65:changed,box:[minX,minY,maxX+1,maxY+1],audio,
  truePeakDbfs:mix.result.verification.truePeakDbfs,integratedLufs:mix.result.verification.integratedLufs,
  correlation20ms:original.result.audit.audio.correlation20ms,stamps,reused:revised.result.reused};
fs.writeFileSync(file("comparison.json"),JSON.stringify(report,null,2)+"\n");
console.log(report);
for(const name of ["original.mp4","revised.mp4"])await playback(file(name));
