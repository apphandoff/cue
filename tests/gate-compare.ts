/** Decode both pins and their cache-off replays independently of Cue. */
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {auditSound} from "./gate-audio.js";

const run=process.argv[2];
assert.match(run,/^[\w-]+$/);
const dir=path.join("_test","runs",run);
const file=(name:string)=>path.join(dir,name);
const json=(name:string)=>JSON.parse(fs.readFileSync(file(name+".json"),"utf8"));
const reply=(label:string)=>json("requests/"+label+".reply");
const pins=json("pins");
assert.ok(["desk","kitchen","park"].includes(pins.shot));
const check=JSON.parse(fs.readFileSync(new URL("./"+pins.shot+"/checks.json",import.meta.url),"utf8"));
const {frames,startSample,samples,headline}=check;
const fps=reply("01-create").result.format.fps;
const [rate,period]=fps;
const toFrame=([n,d]:number[])=>rate*n/(period*d);
function decode(label:string){
  const probe=JSON.parse(execFileSync("ffprobe",["-v","error","-select_streams","v:0","-show_entries",
    "stream=time_base,duration_ts:frame=pts,duration","-of","json",file(label+".mp4")],{encoding:"utf8",windowsHide:true}));
  const [num,den]=probe.streams[0].time_base.split("/").map(Number);
  const stride=period*den/(rate*num),end=probe.streams[0].duration_ts;
  assert.ok(Number.isSafeInteger(stride)&&stride>0);
  assert.equal(end*num*48000,samples*den);
  assert.equal(probe.frames.length,frames);
  for(const [i,frame] of probe.frames.entries()){
    assert.equal(frame.pts,i*stride,label+" presentation "+i);
    assert.equal(frame.duration,Math.min(stride,end-frame.pts),label+" frame duration "+i);
  }
  const data=execFileSync("ffmpeg",["-nostdin","-v","error","-xerror","-i",file(label+".mp4"),"-map","0:v:0","-an",
    "-fps_mode","passthrough","-enc_time_base:v","demux","-f","framehash","-hash","SHA256","-"],{encoding:"utf8",windowsHide:true});
  fs.writeFileSync(file(label+".framehash"),data);
  assert.ok(data.includes("#tb 0: "+probe.streams[0].time_base+"\n")||data.includes("#tb 0: "+probe.streams[0].time_base+"\r\n"));
  const records=data.trim().split(/\r?\n/).filter(s=>!s.startsWith("#")).map(s=>s.split(",").map(item=>item.trim()));
  assert.equal(records.length,frames);
  return records.map((fields,i)=>{
    assert.equal(+fields[2],probe.frames[i].pts,"unexpected picture PTS");
    assert.match(fields[5],/^[a-f0-9]{64}$/);
    return fields[5];
  });
}
const words=reply("words").result.words;
function audit(label:string,word:string){
  const graph=reply(label+"-graph"),ink=reply(label+"-ink"),movie=reply(label),warm=reply(label+"-warm"),fresh=reply(label+"-reopen");
  const wav=reply(label+"-wav");
  for(const r of [graph,ink,movie,wav,warm,fresh])assert.equal(r.rev,pins[label]);
  for(const r of [movie,warm,fresh]){
    assert.equal(createHash("sha256").update(fs.readFileSync(r.result.path)).digest("hex"),r.result.digest);
    assert.equal(r.result.audit.video.maxDriftTicks,0);
    assert.equal(r.result.audio.digest,wav.result.digest,"movie did not use the verified WAV mix");
    assert.equal(r.result.audio.samples,samples);
  }
  assert.equal(warm.result.audio.cached,true);
  assert.equal(fresh.result.audio.cached,false);
  const {node,part,range}=ink.result;
  const tokens=words.filter((w:any)=>w.normalized===word);
  assert.equal(tokens.length,1);
  assert.equal(part.id,pins.part);
  assert.equal(part.style.fill,ink.result.effective.fill);
  const start=toFrame(tokens[0].start),offset=toFrame(range[0])-start;
  assert.ok(node.at.startsWith("word:"+word+".start")&&Math.abs(offset)<=1.00001);
  const window=range.map((time:number[])=>Math.ceil(toFrame(time)));
  const hashes=decode(label);
  assert.deepEqual(decode(label+"-reopened"),hashes);
  assert.equal(warm.result.digest,movie.result.digest);
  assert.ok(warm.result.reused===frames&&warm.result.chunks.every((x:any)=>x.cached));
  assert.ok(fresh.result.reused===0&&fresh.result.chunks.every((x:any)=>!x.cached));
  const title={copy:node.text,position:node.position,color:node.fill,anchor:node.at,wordStartFrame:start,offsetFrames:offset,
    wordSourceSamples:tokens[0].source,window,glyph:{id:part.id,text:ink.result.text.text,index:part.index,fill:part.style.fill}};
  return {hashes,title,chunks:movie.result.chunks,delivery:{pin:movie.rev,digest:movie.result.digest,reopenedDigest:fresh.result.digest,
    reused:movie.result.reused,warmIdenticalBytes:true,warmReused:warm.result.reused,coldIdenticalBytes:fresh.result.digest===movie.result.digest,
    uncachedMatchingFrames:hashes.length,driftTicks:movie.result.audit.video.maxDriftTicks,
    mixDigest:wav.result.digest,coldMixCached:fresh.result.audio.cached}};
}
const a=audit("original",headline.word),b=audit("revised",headline.newWord);
for(const key of ["copy","position","color","anchor"] as const)assert.notDeepEqual(a.title[key],b.title[key]);
assert.equal(a.title.glyph.text,b.title.glyph.text);
assert.notEqual(a.title.glyph.index,b.title.glyph.index);
assert.equal(a.delivery.mixDigest,b.delivery.mixDigest);

