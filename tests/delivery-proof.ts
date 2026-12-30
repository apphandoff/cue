/** Reproduce the measured native revision from the pre-direction project.
 * Run from the checkout root. Each request starts an independent CLI process. */
import assert from "node:assert/strict";
import fs from "node:fs";
import {join} from "node:path";
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import {createInterface} from "node:readline";
import {createHash} from "node:crypto";
import {auditSound} from "./gate-audio.js";

const name=process.argv[2];
assert.match(name,/^[\w-]+$/);
const control="_test/runs/core-51cce30/pair1",dir=join("_test/runs",name);
const file=(name:string)=>join(dir,name),base=(name:string)=>join(control,name);
const json=(path:string)=>JSON.parse(fs.readFileSync(path,"utf8"));
const save=(name:string,value:unknown)=>fs.writeFileSync(file(name),JSON.stringify(value,null,2)+"\n");
const root=file("edit");
const digest=(path:string)=>createHash("sha256").update(fs.readFileSync(path)).digest("hex");
const stamp=()=>Math.round(performance.now());
async function send(id:string,request:Record<string,unknown>){
  save(id+".json",request);
  const start=stamp();
  const child=spawn(process.execPath,["--import","tsx","src/cli.ts","--project",root,"--request",file(id+".json")],
    {windowsHide:true,stdio:["ignore","pipe","pipe"]});
  const events:{ms:number;event:string}[]=[];
  const lines=createInterface({input:child.stderr,crlfDelay:Infinity});
  lines.on("line",event=>events.push({ms:stamp()-start,event}));
  let stdout="";
  child.stdout.setEncoding("utf8").on("data",chunk=>stdout+=chunk);
  const [status]=await once(child,"close");
  const wallMs=stamp()-start;
  save(id+".progress.json",events);
  fs.writeFileSync(file(id+".reply.json"),stdout);
  const reply=JSON.parse(stdout),r=reply.result;
  const summary={id,wallMs,state:reply.state,rev:reply.rev,exit:status,frames:r?.frames??null,
    reused:r?.reused??null,audioCached:r?.audio?.cached??null,diagnostic:reply.diagnostics[0]?.code};
  fs.appendFileSync(file("wall.ndjson"),JSON.stringify(summary)+"\n");
  console.log(id,reply.state,wallMs,summary.reused);
  assert.equal(status,0,stdout.slice(0,1200));
  assert.equal(reply.state,"ready");
  return r;
}
const movie=(id:string,rev:number,cache?:"off")=>send(id,{op:"render",rev,kind:"mp4",range:["87f","257f"],out:file(id+".mp4"),cache});
const mode=process.argv[3]??"all";
if(mode!=="verify"){
  fs.mkdirSync(dir);
  // Fixture only. Restore an exact historical pointer with no audio or video
  // cache. No writes to the comparison project, including its old receipts.
  for(const path of ["blobs","vision"])fs.cpSync(base("edit/"+path),join(root,path),{recursive:true});
  fs.mkdirSync(join(root,"revisions"));
  for(let i=0;i<=16;i++)fs.copyFileSync(base("edit/revisions/"+i+".json"),join(root,"revisions",i+".json"));
  fs.copyFileSync(base("edit/revisions/16.json"),join(root,"HEAD"));
  await send("direction",json(base("direction.json")));
  const first=await movie("original",17);
  const patch=await send("patch",json(base("patch.json")));
  const second=await movie("revised",18);
  const hit=await movie("warm",18);
  assert.deepEqual(patch.changed,["tag.at","tag.follow.offset"]);
  assert.deepEqual([first.reused,second.reused,hit.reused],[0,126,170]);
  assert.deepEqual([first.audio.cached,second.audio.cached,hit.audio.cached],[false,true,true]);
  assert.equal(first.digest,json(base("original.reply.json")).result.digest);
  assert.equal(second.digest,json(base("revised.reply.json")).result.digest);
  assert.equal(hit.digest,second.digest);
  if(mode==="time")process.exit(0);
  for(const [id,rev] of [["original",17],["revised",18]] as const){
    const cold=await movie(id+"-reopened",rev,"off");
    assert.equal(cold.reused,0);
    assert.equal(cold.audio.cached,false);
    const wav=await send(id+"-wav",{op:"render",rev,kind:"wav",range:["87f","257f"],cache:"off",out:file(rev===17?"mix.wav":"revised.wav")});
    assert.equal(cold.audio.digest,wav.digest);
    await send(id+"-seek",{op:"render",rev,kind:"png",at:"156f",out:file(id+"-seek.png")});
  }
}

