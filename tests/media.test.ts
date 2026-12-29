import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {execute,type Request} from "../src/backend.js";
import {sha} from "../src/io.js";
import {readProject} from "../src/project.js";
import {sampleAt,type SampleRef} from "../src/media/index.js";
import {Decoder} from "../src/media/decode.js";
import {run} from "../src/media/ffprobe.js";

const root=path.resolve("_test");
const kitchen=path.join(root,"sample video to edit (2).MOV");
const camera=path.join(root,"sample video to edit (1).mov");
const desk=path.join(root,"sample video to edit (1).mp4");
const ffmpeg=(...args:string[])=>run("ffmpeg",["-nostdin","-v","error",...args]);

test("source presentation on the camera originals",{
  skip:[kitchen,camera,desk].every(f=>fs.existsSync(f))?false:"Requires the three local _test camera originals"
},async t=>{
  const base=path.join(root,"runs","first-presentation");
  fs.mkdirSync(base,{recursive:true});
  const dir=fs.mkdtempSync(path.join(base,"test-"));
  t.after(()=>{if(path.dirname(dir)===base)fs.rmSync(dir,{recursive:true,force:true})});
  const send=async (request:Request)=>{
    const r=await execute(dir,request);
    assert.ok(r.ok,JSON.stringify(r.diagnostics));
    return r.result!;
  };
  const hlg=path.join(dir,"hlg.mp4"),audio=path.join(dir,"trim.m4a");
  // Remux a real GOP with an explicit HLG tag to exercise the metadata guard.
  await ffmpeg("-i",kitchen,"-map","0:v:0","-t","0.3","-c:v","copy","-bsf:v",
    "h264_metadata=transfer_characteristics=18","-color_trc","arib-std-b67",hlg);
  await ffmpeg("-i",kitchen,"-map","0:a:0","-t","0.371","-c:a","aac",audio);
  const png=(depth:number)=>path.join(dir,"plate-"+depth+".png");
  for(const depth of [8,16]){
    const format=depth===8?"rgba":"rgba64be";
    await ffmpeg("-i",kitchen,"-filter_complex","[0:v]scale=144:256,split[plate][lum];"+
      "[lum]format=gray[alpha];[plate][alpha]alphamerge,format="+format,"-frames:v","1",png(depth));
  }
  await send({op:"create",format:{size:[432,768],range:["0s","7s"]},assets:{
    kitchen:{path:kitchen},camera:{path:camera},desk:{path:desk},audio:{path:audio,kind:"audio"},
    hlg:{path:hlg},override:{path:hlg,color:{transfer:"bt709",provenance:"Contradictory SDR annotation"}},
    plate8:{path:png(8)},plate16:{path:png(16)}
  }});
  const {assets}=readProject(dir,0);

  await t.test("audio-only trims respect empty edits, priming and already-clipped final packets",async ()=>{
    const {camera,desk,kitchen,audio}=assets;
    assert.equal(camera.audio!.origin,500);
    assert.equal(camera.audio!.skip,960);
    assert.equal(camera.audio!.endPTS,662400);
    assert.equal(desk.audio!.endPTS,1090560);
    assert.equal(kitchen.audio!.endPTS,317280);
    assert.equal(audio.audio!.endPTS,17808);
    const r=await execute(dir,{op:"apply",base:0,add:[
      {id:"outside",type:"audio",asset:"camera",src:["662400samples","662401samples"]}
    ]});
    assert.equal(r.diagnostics[0]?.code,"source_range");
  });

  await t.test("unknown transfer and HLG remain unusable as picture, including an SDR alias",async ()=>{
    assert.equal(assets.override.video!.color.assumption!.recorded!.transfer,"arib-std-b67");
    for(const asset of ["camera","hlg","override"]){
      const r=await execute(dir,{op:"apply",base:0,add:[{id:"clip",type:"video",asset,audio:false}]});
      assert.equal(r.state,"rejected");
      assert.equal(r.diagnostics[0]?.code,asset==="camera"?"transfer_unknown":"color_unsupported");
    }
  });

  const decoder=new Decoder(dir,assets);
  t.after(()=>decoder.close());
  await t.test("straight RGBA survives both PNG depths",async ()=>{
    for(const depth of [8,16]){
      const asset=assets["plate"+depth];
      const {plane,data}=await decoder.get(sampleAt(dir,asset,[0,1]));
      assert.equal(plane.depth,depth);
      const expected=await ffmpeg("-i",asset.path,"-pix_fmt",depth===8?"rgba":"rgba64le","-f","hash","-hash","sha256","-");
      assert.equal("SHA256="+sha(data),expected.stdout.toString().trim());
    }
  });

  await t.test("rotated MOV uses display PTS across a long frame, a short frame, seeks and the last GOP",async ()=>{
    const v=assets.kitchen.video!;
    assert.deepEqual([v.size,v.displaySize,v.rotation],[[3840,2160],[2160,3840],-90]);
    assert.deepEqual([v.presentable,v.discarded,v.endPTS],[198,8,3967]);
    await send({op:"apply",base:0,add:[{id:"clip",type:"video",asset:"kitchen",audio:false}]});
    const requests=[[0,0],[2760,2740],[2761,2761],[2799,2781],[2800,2800],[2821,2821],[3966,3941],[2740,2740]];
    const pts=[...new Set(requests.map(([,expected])=>expected))].sort((a,b)=>a-b);
    const reference=await ffmpeg("-copyts","-threads","4","-noautorotate","-i",kitchen,"-an",
      "-vf","select='"+pts.map(x=>"eq(pts,"+x+")").join("+")+"'","-fps_mode","passthrough",
      "-pix_fmt","yuv420p","-f","framehash","-hash","sha256","-");
    const hashes=reference.stdout.toString().split(/\r?\n/).filter(x=>x.startsWith("0,")).map(x=>x.split(",").at(-1)!.trim());
    assert.equal(hashes.length,pts.length);
    for(const [time,expected] of requests){
      const {sample}=await send({op:"measure",id:"clip",what:"source",at:[time,600],rev:1});
      const ref=sample as SampleRef;
      assert.equal(ref.pts,expected);
      const {data,plane}=await decoder.get(ref,141);
      assert.equal(plane.rotation,-90);
      assert.equal(sha(data),hashes[pts.indexOf(expected)]);
    }
  });
});
