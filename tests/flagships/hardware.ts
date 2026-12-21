import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {chromium} from "playwright";
import {contentHash} from "../../src/media/frames.js";
import {shaderRevision} from "../../src/media/graph.js";
import {Desk,output,reel,roots} from "./session.js";
import {editorial} from "./editorial.js";
import {montage,proveLocalEdit} from "./montage.js";
import {stylized} from "./stylized.js";
import {studio} from "./studio.js";

const command=(name:string,...args:string[])=>execFileSync(name,args,{encoding:"utf8"}).trim();
const clean=()=>{
  assert.equal(command("git","branch","--show-current"),"main");
  assert.equal(command("git","status","--porcelain"),"","record hardware results from a clean tree");
  return command("git","rev-parse","HEAD");
};
const commit=clean();
const inputs=[...Array.from({length:23},(_,i)=>reel(i+1)),"assets/refs/v.0.3_first-test/video (2).mp4",
  "assets/statically editing/slop_edit1.mp4","assets/statically editing/slop_edit2.mp4"];
const hashes=()=>Object.fromEntries(inputs.map(file=>[file,contentHash(file)]));
const executable=process.env.CUE_CHROMIUM_PATH||chromium.executablePath();
const provenance={commit,shaderRevision,windows:os.version()+" "+os.release(),node:process.version,
  gpu:command("nvidia-smi","--query-gpu=name,driver_version","--format=csv,noheader"),
  ffmpeg:command("ffmpeg","-version").split(/\r?\n/)[0],
  chromium:command("powershell.exe","-NoProfile","-Command","(Get-Item -LiteralPath '"+executable.replaceAll("'","''")+"').VersionInfo.ProductVersion"),
  executable,sha256:hashes()};
assert.match(provenance.gpu,/GTX 1050 Ti/);
const stamp=commit.slice(0,8)+"-"+Date.now();
const report=path.join(output,"v0.3-scoreboard-"+stamp+".json");
const runs:unknown[]=[],failures:string[]=[];
let incremental:unknown;
function save(complete=false){
  fs.writeFileSync(report,JSON.stringify({provenance,complete,runs,failures,incremental},null,2));
}
save();
console.log(report);
for(const make of [studio,montage,editorial,stylized]){
  let expected:string|undefined;
  const copies=new Map<string,string>();
  for(let i=1;i<=3;i++){
    // Every pair starts a new MCP process with a brand new project directory.
    // The warm export shares the process but must encode every frame again.
    const desk=new Desk(),film=make(desk);
    film.project=path.join(roots,stamp+"-"+film.name+"-"+i);
    assert.ok(!fs.existsSync(film.project));
    await desk.open();
    try{await film.build();}finally{await desk.close();}
    const project=film.project;
    // indexMedia solves coverage samples during editing. A still image may
    // need just one sample, so even that tiny cache can hide the full solve.
    const cache=path.join(project,".cue","cache");
    if(fs.existsSync(cache))fs.renameSync(cache,path.join(project,".cue","authoring-cache"));
    assert.ok(!fs.existsSync(cache));
    await desk.open();
    try{
      for(const condition of ["cold","warm"]){
        const png=new Set<string>();
        const watcher=fs.watch(project,{recursive:true},(_,name)=>{if(name?.endsWith(".png"))png.add(name);});
        const output_path=path.join(project,condition+".mp4");
        const start=performance.now();
        const result=await film.request("export_video",{output_path,refresh_cache:true}).finally(()=>watcher.close());
        const elapsed_ms=performance.now()-start;
        const fps=result.frames*1000/elapsed_ms;
        const sha256=contentHash(output_path);
        expected??=sha256;
        const label=[film.name,i,condition].join(" ");
        const {verify,chunk_render_cache:c,stage_ms:st}=result;
        const checks={
          performance:fps>=30&&result.gpu_fps>=50,
          device:result.render_devices.length>0&&result.render_devices.every((v:string)=>v.includes("GTX 1050 Ti")),
          full:c.hits===0&&c.rendered_frames===result.frames&&result.frames===Math.round(film.length*.03),
          cold:condition!=="cold"||(!result.graph_cache.hit&&!c.audio_hit&&!result.graph_cache.state_hits),
          telemetry:["compile","decode","matte","gpu","encode","mux","verify"].every(k=>Number.isFinite(st[k])&&st[k]>=0),
          stream:verify.ok&&verify.decoded_frames===result.frames&&verify.integrity?.ok&&verify.integrity.max_drift_ticks===0,
          sound:Math.abs(verify.loudness?.lufs+14)<=1&&verify.loudness?.true_peak_db<=-1,
          deterministic:sha256===expected,no_png:png.size===0,
        };
        for(const [key,ok] of Object.entries(checks))if(!ok)failures.push(label+" "+key);
        // Measure and hash the independent export before sharing storage.
        // Keep every distinct bitstream, including non-reproducible runs.
        const identical=copies.get(sha256);
        runs.push({label,elapsed_ms,fps,sha256,checks,png:[...png],result,identical});
        save();
        console.log(label,fps.toFixed(2),result.gpu_fps,st,checks);
        if(identical){
          const link=output_path+".link";
          fs.linkSync(identical,link);
          fs.renameSync(link,output_path);
        }else copies.set(sha256,output_path);
        if(condition==="warm"&&make===montage&&i===3){
          const edit=await proveLocalEdit(film,result);
          incremental={...edit,speedup:elapsed_ms/edit.elapsed_ms};
          save();
        }
        if(condition==="warm")for(const {key} of c.segments){
          assert.match(key,/^[a-f0-9]{64}$/);
          const chunk=path.join(cache,"chunks",key+".h264");
          fs.unlinkSync(chunk);
          fs.unlinkSync(chunk+".sha256");
        }
      }
    }finally{await desk.close();}
  }
}
assert.equal(clean(),commit);
assert.deepEqual(hashes(),provenance.sha256);
save(true);
assert.deepEqual(failures,[]);
