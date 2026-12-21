import fs from "node:fs";
import path from "node:path";
import {afterEach,beforeEach,expect,it} from "vitest";
import {fileStamp} from "../src/file-identity.js";
import {fileKey} from "../src/media/frames.js";
import {Fingerprints} from "../src/media/chunks.js";
import {probe,run} from "../src/media/ffprobe.js";
import {FileServer,mediaDims} from "../src/renderer/browser.js";
import {ensureDir,readProject,flushCheckpoints} from "../src/store.js";
import {callTool} from "../src/tools.js";
import {linkAsset} from "./proof-project.js";

let root:string;
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(ensureDir(path.resolve("out","tests")),"cache-"));
});
afterEach(()=>{
  flushCheckpoints();
  fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
});

it("opening and closing a sibling project leaves the shared media index valid",async()=>{
  const file=path.join(root,"source.bmp");
  await run("ffmpeg",["-v","error","-f","lavfi","-i","color=lime:size=96x48","-frames:v","1",file]);
  const project=path.join(root,"original");
  await callTool("project_init",{path:project});
  await callTool("apply_edits",{project,measure:false,ops:[
    {op:"add_shot",id:"one",duration_ms:500},
    {op:"add_image",src:"../source.bmp",shot_id:"one",id:"picture"},
  ]});
  const stamp=fileStamp(file);
  const other=path.join(root,"other","source.bmp");
  linkAsset(file,other);
  expect(fs.readFileSync(other)).toEqual(fs.readFileSync(file));
  expect(fileStamp(file)).toBe(stamp);
  fs.unlinkSync(other);
  expect(fileStamp(file)).toBe(stamp);
  const flight=await callTool("preflight",{project}) as {elapsed_ms:number};
  expect(flight).toMatchObject({ok:true,reused:true});
  expect(flight.elapsed_ms).toBeLessThan(50);
},30000);

it("re-probes equal-length media replaced with the original modification time",async()=>{
  const pair=["a.bmp","b.bmp"].map(n=>path.join(root,n));
  const [a,b]=pair;
  for(const [i,dims] of ["96x48","48x96"].entries()){
    await run("ffmpeg",["-v","error","-f","lavfi","-i","color=lime:size="+dims,"-frames:v","1",pair[i]]);
    fs.utimesSync(pair[i],1650000000,1650000000);
  }
  expect(fs.statSync(a).size).toBe(fs.statSync(b).size);
  expect(fs.statSync(a).mtimeMs).toBe(fs.statSync(b).mtimeMs);
  await callTool("project_init",{path:root});
  await callTool("apply_edits",{project:root,measure:false,ops:[
    {op:"add_shot",id:"one",duration_ms:500},
    {op:"add_image",src:a,shot_id:"one",id:"test"},
  ]});
  const p=readProject(root);
  const before=new Fingerprints(root).of(a),key=fileKey(a);
  expect((await mediaDims(root,p)).get(a)).toEqual({w:96,h:48});
  expect(await callTool("preflight",{project:root})).toMatchObject({ok:true,reused:true});
  fs.renameSync(b,a);
  expect(fileKey(a)).not.toEqual(key);
  expect(new Fingerprints(root).of(a)).not.toEqual(before);
  expect((await probe(a)).width).toBe(48);
  expect((await mediaDims(root,p)).get(a)).toEqual({w:48,h:96});
  expect(await callTool("preflight",{project:root})).toMatchObject({ok:true,reused:false});
},30000);

it("streams exact FFmpeg samples with backpressure and rejects a truncated source", async()=>{
  const files=new FileServer();
  const args=["-v","error","-f","lavfi","-i","testsrc=size=32x32:rate=2:d=2","-f","rawvideo","-"];
  const {stdout}=await run("ffmpeg",args);
  await files.start();
  try{
    const url=files.mediaStream({args,bytes:stdout.length});
    const [a,b]=await Promise.all([fetch(url),fetch(url)]);
    for(const r of [a,b])expect(Buffer.from(await r.arrayBuffer()).equals(stdout)).toBe(true);
    files.release(url);
    expect((await fetch(url)).status).toBe(404);
    const short=files.mediaStream({args,bytes:stdout.length+1});
    await expect(fetch(short).then(r=>r.arrayBuffer())).rejects.toThrow();
  }finally{await files.stop();}
},30000);