function frames(path:string,label:string){
  const data=execFileSync("ffmpeg",["-nostdin","-v","error","-xerror","-i",path,"-map","0:v:0","-an",
    "-fps_mode","passthrough","-enc_time_base:v","demux","-f","framehash","-hash","SHA256","-"],{encoding:"utf8",windowsHide:true});
  fs.writeFileSync(file(label+".framehash"),data);
  const probe=JSON.parse(execFileSync("ffprobe",["-v","error","-select_streams","v:0","-show_entries",
    "stream=time_base,duration_ts:frame=pts,duration","-of","json",path],{encoding:"utf8",windowsHide:true}));
  save(label+".pts.json",probe);
  assert.equal(probe.streams[0].time_base,"1/30");
  assert.equal(probe.streams[0].duration_ts,170);
  assert.equal(probe.frames.length,170);
  const rows=data.trim().split(/\r?\n/).filter(x=>!x.startsWith("#"));
  assert.equal(rows.length,170);
  return rows.map((row,i)=>{
    const parts=row.split(",").map(x=>x.trim());
    assert.equal(probe.frames[i].pts,i);
    assert.equal(probe.frames[i].duration,1);
    assert.equal(+parts[2],i);
    assert.equal(+parts[3],1);
    assert.match(parts[5],/^[0-9a-f]{64}$/);
    return parts[5];
  });
}
function compare(id:string){
  const old=json(base(id+".reply.json")).result;
  const current=json(file(id+".reply.json")).result;
  const decoded=frames(base(id+".mp4"),"baseline-"+id);
  const cold=id==="revised"?"revised-cold":id;
  if(cold!==id)assert.deepEqual(frames(base(cold+".mp4"),"baseline-"+cold),decoded);
  for(const label of [id,id+"-reopened",...(id==="revised"?["warm"]:[])]){
    const result=json(file(label+".reply.json")).result;
    const path=file(label+".mp4");
    // A partial x264 job starts its own stream at the first cache miss.
    // Compare packet and file bytes to the matching encoder invocation,
    // while every cache state must decode to the exact same pixels and PTS.
    const baseline=label.endsWith("-reopened")?cold:id;
    const packets=json(base(baseline+".reply.json")).result.chunks;
    assert.deepEqual(frames(path,label),decoded);
    assert.equal(digest(path),digest(base(baseline+".mp4")));
    assert.equal(result.audio.digest,old.audio.digest);
    for(const key of ["size","fps","indices","range","sources","subjectArtifacts","shutter","audit"])
      assert.deepEqual(result[key],old[key],key);
    assert.deepEqual(result.chunks.map((c:any)=>c.digest),packets.map((c:any)=>c.digest));
  }
  return {decoded,digest:current.digest,reopened:digest(file(id+"-reopened.mp4")),seek:digest(file(id+"-seek.png")),samples:current.samples,
    maxDriftTicks:current.audit.video.maxDriftTicks};
}
const {decoded:a,...original}=compare("original"),{decoded:b,...revised}=compare("revised");
const changed=a.flatMap((value,i)=>b[i]===value?[]:[87+i]);
const chunks=json(file("revised.reply.json")).result.chunks;
const misses=chunks.filter((c:any)=>!c.cached).map((c:any)=>c.start);
// The stored revised reply was subsequently reopened warm. Compare the two
// original plan keys and the timed receipt, not that later all-hit flag.
const old=json(base("revised.reply.json")).result.chunks;
const prior=json(base("original.reply.json")).result.chunks;
const timed=fs.readFileSync(base("wall.ndjson"),"utf8").trim().split(/\r?\n/).map(line=>JSON.parse(line));
assert.equal(timed.find(line=>line.id==="revised").reused,170-misses.length);
assert.deepEqual(misses,old.filter((c:any,i:number)=>c.key!==prior[i].key).map((c:any)=>c.start));
assert.deepEqual(misses,Array.from({length:44},(_,i)=>134+i));
assert.deepEqual(changed,misses);
assert.notEqual(original.seek,revised.seek);
const audio=auditSound(dir,"_test/sample video to edit (3).mp4",15*48000+87*1600,-2,272000,
  ["original-reopened.mp4","revised-reopened.mp4","warm.mp4",
    ...["original","revised","revised-cold"].map(id=>join("..","core-51cce30","pair1",id+".mp4"))]);
save("comparison.json",{control,original,revised,changed,misses,unchanged:170-changed.length,audio});
console.log({original,revised,changed});
