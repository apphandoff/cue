import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {fileStamp} from "../src/file-identity.js";
import {prepareRanges,sourceRange} from "../src/media/range-stream.js";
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

it.runIf(typeof zlib.createZstdCompress==="function")("prepares only unique bounded software ranges and skips valid entries",async()=>{
  const args=["-v","error","-f","lavfi","-i","testsrc=size=32x32:rate=2:d=2","-f","rawvideo","-"];
  const first=sourceRange(root,"one",args,32*32*3*4);
  const oversized=sourceRange(root,"oversized",args,1024**3);
  const input=[first,oversized,first];
  expect(await prepareRanges(input)).toMatchObject({decoded:1,cached:0,streamed:1});
  const bytes=zlib.zstdDecompressSync(fs.readFileSync(first.cache!));
  expect(bytes.length).toBe(first.bytes);
  expect(fs.existsSync(oversized.cache!)).toBe(false);
  expect(await prepareRanges(input)).toMatchObject({decoded:0,cached:1,streamed:1});
  fs.truncateSync(first.cache!,4);
  expect(await prepareRanges(input)).toMatchObject({decoded:1,cached:0,streamed:1});
  expect(zlib.zstdDecompressSync(fs.readFileSync(first.cache!)).equals(bytes)).toBe(true);
},30000);

it.runIf(typeof zlib.createZstdCompress==="function")("streams exact decoded bytes, reuses both transfer modes and repairs a damaged range",async()=>{
  const files=new FileServer();
  const args=["-v","error","-f","lavfi","-i","testsrc=size=32x32:rate=2:d=2","-f","rawvideo","-"];
  const job=sourceRange(root,"test",args,32*32*3*4);
  const cache=job.cache!,stamp=cache+".stamp";
  await files.start();
  const url=files.mediaStream(job);
  const read=(compressed:boolean)=>new Promise<Buffer>((resolve,reject)=>{
    http.get(url,{headers:{"accept-encoding":compressed?"zstd":"identity"}},res=>{
      const buffers:Buffer[]=[];
      res.on("data",buf=>buffers.push(buf));
      res.on("end",()=>{
        const body=Buffer.concat(buffers);
        try { resolve(res.headers["content-encoding"]==="zstd"?zlib.zstdDecompressSync(body):body); }
        catch (e){ reject(e); }
      });
      res.on("error",reject);
    }).on("error",reject);
  });
  const ready=()=>vi.waitFor(()=>expect(fs.readFileSync(stamp,"utf8")).toBe(fileStamp(cache)),{timeout:8000});
  try{
    const first=await read(false);
    expect(first.length).toBe(job.bytes);
    await ready();
    const initial=fileStamp(cache);
    expect(zlib.zstdDecompressSync(fs.readFileSync(cache)).equals(first)).toBe(true);
    const both=await Promise.all([read(true),read(false)]);
    for(const buf of both)expect(buf.equals(first)).toBe(true);
    expect(fileStamp(cache)).toBe(initial);
    fs.writeFileSync(cache,Buffer.alloc(fs.statSync(cache).size));
    expect((await read(true)).equals(first)).toBe(true);
    await ready();
    expect(zlib.zstdDecompressSync(fs.readFileSync(cache)).equals(first)).toBe(true);
  }finally{files.release(url);await files.stop();}
},30000);
