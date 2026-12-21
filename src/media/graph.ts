import { createHash,randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { shotOffsets } from "../math.js";
import { splicePoints } from "../renderer/splice.js";
import { timeline } from "../renderer/world.js";
import type { PathKey } from "../world.js";
import { bundledFontFaceCss } from "../renderer/scene.js";
import { walkItems, type Project, type Item } from "../schema.js";
import { assetPath, cueDir, ensureDir } from "../store.js";
import type { Fingerprints } from "./chunks.js";

const sha=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
function revision(){
  const base=new URL("../renderer/",import.meta.url),hash=createHash("sha256");
  for(const file of [...fs.readdirSync(base).filter(f=>/\.(ts|js)$/.test(f)).sort(),
    "../math.js","../media/matte.js","../media/trimap.js","../media/graph.js","../media/decode.js","../media/export.js","../media/integrity.js","../optics.js"]){
    const ts=new URL(file.replace(/\.js$/,".ts"),base);
    hash.update(fs.readFileSync(fs.existsSync(ts)?ts:new URL(file,base)));
  }
  return hash.digest("hex");
}
export const shaderRevision=revision();
type Window={state:string;start:number;count:number;pre:number;items:string[]};
type Graph={windows:Window[];sources:[string,string][];paths:[string,string][]};
// A cubic segment uses both endpoint tangents. Eased segments read only
// the two endpoints. Hash the post-quiet lens that is actually sampled.
function lensKeys(keys:PathKey[],ranges:number[][]){
  return keys.filter((key,i)=>ranges.some(([a,b])=>{
    const prev=keys[i-1],next=keys[i+1];
    const start=prev&&!prev.ease?keys[i-2]??prev:prev;
    const end=next&&keys[i+2]&&!keys[i+2].ease?keys[i+2]:next;
    return (!start||start.at_ms<b)&&(!end||end.at_ms>a);
  }));
}
const references=new Set(["src","font_url","rendered_src","look_lut","custom_cube_lut","texture_image","clean_plate_fill"]);
function assets(node:unknown,files:Set<string>){
  if(!node||typeof node!=="object")return;
  for(const [k,v] of Object.entries(node)){
    if(references.has(k)&&typeof v==="string"&&!v.startsWith("data:"))files.add(v);
    else assets(v,files);
  }
}

// Resolve identities and active windows before any stage, layout or decoder
// starts. Every dependency is hashed in the slice in which it can affect a
// pixel. Externally linked anchors and tokens have already been resolved.
export function compileGraph(root:string,p:Project,h:Fingerprints,start:number,end:number,alpha:boolean){
  const files=new Set<string>();
  assets([p.stage,p.shots,p.components,p.comps,p.brand],files);
  const hashFile=(src:string)=>/^https?:/.test(src)?randomUUID():h.of(assetPath(root,src));
  const paths=[...files].sort().map(f=>[f,hashFile(f)] as [string,string]);
  const ids=new Map(paths);
  const sources=paths.filter(([f])=>!/^https?:/.test(f)).map(([f,k])=>[k,assetPath(root,f)] as [string,string]);
  const fonts=bundledFontFaceCss(f=>h.of(f));
  const shared=[shaderRevision,p.stage,p.easing_presets,p.brand,p.custom_effects,p.components,p.comps,fonts,alpha];
  const signature=sha([shared,paths,p.shots,p.world,p.splices,start,end]);
  const dir=ensureDir(cueDir(root,"cache","graphs"));
  const file=path.join(dir,signature+".json");
  if(fs.existsSync(file)){
    try{
      const {windows,hash}=JSON.parse(fs.readFileSync(file,"utf8"));
      if(sha(windows)===hash)return {windows,sources,paths,hit:true} as Graph&{hit:boolean};
    }catch{ /* Torn manifest, regenerate from the project. */ }
  }
  const windows:Window[]=[],fps=p.stage.fps,period=2*fps;
  const clock=timeline(p),cuts=splicePoints(p),offsets=shotOffsets(p);
  const w=p.world;
  const top=new Map(p.shots.flatMap(s=>s.items.map(it=>[it.id,it] as const)));
  const common=new Set<string>();
  assets([p.stage,p.components,p.comps,p.brand],common);
  for(let a=start,b;a<end;a=b){
    b=Math.min(end,(1+Math.floor(a/period))*period);
    let pre=0;
    const startTime=a*1000/fps;
    for(const r of clock.roots.values())if(r.first<startTime&&r.last>=startTime){
      walkItems([r.item],it=>{
        if(it.layer_fx?.trails)pre=Math.max(pre,Math.ceil(it.layer_fx.trails.length_ms*fps/1000));
      });
    }
    pre=Math.min(a,pre);
    const from=(a-pre)*1000/fps,to=b*1000/fps;
    const active=(s:number,e:number)=>e>from+.00001&&s<to-.00001;
    const joins=cuts.filter(c=>active(Math.min(c.edge,c.cut-c.pre*1000/fps),Math.max(c.edge,c.cut+c.post*1000/fps)));
    const roots=new Map<string,Item>(),groups=new Set<string>();
    const keep=(id:string)=>{
      const r=clock.roots.get(id);
      if(!r||roots.has(id))return;
      roots.set(id,r.item);
      walkItems([r.item],it=>{
        if(it.type==="text"&&it.design?.shared_word_lock)groups.add(String(it.design.shared_word_lock));
        if(it.matte)keep(it.matte.source_id);
        if(it.mask?.from_asset_id)keep(it.mask.from_asset_id);
      });
      if(r.track?.carry)keep(r.track.carry.from);
      if(r.track?.attach&&!Array.isArray(r.track.attach))keep(r.track.attach.item_id);
      const to=clock.stacks.get(id)?.stack.to;
      if(to&&!Array.isArray(to))keep(to.item_id);
    };
    const views=p.shots.flatMap((shot,i)=>{
      const edge=offsets[i],join=joins.some(j=>i===j.a||i===j.b);
      if(!active(edge.start_ms,edge.end_ms)&&!join)return [];
      const {items,...window}=shot;
      for(const it of items){
        const r=clock.roots.get(it.id)!;
        if(join||shot.speed_cuts?.length||shot.moves?.length||active(r.first,r.last))keep(it.id);
      }
      return [{window,edge}];
    });
    for(const r of clock.roots.values())if(r.track&&active(r.first,r.last))keep(r.item.id);
    const peers:Item[]=[];
    if(groups.size)for(const it of top.values())walkItems([it],t=>{
      if(t.type==="text"&&groups.has(String(t.design?.shared_word_lock)))peers.push(t);
    });
    if(w?.aim)keep(w.aim.item_id);
    const tracks=w?.tracks.filter(t=>roots.has(t.item_id));
    const stacks=w?.stacks.filter(s=>s.items.some(id=>roots.has(id)));
    // The first sample may read the preceding exposure. Hand-offs and
    // whips also read the source derivative, even on a random seek.
    const dt=1000/fps;
    const ranges=[[from-dt,to],...joins.map(j=>[j.edge-dt,j.edge+dt])];
    for(const t of tracks??[])if(t.carry){
      const edge=clock.roots.get(t.item_id)!.first;
      ranges.push([edge-dt,edge+dt]);
    }
    const samples=(s:number,e:number)=>ranges.some(([l,r])=>s<r&&e>l);
    const causes=w?.causes.filter(c=>samples(c.impact_ms-c.lead_ms,c.impact_ms+c.settle_ms+c.tail_ms)||
      tracks?.some(t=>t.birth?.cause===c.id||t.release?.cause===c.id)||stacks?.some(s=>s.cause===c.id));
    const quiet=w?.quiet.filter(q=>samples(q.start_ms,q.end_ms)||
      tracks?.some(t=>t.drift&&q.start_ms<to&&q.end_ms>clock.roots.get(t.item_id)!.first)||
      causes?.some(c=>c.impact_ms>=q.start_ms&&c.impact_ms<q.end_ms));
    const camera=clock.lens&&lensKeys(clock.lens,ranges);
    const world=w&&{aim:w.aim,tracks,stacks,causes,quiet,camera,room:w.room};
    const layers=[...roots].map(([id,item])=>[clock.roots.get(id)!.offset,item]);
    const data=[views,layers,peers,world,joins.map(j=>[j.spec,j.edge,j.cut])];
    const used=new Set(common);
    assets(data,used);
    const dependencies=[...used].sort().map(s=>ids.get(s)??hashFile(s));
    const state=sha([shared,a,b,pre,data,dependencies]);
    windows.push({state,start:a,count:b-a,pre,items:[...roots.keys()]});
  }
  const tmp=file+"."+randomUUID();
  fs.writeFileSync(tmp,JSON.stringify({windows,hash:sha(windows)}));
  fs.renameSync(tmp,file);
  return {windows,sources,paths,hit:false};
}
