import assert from "node:assert/strict";
import {cpSync,mkdtempSync,rmSync} from "node:fs";
import {join,dirname} from "node:path";
import {execFileSync} from "node:child_process";
import {readProject} from "../src/project.js";
import {auditMovie} from "../src/delivery/index.js";
import {Gpu} from "../src/renderer/browser.js";

// Milliseconds on 87062d6, same 300-frame project and revision. Worker
// durations overlap. "stage" includes decode through RGBA -> YUV conversion.
export const beforeRender=[
  {kind:"full",wall:49905.85,open:4588.65,decode:11446.15,planeIO:2337.49,unpack:558.7,upload:249.5,yuv:1738.9,
    draw:298,read:5600.6,send:1322.4,stage:34758.84,close:336.79,encode:5768.1,audit:2061.99,reused:0},
  {kind:"revision",wall:21261.54,open:1425.48,decode:1418.99,planeIO:213.43,unpack:73.6,upload:27.8,yuv:192.4,
    draw:374.7,read:458.3,send:128.1,stage:4264.45,close:258.64,encode:5911.36,audit:2318.15,reused:270},
];

export async function profileRender(project:string){
  const dir=mkdtempSync(join(dirname(project),"render-"));
  const rows=[];
  try{
    for(const name of ["blobs","vision","revisions","HEAD"])cpSync(join(project,name),join(dir,name),{recursive:true});
    await Gpu.shutdown();
    let base=readProject(dir).rev;
    let previous:{digest:string}[]|undefined;
    const movies=[];
    const cli=(args:string[],input="")=>{
      const text=execFileSync(process.execPath,["--import","tsx","src/cli.ts",...args,"--quiet"],{input,encoding:"utf8",windowsHide:true});
      return JSON.parse(text);
    };
    for(const [kind,source] of [
      ["full",`label = compose.text("A",pos=[540px,780px],size=540px,until=1s)
hide = behind(label,person)
bar = compose.shape("rect",pos=[540px,650px],size=[1080px,160px],fill=#EFEFEF)
tuck = behind(bar,person)`],
      ["revision","change: label.fill = #FF0000"],
    ]){
      const start=performance.now();
      const edit=cli(["apply",dir,"--base",String(base)],source);
      assert(edit.ok,JSON.stringify(edit.diagnostics));
      base=edit.rev;
      const t=performance.now();
      const {result}=cli(["render",dir,join(dir,kind+".mp4"),"--rev",String(base)]);
      const wall=performance.now()-t;
      assert.equal(result.frames,300);
      assert.equal(result.audit,undefined);
      assert(result.encoder.includes("-crf")&&!result.encoder.includes("-qp"));
      assert.equal(result.reused,previous?270:0);
      if(previous){
        assert.equal(result.rendererWarm,true);
        assert(result.audio.cached&&result.audio.encodedCached);
        assert.notEqual(result.chunks[0].digest,previous[0].digest);
        const unchanged=result.chunks.findIndex((c:{start:number})=>c.start===30);
        assert(unchanged>0);
        assert.deepEqual(result.chunks.slice(unchanged).map((x:{digest:string})=>x.digest),previous.slice(unchanged).map(x=>x.digest));
      }
      movies.push(result);
      previous=result.chunks;
      const row={kind,wall,apply:t-start,total:t-start+wall,warm:result.rendererWarm,reused:result.reused,digest:result.digest};
      console.log(row);
      rows.push(row);
    }
    // Independently inspect the already-published movies outside both timings.
    const packets=await Promise.all(movies.map(async m=>{
      const audit=await auditMovie(m.path,{...m,audio:m.audio.path});
      assert.equal(audit.video.maxDriftTicks,0);
      assert.equal(audit.audio?.decoded,480000);
      const text=execFileSync("ffprobe",["-v","error","-show_packets","-show_data_hash","sha256","-show_entries","packet=stream_index,pts,duration,data_hash","-of","json",m.path],{encoding:"utf8",windowsHide:true});
      return JSON.parse(text).packets as {stream_index:number;pts:number;data_hash:string}[];
    }));
    for(const stream of packets)assert(stream.every(p=>/^SHA256:[a-f0-9]{64}$/i.test(p.data_hash)));
    const timing=(stream:typeof packets[number])=>stream.map(({data_hash,...time})=>time);
    assert.deepEqual(timing(packets[0]),timing(packets[1]));
    const retained=(p:typeof packets[number])=>p.filter(x=>x.stream_index===1||x.pts>=30);
    assert.deepEqual(retained(packets[0]),retained(packets[1]));
    return rows;
  }finally{
    await Gpu.shutdown();
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}
