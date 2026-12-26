import {createHash,randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {setImmediate as yieldIO} from "node:timers/promises";
import { type Project, type VideoItem } from "../schema.js";
import {assetPath,cueDir,ensureDir} from "../store.js";
import {totalDuration} from "../math.js";
import {baseMedia,type Renderer} from "../renderer/browser.js";
import {sceneAtGlobal} from "../renderer/scene.js";
import {compileGraph} from "./graph.js";
import {walkDraws,compileCommand} from "../renderer/direct.js";
import {pack} from "../renderer/pack.js";
import type {Samples} from "./decode.js";
import {contentHash} from "./frames.js";
import {sampleClock} from "./sampling.js";
import {mixAudio,type AudioInput,type Span} from "./audio.js";

export const digest=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const revision="cue-v03-linear-gain-3";

/** Cache the digest, never use a filename or an mtime in place of one. Include
 * change time and file ID so a rename preserving size and mtime invalidates. */
export class Fingerprints {
  private files=new Map<string,string>();
  private dir:string;
  constructor(root:string){this.dir=ensureDir(cueDir(root,"cache","hashes"));}
  of(file:string){
    const hit=this.files.get(file);
    if(hit)return hit;
    const s=fs.statSync(file,{bigint:true});
    const key=digest([path.resolve(file),s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].map(String));
    const meta=path.join(this.dir,key);
    let value=fs.existsSync(meta)?fs.readFileSync(meta,"utf8"):"";
    if(!/^[0-9a-f]{64}$/.test(value)){
      value=contentHash(file);
      fs.writeFileSync(meta,value);
    }
    this.files.set(file,value);
    return value;
  }
}

export interface Segment {
  key:string;
  path:string;
  hit:boolean;
  start:number;
  count:number;
  pre:number;
  samples:Samples;
  tape?:Buffer;
  state:string;
  state_hit:boolean;
}
export function cacheHit(file:string){
  const meta=file+".sha256";
  if(!fs.existsSync(meta)||!fs.existsSync(file))return false;
  return fs.statSync(file).size>0&&contentHash(file)===fs.readFileSync(meta,"utf8");
}
export function publish(tmp:string,file:string){
  if(!fs.statSync(tmp).size)throw new Error("empty cache entry");
  const hash=contentHash(tmp);
  fs.renameSync(tmp,file);
  fs.writeFileSync(file+".sha256",hash);
}

interface Index {
  sources:[string,string][];
  assets:[string,string][];
  samples:Samples;
  effects:string[];
  checksum:string;
}
export async function planSegments(r:Renderer,root:string,p:Project,hash:Fingerprints,start:number,end:number,
  alpha:boolean,ext:string,settings:unknown,refresh=false,reserve?:()=>void){
  const dir=ensureDir(cueDir(root,"cache","chunks"));
  const stateDir=ensureDir(cueDir(root,"cache","states"));
  // A new project or a forced encode cannot hit the chunk cache. Launch
  // Chromium while we hash the media instead of waiting on the first tape.
  const cold=refresh||!fs.readdirSync(dir).length;
  if(cold){
    await r.files.start();
    reserve?.();
    await yieldIO();
  }
  const graph=compileGraph(root,p,hash,start,end,alpha);
  const sources=new Map(graph.sources),assets=new Map<string,string>(),effects=new Set<string>();
  const segments:Segment[]=graph.windows.map(({state,start,count,pre})=>{
    const key=digest([state,settings,ext,"limited-bt709-no-b"]);
    const file=path.join(dir,key+ext);
    return {key,path:file,hit:!refresh&&cacheHit(file),start,count,pre,samples:[],state,state_hit:false};
  });
  // Start the display index at first use, alongside compilation of the
  // remaining tapes. Bound ffprobe concurrency even on a full state hit.
  const indexed=new Set<string>();
  const lanes=Array.from({length:3},()=>Promise.resolve());
  const indexDir=cueDir(root,"cache","indexes");
  function bind(files:Iterable<[string,string]>){
    for(const [id,file] of files)assets.set(id,r.files.url(file)+"?sha="+id);
  }
  function register(index:Index){
    for(const [id,file] of index.sources){
      sources.set(id,file);
      if(indexed.has(id))continue;
      const lane=indexed.size%lanes.length;
      indexed.add(id);
      lanes[lane]=lanes[lane].then(async()=>{await sampleClock(file,{dir:indexDir,digest:id});});
      lanes[lane].catch(()=>{}); // joined before decode
    }
    bind(index.assets);
    for(const e of index.effects)effects.add(e);
  }
  const build=new Set<Segment>();
  // A fully cached tape bypasses baseMedia. Bind even those asset URLs to
  // a listening server, before registering any fonts or matte packets.
  const misses=segments.filter(s=>!s.hit);
  if(!cold&&misses.length){
    await r.files.start();
    reserve?.();
  }
  for(const s of segments){
    if(s.hit)continue;
    const file=path.join(stateDir,s.state);
    try{
      const index:Index=JSON.parse(fs.readFileSync(file+".json","utf8"));
      if(index.checksum!==contentHash(file)||index.sources.concat(index.assets).some(([key,f])=>hash.of(f)!==key))throw Error("stale tape");
      register(index);
      s.tape=fs.readFileSync(file);s.samples=index.samples;s.state_hit=true;
    }catch{
      build.add(s);

    }
  }
  let matteMs=0,matte=Promise.resolve();
  if(build.size){
    // The packet index already has the rotated display aperture. For
    // partial exports keep the lightweight probe for out-of-range sources.
    const full=start===0&&end===Math.round(totalDuration(p)*p.stage.fps/1000)&&build.size===segments.length;
    const base=await baseMedia(r,root,p,full?file=>sampleClock(file,{dir:indexDir,digest:hash.of(file)}):undefined);
    const {MatteQueue}=await import("./matte.js");
    for(const segment of build){
      const files=new Map<string,string>(),clips=new Map<string,string>(),programs=new Set<string>();
      const url=(file:string)=>{
        const key=hash.of(file);
        files.set(key,file);return "cue-file://"+key;
      };
      const videoFrame=(item:VideoItem,time:number,piece:number)=>{
        const file=assetPath(root,item.src),key=hash.of(file);
        clips.set(key,file);
        return "cue-frame://"+key+"/"+Math.round(time)+"/"+(item.pieces[piece]?.hold_ms?"hold:":"")+encodeURIComponent(item.id);
      };
      const queue=new MatteQueue();
      const sc={project:p,direct:true,media:{...base,url,videoFrame,matteFrame:queue.request},alpha};
      const commands:ReturnType<typeof compileCommand>[]=[];
      for(let i=segment.start-segment.pre;i<segment.start+segment.count;i++){
        // Serve navigation and decoder requests during compilation. One
        // dense GOP can otherwise stall the local server for a full second.
        await yieldIO();
        const scene=sceneAtGlobal(sc,i*1000/p.stage.fps);
        if(scene.splice)programs.add("splice");
        for(const shot of scene.shots){
          if(shot.bg.kind==="studio")programs.add("studioGround");
          for(const fx of shot.post)programs.add(fx.type);
          for(const pl of shot.plates){
            if(pl.mb)programs.add("core.mb");
            if(pl.blend!=="normal")programs.add("core.composite");
            if(pl.dof)programs.add("core.dof");
            if(pl.trails)programs.add("core.trails");
            if(pl.matte||pl.amask)programs.add("core.matte");
            for(const fx of pl.fx){
              programs.add(fx.type);
              if(fx.type==="studioCut"&&fx.u?.line)programs.add("cut.pivot");
              if(fx.type==="studioCut"&&(fx.u?.mode===2||fx.u?.mode===3)&&!fx.u.invert)programs.add("cut.holes");
            }
          }
        }
        const command=compileCommand(scene);
        segment.samples.push(command.samples);
        command.samples=[];
        commands.push(command);
      }
      const index:Index={assets:[],sources:[...clips],effects:[...programs],samples:segment.samples,checksum:""};
      register(index);
      const seal=()=>{
        segment.tape=Buffer.from(pack(commands));
        const file=path.join(stateDir,segment.state),tmp=file+"."+randomUUID();
        index.assets=[...files];
        bind(files);
        index.checksum=createHash("sha256").update(segment.tape).digest("hex");
        fs.writeFileSync(tmp,segment.tape);
        fs.writeFileSync(tmp+".json",JSON.stringify(index));
        fs.renameSync(tmp,file);fs.renameSync(tmp+".json",file+".json");
      };
      if(!queue.size){seal();continue;}
      // One inference lane owns the model and packet writes. Other tapes,
      // shader preparation and decode indexing need no alpha pixels yet.
      matte=matte.then(async()=>{
        const t=performance.now();
        const packets=await queue.prepare(root,base.asset,f=>hash.of(f));
        for(const command of commands)for(const list of Object.values(command.draws))walkDraws(list,d=>{
          if(d.url?.startsWith("matte:"))d.url="packet:"+url(packets.get(d.url)!.file);
        });
        matteMs+=performance.now()-t;
        seal();
      });
      matte.catch(()=>{}); // joined before rendering
    }
  }
  return {segments,assets,sources,effects:[...effects],graph_hit:graph.hit,matte,lanes,get matteMs(){return matteMs;}};
}
export type Plan=Awaited<ReturnType<typeof planSegments>>;

export async function audioCache(root:string,p:Project,hash:Fingerprints,inputs:AudioInput[],
  opts:{loudnorm:boolean;bitrate?:string;codec:"pcm"|"opus"|"aac";range?:Span}){
  if(!inputs.length)return null;
  const dir=ensureDir(cueDir(root,"cache","audio"));
  const key=digest([revision,opts,totalDuration(p),p.loudness_master,inputs.map(a=>({...a,file:hash.of(a.file)}))]);
  const ext=opts.codec==="aac"?".m4a":opts.codec==="pcm"?".wav":".opus";
  const file=path.join(dir,key+ext);
  if(cacheHit(file))return {path:file,hit:true};
  const tmp=path.join(dir,randomUUID()+ext);
  try{
    await mixAudio(root,p,{...opts,inputs,out:tmp});
    publish(tmp,file);
    return {path:file,hit:false};
  }finally{fs.rmSync(tmp,{force:true});}
}
