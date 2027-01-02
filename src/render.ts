import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
import sharp from "sharp";
import {type Project,verifyAssets} from "./project.js";
import {atomic,hash,fileDigest,temporary,writeJSON,readJSON} from "./io.js";
import {fileStamp} from "./file-identity.js";
import {checkAbort,fail,type Diagnostic,type Progress} from "./errors.js";
import {cmp,frame,sub,tick,contains,type Rat,type Range} from "./clock.js";
import {requireColor,type Pair,type SampleRef} from "./media/index.js";
import {Decoder,layout,planeBytes,type Picture as Decoded} from "./media/decode.js";
import {mixAudio} from "./sound/index.js";
import {Gpu} from "./renderer/browser.js";
import type {DeviceInfo,OutputFormat} from "./renderer/plan.js";
import {verifyWav} from "./delivery/wav.js";
import {mux,checkPicture} from "./delivery/index.js";
import {Picture,type FrameBundle} from "./picture.js";
import {Session} from "./evaluation.js";
import {checkBinaries} from "./media/ffprobe.js";
import {packedPlane,readVisionArtifact} from "./vision/index.js";
import {dataFor} from "./observations.js";
import {validateFilterWork} from "./validate.js";
import type {Instant} from "./graph.js";

export interface RenderRequest {
  kind:"mp4"|"png"|"wav";out:string;at?:Instant;range?:[string|Rat,string|Rat];size?:Pair;
  cache?:"off"|"use"|"refresh";transfer?:"bt709"|"srgb";
}
export interface RenderOptions {signal?:AbortSignal;progress?:Progress;profile?:Record<string,number>}
function elapsed(profile:RenderOptions["profile"],stage:string,start:number){
  if(profile)profile[stage]=(profile[stage]??0)+performance.now()-start;
}
const here=path.dirname(fileURLToPath(import.meta.url));
let versions:Promise<{engine:string;encoder:string}>|undefined;
function version(){
  return versions??=(async()=>{
    const digest=createHash("sha256");
    const visit=(d:string)=>{
      for(const name of fs.readdirSync(d).sort()){
        const file=path.join(d,name);
        if(fs.statSync(file).isDirectory()){if(!["__pycache__","vision"].includes(name))visit(file)}
        else if(name.endsWith(".ts"))digest.update(name).update(fs.readFileSync(file));
      }
    };
    visit(here);
    const bins=await checkBinaries();
    return {engine:digest.digest("hex"),encoder:bins.ffmpeg};
  })();
}
export function destination(dir:string,p:Project,out:string){
  const norm=(s:string)=>process.platform==="win32"?s.toLowerCase():s;
  const file=path.resolve(out);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const actual=norm(path.join(fs.realpathSync(path.dirname(file)),path.basename(file)));
  const root=norm(fs.realpathSync(dir));
  if(actual===root||actual.startsWith(root+path.sep)&&["blobs","revisions","jobs","cache","vision","head","writer.lock"].includes(path.relative(root,actual).split(path.sep)[0].toLowerCase()))
    fail("output_alias","An export cannot overwrite project state.",{observed:file});
  for(const a of [...Object.values(p.assets),...Object.values(p.fonts)])
    if(actual===norm(a.path)||fs.existsSync(a.path)&&actual===norm(fs.realpathSync(a.path)))
      fail("output_alias","An export cannot replace a registered source.",{observed:file});
  return file;
}
function renderRange(e:Session,request:RenderRequest):Range{
  const range=request.range?.map(x=>e.time(x)) as Range|undefined??e.p.format.range;
  if(range.length!==2||cmp(range[0],range[1])>=0||cmp(range[0],e.p.format.range[0])<0||cmp(range[1],e.p.format.range[1])>0)
    fail("render_range","Choose a nonempty interval inside the project.",{observed:range,required:e.p.format.range});
  const start=tick(range[0],e.p.format.fps);
  if(request.kind==="mp4"&&cmp(frame(start,e.p.format.fps),range[0]))
    fail("frame_alignment","An MP4 must start on a project frame.",{observed:range[0],required:[frame(start-1,e.p.format.fps),frame(start,e.p.format.fps)]});
  return range;
}
function validCache(file:string,key:string){
  const meta=file+".json";
  if(!fs.existsSync(meta)||!fs.existsSync(file))return;
  try{
    const data=readJSON<{digest:string;key:string;stamp?:string;command?:string[];peak?:number;clipped?:number}>(meta);
    return data?.key===key&&typeof data.digest==="string"&&/^[a-f0-9]{64}$/.test(data.digest)?data:undefined;
  }catch(e){if(e instanceof SyntaxError)return;throw e}
}
async function pcm(env:Session,range:Range,request:RenderRequest,options:RenderOptions,version:unknown,temporaryMix?:string){
  const {signal,progress}=options;
  const spans=env.spans();
  const [start,end]=range.map(t=>tick(t));
  if(!spans.some(x=>x.outStart<end&&x.outEnd>start)){
    if(request.kind==="wav")fail("stream_missing","No audio occurrence contributes to this range.",{project:range,repair:"Enable production audio or add a sound occurrence."},3);
    return;
  }
  const cacheDir=path.join(env.dir,"cache","sound");
  const key=hash([version,env.soundKey(range)]);
  const file=temporaryMix??path.join(cacheDir,key+".wav");
  const useCache=!request.cache||request.cache==="use";
  const stored=useCache&&validCache(file,key);
  if(stored&&stored.digest===await fileDigest(file,signal)){
    progress?.("audio_cached",end-start,end-start,"samples");
    return {...stored,path:file,samples:end-start,cached:true};
  }
  const mixed=await mixAudio(spans,{start,end,out:file,cacheDir:useCache?cacheDir:undefined,signal,
    onProgress:(done,total)=>progress?.("audio",done,total,"samples")});
  if(!temporaryMix)writeJSON(file+".json",{...mixed,key});
  return {...mixed,key,cached:false};
}
class Executor {
  private gpu?:Promise<Gpu>;
  private decoder:Decoder;
  private meshes=new Set<string>();
  private sources=new Set<string>();
  info?:DeviceInfo;
  constructor(private env:Session,private opt:RenderOptions){
    this.decoder=new Decoder(env.dir,env.p.assets,opt.signal);
  }
  // Overlap process startup with planning once a cache miss is certain.
  start(){
    if(!this.gpu){
      const start=performance.now();
      this.gpu=Gpu.acquire(this.opt.signal,this.opt.profile).then(g=>{elapsed(this.opt.profile,"open",start);return g});
      this.gpu.catch(()=>{}); // propagate to the first draw, even if planning is still running
    }
    return this.gpu;
  }
  async *frames(batch:FrameBundle[],transfer:OutputFormat,through:Map<string,number>,progress:(i:number)=>void){
    const opening=this.start();
    // Never let an encoder stall queue the whole film in Chromium. At higher
    // resolutions reduce the window for the raw RGBA readbacks.
    const [w,h]=batch[0].plan.size;
    const depth=Math.max(1,Math.min(4,Math.floor(96*1024*1024/(w*h*4))));
    const pending:Promise<Buffer>[]=[];
    const reverse=new Map<string,Decoded>();
    let budget=64*1024*1024;
    let completed=0;
    const retire=new Map<string,number>(),lastMesh=new Map<string,number>();
    for(const [i,b] of batch.entries()){
      for(const ref of [...b.plan.samples,...b.plan.subjects])retire.set(ref.key,i);
      for(const k of b.meshes.keys())lastMesh.set(k,i);
    }
    for(const [i,{plan,meshes}] of batch.entries()){
      checkAbort(this.opt.signal);
      const evidence=Promise.all(plan.subjects.filter(s=>!this.sources.has(s.key)).map(async s=>{
        const start=performance.now(),plane="z" in s?s.z:s.matte;
        const {packed}=await packedPlane(path.join(this.env.dir,"vision"),plane);
        elapsed(this.opt.profile,"planeIO",start);
        return {s,plane,packed};
      }));
      evidence.catch(()=>{}); // join after decoding the source
      // Decode the first indexed sample while the browser starts. Sequential
      // reads still use a single PTS-checked cursor per asset.
      for(const ref of plan.samples)if(!this.sources.has(ref.key)){
        const start=performance.now();
        const a=this.env.p.assets[ref.asset];
        if(a.video)requireColor(a.video,a.id);
        let source=reverse.get(ref.key);
        if(source){
          budget+=source.data.length;
          reverse.delete(ref.key);
        }else{
          // Decode descending runs in source order. Retain only requested
          // presentations and bound total raw YUV storage across all clips.
          let last=ref.displayID;
          const earlier:SampleRef[]=[];
          for(let j=i+1;a.video&&j<batch.length;j++){
            const next=batch[j].plan.samples.find(x=>x.asset===ref.asset);
            if(!next||next.displayID>last||last-next.displayID>40)break;
            if(next.displayID===last)continue;
            if(reverse.has(next.key)||this.sources.has(next.key))break;
            const bytes=planeBytes(layout(a,next.key));
            if(bytes>budget)break;
            budget-=bytes;
            earlier.push(next);
            last=next.displayID;
          }
          for(const next of earlier.reverse())reverse.set(next.key,await this.decoder.get(next,ref.displayID));
          source=await this.decoder.get(ref,earlier.length?ref.displayID:through.get(ref.asset)??ref.displayID);
        }
        elapsed(this.opt.profile,"decode",start);
        (await opening).source(source);this.sources.add(ref.key);
      }
      const g=await opening;
      this.info=g.info;
      for(const {s,plane,packed} of await evidence){
        g.source({plane:{key:s.key,size:[plane.width,plane.height],rotation:0,
          depth:"z" in s?32:8,format:"z" in s?"depth":"alpha",compression:"zlib"},data:packed});
        this.sources.add(s.key);
      }
      for(const [key,m] of meshes)if(!this.meshes.has(key)){g.mesh(key,m);this.meshes.add(key)}
      pending.push(g.draw(plan,transfer));
      const released=[...this.sources].filter(k=>retire.get(k)===i);
      const releasedMeshes=[...this.meshes].filter(k=>lastMesh.get(k)===i);
      g.release(released,releasedMeshes);
      released.forEach(k=>this.sources.delete(k));releasedMeshes.forEach(k=>this.meshes.delete(k));
      if(pending.length>=depth){
        const packet=await pending.shift()!;
        progress(completed++);yield packet;
      }
    }
    for(const picture of pending){
      const packet=await picture;
      progress(completed++);yield packet;
    }
  }
  async close(success:boolean){
    const start=performance.now();
    await Promise.all([this.gpu?.then(g=>success&&!this.sources.size&&!this.meshes.size?g.park():g.close(),()=>{}),this.decoder.close()]);
    elapsed(this.opt.profile,"close",start);
  }
}
function evalThrough(batch:FrameBundle[]){
  const max=new Map<string,number>();
  for(const {plan} of batch)for(const ref of plan.samples)max.set(ref.asset,Math.max(ref.displayID,max.get(ref.asset)??0));
  return max;
}
function provenance(p:Project,refs:SampleRef[]){
  const ids=new Set(refs.map(r=>r.asset));
  return [...ids].map(id=>{
    const a=p.assets[id],v=a.video;
    return {id,digest:a.digest,stream:v?.index,format:v?.pixFmt,color:v?.color,timeBase:v?.timeBase,rotation:v?.rotation};
  });
}
export async function render(dir:string,p:Project,req:RenderRequest,opt:RenderOptions={}){
  const {signal,progress}=opt;
  checkAbort(signal);
  if(!["mp4","png","wav"].includes(req.kind)||!req.out)fail("output_required","Choose mp4, png or wav and an output path.");
  const out=destination(dir,p,req.out);
  const size=req.size??p.format.size,fps=p.format.fps;
  if(!Array.isArray(size)||size.length!==2||size.some(k=>!Number.isInteger(k)||k<1||k>16384)||
     size[0]*p.format.size[1]!==size[1]*p.format.size[0])
    fail("output_size","Preserve the design aspect ratio with a positive integer size.",{observed:size,required:p.format.size});
  if(req.kind==="mp4"&&size.some(v=>v%2))fail("output_size","H.264 4:2:0 requires even dimensions.",{observed:size});
  if(req.kind==="mp4"&&req.transfer&&req.transfer!=="bt709")fail("output_transfer","H.264 delivery uses BT.709.");
  progress?.("verification",0);
  const [v]=await Promise.all([version(),verifyAssets(p,signal)]);
  const env=new Session(dir,p),e=env,picture=new Picture(env);
  // Reject evaluated work before Executor.start can allocate a GPU context.
  validateFilterWork(env,size);
  const range=renderRange(e,req);
  const executor=new Executor(env,opt);
  const temporaryMix=req.cache==="off"?temporary(out+".wav"):undefined;
  const diagnostics:Diagnostic[]=[];
  let success=false;
  const checked=new Set<string>();
  const checkSubjects=async({plan}:FrameBundle)=>{
    for(const subject of plan.subjects)if(!checked.has(subject.artifact)){
      const observation=dataFor(env,p.artifacts[subject.artifact]);
      await readVisionArtifact(path.join(dir,"vision"),observation.key,observation.digest);
      checked.add(subject.artifact);
    }
  };
  try{
    if(req.kind==="png"){
      if(req.at==null)fail("instant_required","Specify at for a still.");
      const at=e.time(req.at);
      if(!contains(p.format.range,at))fail("render_range","Still outside project range.",{observed:at,required:p.format.range});
      const bundle=picture.frame(at,size),plan=bundle.plan;
      await checkSubjects(bundle);
      const transfer=req.transfer??"srgb";
      const tmp=temporary(out);
      try{
        for await(const packet of executor.frames([bundle],transfer,evalThrough([bundle]),()=>progress?.("render",1,1,"frames"))){
          checkPicture(packet,size);
          const info=await sharp(packet,{raw:{width:size[0],height:size[1],channels:4}}).png({compressionLevel:2}).toFile(tmp);
          if(info.width!==size[0]||info.height!==size[1]||info.channels!==4)
            fail("png_invalid","PNG encoder returned unexpected dimensions or channels.",{},4);
        }
        const digest=await fileDigest(tmp,signal);
        checkAbort(signal);fs.renameSync(tmp,out);
        success=true;
        return {result:{path:out,digest,at,transfer,size,samples:plan.samples,sources:provenance(p,plan.samples),frame:plan.index,
          shutter:plan.exposures.map(({time,weight})=>({time,weight})),plan:hash(plan),subjectArtifacts:[...checked],device:executor.info,versions:v},diagnostics};
      }finally{fs.rmSync(tmp,{force:true})}
    }
    const [start,end]=range.map(x=>tick(x,fps)),frames=end-start;
    const directory=path.join(dir,"cache","picture");
    type ChunkEntry={key:string;digest:string;start:number;end:number;cached:boolean;path:string};
    const chunks:ChunkEntry[]=[];
    // Keep the evaluated bundle that established each cache miss. Rebuilding
    // the same Picture in the encoder phase duplicated graph evaluation and
    // source scheduling for every non-initial batch.
    const misses:{entry:ChunkEntry;bundle:FrameBundle}[]=[];
    const through=new Map<string,number>();
    const batchSize=24;
    const refs=new Map<string,SampleRef>(),counts=new Set<number>();
    if(req.kind==="mp4"){
      for(let i=start;i<end;i++){
        checkAbort(signal);
        const bundle=picture.frame(frame(i,fps),size);
        for(const sample of bundle.plan.samples)refs.set(sample.key,sample);
        counts.add(bundle.plan.exposures.length);
        const key=hash([v,fps,bundle.plan]);
        const file=path.join(directory,key+".yuv");
        const existing=(!req.cache||req.cache==="use")?validCache(file,key):undefined;
        // Mux hashes the exact packet it sends. A matching file identity
        // avoids a second read of the entire cached movie during planning.
        const hit=existing&&
          (existing.stamp===fileStamp(file)||existing.digest===await fileDigest(file,signal));
        const entry={key,digest:hit?existing.digest:"",start:i,end:i+1,cached:!!hit,path:file};
        chunks.push(entry);
        if(!hit){
          executor.start();
          // Keep the same entry object in `chunks`. Mux must see the staging
          // path published below, while the bundle is retained separately so
          // the evaluated frame is not rebuilt during encoding.
          misses.push({entry,bundle});
          for(const ref of bundle.plan.samples)
            through.set(ref.asset,Math.max(ref.displayID,through.get(ref.asset)??0));
        }
        await checkSubjects(bundle);
      }
    }
    const audio=await pcm(env,range,req,opt,v,temporaryMix);
    if(audio?.clipped)diagnostics.push({severity:"warning",code:"audio_clipping",message:"Float mix exceeds full scale.",observed:{peak:audio.peak,clipped:audio.clipped},repair:"Lower the gain or author the mix with more headroom."});
    if(req.kind==="wav"){
      const tmp=temporary(out);
      try{
        fs.copyFileSync(audio!.path,tmp);
        const verification=await verifyWav(tmp,audio!.samples,signal);
        checkAbort(signal);fs.renameSync(tmp,out);
        return {result:{...audio,path:out,range,grid:range.map(t=>tick(t)),sampleRate:48000,channels:2,verification},diagnostics};
      }finally{fs.rmSync(tmp,{force:true})}
    }
    const reused=frames-misses.length;
    if(reused)progress?.("video_cached",reused,frames,"frames");
    const scratch=req.cache==="off"?path.dirname(out):directory;
    fs.mkdirSync(scratch,{recursive:true});
    const staging=fs.mkdtempSync(path.join(scratch,".encoding-"));
    async function* pictures(){
      for(let i=0;i<misses.length;i+=batchSize){
        const batch=misses.slice(i,i+batchSize).map(x=>x.bundle);
        yield* executor.frames(batch,"yuv420p",through,j=>progress?.("video",reused+i+j+1,frames,"frames"));
      }
    }
    const stream=pictures();
    try{
      for(const [i,{entry}] of misses.entries()){
        entry.path=path.join(staging,String(i).padStart(8,"0")+".yuv");
      }
      // Stream new planar frames straight into the same encoder as cache
      // hits. A single ordered consumer provides backpressure on GPU reads.
      const packets=chunks.map(entry=>entry.cached?entry:{...entry,produce:async()=>{
        const start=performance.now(),packet=await stream.next();
        if(packet.done)fail("frame_underrun","Incomplete picture sequence.",{},4);
        if(req.cache!=="off")await fs.promises.writeFile(entry.path,packet.value);
        elapsed(opt.profile,"stage",start);
        return packet.value;
      }});
      checkAbort(signal);
      progress?.("mux",0,1,"movie");
      const {digests,...result}=await mux({chunks:packets,audio:audio?.path,frames,size,fps,duration:sub(range[1],range[0]),
        samples:audio?.samples??0,out,signal},opt.profile);
      chunks.forEach((entry,i)=>entry.digest=digests[i]);
      // A cache entry is reusable only after the packets pass the actual
      // mux and decode. Publishing a verified export has already succeeded.
      if(req.cache!=="off")try{
        for(const {entry} of misses){
          const file=path.join(directory,entry.key+".yuv");
          fs.renameSync(entry.path,file);
          // Derived sidecars are atomic but expendable. A missing or torn
          // file is a cache miss. Never force one disk flush per frame.
          atomic(file+".json",JSON.stringify({key:entry.key,digest:entry.digest,stamp:fileStamp(file)}),false);
        }
      }catch(err){
        diagnostics.push({severity:"warning",code:"cache_write_failed",
          message:"The movie passed verification but some pictures could not be cached.",observed:(err as Error).message});
      }
      progress?.("published",1,1,"movie");
      success=true;
      return {result:{...result,fps,size,range,frames,indices:[start,end],audio:temporaryMix&&audio?{...audio,path:undefined}:audio,
        sources:provenance(p,[...refs.values()]),
        subjectArtifacts:[...checked],device:executor.info,shutter:[...counts],versions:v,encoder:result.command,
        chunks:chunks.map(({path,...entry})=>entry),reused},diagnostics};
    }finally{
      await stream.return(undefined);
      fs.rmSync(staging,{recursive:true,force:true,maxRetries:5});
    }
  }finally{
    if(temporaryMix)fs.rmSync(temporaryMix,{force:true,maxRetries:3});
    await executor.close(success);
  }
}
