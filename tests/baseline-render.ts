import assert from "node:assert/strict";
import {cpSync,mkdtempSync,rmSync} from "node:fs";
import {join,dirname} from "node:path";
import {execute} from "../src/backend.js";
import {readProject} from "../src/project.js";
import {render} from "../src/render.js";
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
    for(const [kind,source] of [
      ["full",`label = compose.text("A",pos=[540px,780px],size=540px,until=1s)
hide = behind(label,person)
bar = compose.shape("rect",pos=[540px,650px],size=[1080px,160px],fill=#EFEFEF)
tuck = behind(bar,person)`],
      ["revision","change: label.fill = #FF0000"],
    ]){
      const edit=await execute(dir,{op:"apply",base,source});
      assert(edit.ok,JSON.stringify(edit.diagnostics));
      base=edit.rev!;
      const profile:Record<string,number>={},start=performance.now();
      const {result}=await render(dir,readProject(dir,base),{kind:"mp4",out:join(dir,kind+".mp4")},{profile});
      const wall=performance.now()-start;
      assert("chunks" in result);
      assert.equal(result.frames,300);
      assert.equal(result.audit.video.maxDriftTicks,0);
      assert.equal(result.audit.audio?.decoded,480000);
      assert.equal(result.reused,previous?270:0);
      assert.equal(profile.warm,previous?1:0);
      if(previous){
        assert(result.audio?.cached);
        assert.notEqual(result.chunks[0].digest,previous[0].digest);
        assert.deepEqual(result.chunks.slice(30).map(x=>x.digest),previous.slice(30).map(x=>x.digest));
      }
      previous=result.chunks;
      rows.push({kind,wall,...profile,reused:result.reused,digest:result.digest});
    }
    return rows;
  }finally{
    await Gpu.shutdown();
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}
