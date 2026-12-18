import {createHash,randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {Project,VideoItem} from "../schema.js";
import {assetPath,cueDir,ensureDir} from "../store.js";
import {activeAt,totalDuration} from "../math.js";
import {baseMedia,signalBus,type Renderer} from "../renderer/browser.js";
import {sceneAtGlobal} from "../renderer/scene.js";
import type {FrameScene} from "../renderer/types.js";
import {contentHash} from "./frames.js";
import {mixAudio,type AudioInput,type Span} from "./audio.js";

export const digest=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const revision="cue-v03-linear-6";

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
  frames:string[];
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

/** Resolve active lanes, token values, font files, signals and source times
 * before decoding anything. URLs include content digests but no ephemeral port.
 * Split by the global 2s grid so an aligned draft window can reuse chunks. */
export async function planSegments(r:Renderer,root:string,p:Project,hash:Fingerprints,start:number,end:number,
  alpha:boolean,ext:string,settings:unknown,refresh=false){
  const dir=ensureDir(cueDir(root,"cache","chunks"));
  const base=await baseMedia(r,root,p);
  const signals=await signalBus(r,root,p);
  const assets=new Map<string,string>(),sources=new Map<string,string>();
  const url=(file:string)=>{
    const key=hash.of(file);
    if(!assets.has(key))assets.set(key,r.files.url(file)+"?sha="+key);
    return "cue-file://"+key;
  };
  const videoFrame=(item:VideoItem,time:number)=>{
    const file=assetPath(root,item.src);
    const key=hash.of(file);
    sources.set(key,file);
    return `cue-frame://${key}/${Math.round(time)}/${encodeURIComponent(item.id)}`;
  };
  const sc={project:p,direct:true,media:{...base,url,videoFrame},signals,alpha};
  const fps=p.stage.fps,period=2*fps;
  const build=(i:number)=>{
    const t=i*1000/fps;
    return sceneAtGlobal(sc,t,activeAt(p,t));
  };
  const segments:Segment[]=[],effects=new Set<string>();
  for(let a=start,b;a<end;a=b){
    b=Math.min(end,(1+Math.floor(a/period))*period);
    const frames:string[]=[];
    const first=build(a);
    const longest=Math.max(0,...first.shots.flatMap(s=>s.plates.map(pl=>pl.trails?.length??0)));
    const pre=Math.min(a,Math.ceil(longest*fps/1000));
    const h=createHash("sha256").update(JSON.stringify([revision,settings,fps,a,b,pre]));
    let remote=false;
    for(let i=a-pre;i<b;i++){
      const scene=i===a?first:build(i);
      // A remote font has no trustworthy local identity. Bypass persistent
      // hits for this segment rather than pinning stale content.
      if(scene.fonts.some(f=>/^https?:/.test(f.url)))remote=true;
      if(scene.splice)effects.add("splice");
      for(const shot of scene.shots){
        if(shot.bg.kind==="studio")effects.add("studioGround");
        for(const f of shot.post)effects.add(f.type);
        for(const pl of shot.plates){
          if(pl.mb)effects.add("core.mb");
          if(pl.dof)effects.add("core.dof");
          if(pl.trails)effects.add("core.trails");
          if(pl.matte||pl.amask)effects.add("core.matte");
          for(const f of pl.fx)effects.add(f.type);
        }
      }
      const s=JSON.stringify(scene);
      h.update(s);
      frames.push(s);
    }
    if(remote)h.update(randomUUID());
    const key=h.digest("hex"),file=path.join(dir,key+ext);
    const hit=!refresh&&cacheHit(file);
    segments.push({key,path:file,start:a,count:b-a,pre,hit,frames:hit?[]:frames});
  }
  return {segments,assets,sources,effects:[...effects]};
}
export type Plan=Awaited<ReturnType<typeof planSegments>>;
export function resolveFrames(segment:Segment,assets:Map<string,string>):FrameScene[]{
  return segment.frames.map(s=>JSON.parse(s.replace(/cue-file:\/\/([0-9a-f]{64})/g,(_,key:string)=>assets.get(key)!)));
}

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