const windows:number[][]=[];
let changed=0;
for(const [i,hash] of a.hashes.entries()){
  const different=hash!==b.hashes[i];
  const expected=[a,b].some(p=>i>=p.title.window[0]&&i<p.title.window[1]);
  assert.equal(different,expected,"decoded picture outside intent at "+i+"f");
  assert.equal(different,a.chunks[i].key!==b.chunks[i].key,"plan/decoded mismatch at "+i+"f");
  if(!different){assert.ok(b.chunks[i].cached);continue}
  changed++;
  if(windows.at(-1)?.[1]===i)windows.at(-1)![1]++;else windows.push([i,i+1]);
}
assert.ok(changed>0&&changed<frames);
const graph=reply("original-graph").result;
const expected=structuredClone(graph);
for(const edit of json("requests/change").set){
  const [id,property]=edit.path.split(".");
  assert.equal(id,"title");
  expected.nodes[id][property]=edit.value;
}
expected.parts[pins.part].index=b.title.glyph.index;
assert.deepEqual(reply("revised-graph").result,expected,"unexpected graph or evidence change");
assert.equal(a.delivery.reused,0);
assert.equal(b.delivery.reused,frames-changed);
const {gain,asset}=graph.nodes.talk;
const sound=auditSound(dir,graph.assets[asset].path,startSample,gain,samples,["original-reopened.mp4","revised-reopened.mp4"]);
const timings:Record<string,number>={},evidence=[];
for(const name of fs.readdirSync(file("requests")).filter(n=>n.endsWith(".reply.json"))){
  const r=json("requests/"+name.slice(0,-5));
  if(r.op==="prepare")evidence.push(...r.result.tasks);
  if(["prepare","render","apply"].includes(r.op))timings[name.split(".")[0]]=r.ms;
}
const report={pins,fps,frames,changed,changedWindows:windows,preserved:frames-changed,changedPaths:reply("change").result.changed,
  original:{...a.delivery,title:a.title},revised:{...b.delivery,title:b.title},sound,evidence,wallMs:timings,
  invalidInsert:reply("unsupported").diagnostics[0],staleBase:reply("stale").diagnostics[0]};
fs.writeFileSync(file("comparison.json"),JSON.stringify(report,null,2)+"\n");
console.log({dir,frames,changed,windows,preserved:frames-changed,aligned:sound.mp4.residualDbfs.aligned});
