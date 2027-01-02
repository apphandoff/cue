import {statSync} from "node:fs";
import {open} from "node:fs/promises";
import {join} from "node:path";
import {readJSON} from "../io.js";
import {fileStamp} from "../file-identity.js";
import {overlay} from "./overlay.js";
import {spawn} from "node:child_process";
import {once} from "node:events";
import sharp from "sharp";
import {checkAbort,fail} from "../errors.js";
import {value} from "../clock.js";
import {getIndex,instant,requireColor,type MediaAsset,type SampleRef} from "./index.js";
import type {PlaneInfo,FramePlan,Draw} from "../renderer/plan.js";

export interface Picture {plane:PlaneInfo;data:Buffer}
export function layout(asset:MediaAsset,key:string):PlaneInfo {
  if(asset.image)return {key,format:"rgba",rotation:0,depth:asset.image.depth==="ushort"?16:8,size:asset.image.size};
  const v=asset.video!;
  requireColor(v,asset.id);
  const m=/^yuvj?(420|422|444)p(?:(9|10|12|14|16)le)?$/.exec(v.pixFmt);
  if(!m)fail("pixel_format","Unsupported source pixel layout.",{node:asset.id,observed:v.pixFmt,
    repair:"Use a planar 4:2:0, 4:2:2 or 4:4:4 YUV video."},3);
  return {key,size:v.size,format:"yuv",rotation:v.rotation,color:v.color,depth:Number(m[2]??8),
    subsample:[m[1]==="444"?1:2,m[1]==="420"?2:1]};
}
export function planeBytes(p:PlaneInfo){
  const [w,h]=p.size,[sx,sy]=p.subsample??[1,1];
  return (p.depth>8?2:1)*(p.format==="rgba"?w*h*4:w*h+2*Math.ceil(w/sx)*Math.ceil(h/sy));
}
async function readImage(asset:MediaAsset,plane:PlaneInfo){
  const source=sharp(asset.path).autoOrient().ensureAlpha();
  const data=plane.depth===16?await source.toColourspace("rgb16").raw({depth:"ushort"}).toBuffer()
    :await source.toColourspace("srgb").raw().toBuffer();
  if(data.length!==planeBytes(plane))fail("image_layout","Image channel count changed.",{node:asset.id},4);
  return {plane,data};
}

/** Demux at the previous keyframe. Only release a complete frame after matching the original integer PTS.
 * No position inferred from a nominal frame rate or seek offset. Decoder backpressure follows the caller. */
async function* readVideo(dir:string,asset:MediaAsset,first:SampleRef,ids:number[],plane:PlaneInfo,crop:string,signal?:AbortSignal):AsyncGenerator<{id:number;data:Buffer}> {
  const v=asset.video!,index=getIndex(dir,v),last=ids.at(-1)!;
  const initial=index.frames[first.displayID],final=index.frames[last];
  if(!initial||initial.pts!==first.pts||!final)fail("decode_identity","Source index changed.",{node:asset.id},3);
  const seek=Math.max(0,value(instant(v,initial.pts-v.startPTS))-.01);
  const ranges:string[]=[];
  for(let i=0;i<ids.length;){
    const from=index.frames[ids[i]].pts;
    while(ids[i+1]===ids[i]+1)i++;
    const to=index.frames[ids[i++]].pts;
    ranges.push(from===to?"eq(pts,"+from+")":"between(pts,"+from+","+to+")");
  }
  const args=["-nostdin","-hide_banner","-nostats","-v","info","-xerror","-copyts","-threads","4","-noautorotate",
    ...(seek>0?["-ss",seek.toFixed(6)]:[]),"-i",asset.path,"-map","0:"+v.index,"-an","-sn","-dn",
    "-vf","select='"+ranges.join("+")+"',"+crop+"showinfo=checksum=0","-fps_mode","passthrough",
    "-frames:v",String(ids.length),"-pix_fmt",v.pixFmt,"-threads:v","1","-f","rawvideo","pipe:1"];
  const proc=spawn("ffmpeg",args,{stdio:["ignore","pipe","pipe"],signal,windowsHide:true});
  let stderr="",partial="",ended=false,wake:(()=>void)|undefined;
  const pts:number[]=[];
  proc.stderr.setEncoding("utf8").on("data",(s:string)=>{
    stderr=(stderr+s).slice(-1600);
    const lines=(partial+s).split(/\r?\n/);
    partial=lines.pop()!;
    for(const line of lines){
      const match=/showinfo.*\bn:\s*\d+\s+pts:\s*(-?\d+)/.exec(line);
      if(match)pts.push(Number(match[1]));
    }
    if(pts.length)wake?.();
  });
  const complete=once(proc,"close").then(([code])=>code,()=>-1).finally(()=>{ended=true;wake?.()});
  const bytes=planeBytes(plane);
  let data=Buffer.allocUnsafe(bytes),at=0,count=0;
  try{
    for await (const part of proc.stdout){
      checkAbort(signal);
      for(let off=0;off<part.length;){
        const n=Math.min(bytes-at,part.length-off);
        part.copy(data,at,off,off+n);off+=n;at+=n;
        if(at<bytes)continue;
        while(!pts.length&&!ended)await new Promise<void>(r=>{wake=r});
        const id=ids[count++],observed=pts.shift(),expected=index.frames[id]?.pts;
        if(observed!==expected||id>last)fail("decode_identity","The decoder returned a different presentation.",{
          node:asset.id,observed:{displayID:id,pts:observed},required:{pts:expected,timeBase:v.timeBase}},4);
        yield {id,data};
        at=0;data=Buffer.allocUnsafe(bytes);
      }
    }
    const code=await complete;
    checkAbort(signal);
    if(code!==0||at||count!==ids.length)fail("decode_incomplete","The decoder stopped before the end of the sample window.",{
      node:asset.id,observed:{code,count,stderr:stderr.slice(-500)},required:ids.length},4);
  }finally{
    if(!ended)proc.kill();
    await complete;
  }
}
type Region=[number,number,number,number];
export function footprint([W,H]:[number,number],[x,y,r,b]:Region):Region {
  // Preserve the chroma grid and the support of both linear samplers.
  x=Math.max(0,2*Math.floor((x+.00001)/2)-4);y=Math.max(0,2*Math.floor((y+.00001)/2)-4);
  return [x,y,Math.min(W,2*Math.ceil((r-.00001)/2)+4)-x,Math.min(H,2*Math.ceil((b-.00001)/2)+4)-y];
}

// A short plane track has already decoded the source. Reuse just its
// selected chroma-aligned window if the current edit asks for the same rays.
interface Window {ids:number[];crop:Region;file:string;stamp:string}
async function* buffered(window:Window,ids:number[],bytes:number){
  const file=await open(window.file,"r");
  try{
    for(const id of ids){
      const data=Buffer.allocUnsafe(bytes),offset=window.ids.indexOf(id)*bytes;
      const {bytesRead}=await file.read(data,0,bytes,offset);
      if(bytesRead!==bytes)fail("decode_incomplete","Truncated source window.",{observed:id},4);
      yield {id,data};
    }
  }finally{await file.close()}
}
type Frames=ReturnType<typeof readVideo>;
type Cursor={ids:number[];at:number;frames:Frames;pending?:ReturnType<Frames["next"]>};
/** A bounded cursor per access pattern. Repeated samples are retained by the GPU until their last draw. */
export class Decoder {
  private readonly cursors=new Map<string,Cursor>();
  private ahead=0;
  private readonly selected=new Map<string,number[]>();
  private readonly crops=new Map<string,Region>();
  private readonly windows=new Map<string,Window>();
  reuse(asset:string,dir:string){
    try{
      const file=join(dir,"frames.yuv");
      const window=readJSON<Window>(join(dir,"frames.json"));
      const {stamp,ids,crop}=window,v=this.assets[asset]?.video;
      if(!v||v.pixFmt!=="yuv420p"||!stamp||stamp!==fileStamp(file))return;
      const [x,y,w,h]=crop;
      if(crop.length!==4||!crop.every(n=>Number.isSafeInteger(n)&&n>=0&&n%2===0)||
         !w||!h||x+w>v.size[0]||y+h>v.size[1]||!ids.length||
         ids.some((n,i)=>!Number.isSafeInteger(n)||n<0||n>=v.presentable||i>0&&n<=ids[i-1])||
         statSync(file).size!==w*h*1.5*ids.length)return;
      this.windows.set(asset,{...window,file});
    }catch{/* Optional short-lived decode cache, never tracking evidence. */}
  }
  underlay(plans:FramePlan[]){
    const id=plans[0]?.samples[0]?.asset,window=this.windows.get(id),v=this.assets[id]?.video;
    if(!window||!v||v.rotation||v.pixFmt!=="yuv420p"||v.color.range!=="tv"||
      v.color.matrix!=="bt709"||v.color.transfer!=="bt709"||v.color.primaries!=="bt709")return;
    const crop=this.crops.get(id)??[0,0,...v.size];
    if(window.crop.some((a,i)=>a!==crop[i])||plans.some(p=>p.samples[0]?.asset!==id))return;
    return overlay(plans,window);
  }
  // Only plain, axis-aligned source draws have a bounded visible footprint.
  // Complex materials and optical filters can observe off-screen pixels.
  schedule(plans:FramePlan[]){
    const ids=new Map<string,Set<number>>();
    const draws=new Map<string,Set<Draw>>();
    const full=new Set<string>();
    for(const plan of plans)for(const ref of plan.samples){
      const id=ref.asset,v=this.assets[id].video;
      if(!v)continue;
      if(!ids.has(id))ids.set(id,new Set());
      ids.get(id)!.add(ref.displayID);
      if(v.rotation||v.size[0]%2||v.size[1]%2||full.has(id))continue;
      if(!draws.has(id))draws.set(id,new Set());
      for(const scene of plan.exposures)for(const d of scene.layers){
        if(d.op!=="draw"||d.plate||d.split){full.add(id);break}
        if(d.paint.image!==ref.key)continue;
        const m=d.matrix;
        if(d.optics||d.paint.screen||!d.paint.uv||m[0]<=0||m[5]<=0||m[1]||m[4]||m[3]||m[7]||m[15]!==1){
          full.add(id);break;
        }
        draws.get(id)!.add(d);
      }
    }
    for(const [id,set] of ids)this.selected.set(id,[...set].sort((a,b)=>a-b));
    for(const [id,items] of draws){
      if(full.has(id)||!items.size)continue;
      const [W,H]=this.assets[id].video!.size;
      let x=W,y=H,r=0,b=0;
      for(const d of items){
        const m=d.matrix,[l,t,w,h]=d.bounds,[u,v,du,dv]=d.paint.uv!;
        const U=(a:number)=>W*(u+du*((a-m[12])/m[0]-l)/w);
        const V=(a:number)=>H*(v+dv*((a-m[13])/m[5]-t)/h);
        x=Math.min(x,U(0));y=Math.min(y,V(0));
        r=Math.max(r,U(plans[0].design[0]));b=Math.max(b,V(plans[0].design[1]));
      }
      const [left,top,w,h]=footprint([W,H],[x,y,r,b]);
      x=left;y=top;
      if(w<4||h<4||w*h>.9*W*H)continue;
      for(const d of items){
        const [u,v,du,dv]=d.paint.uv!;
        d.paint.uv=[(u*W-x)/w,(v*H-y)/h,du*W/w,dv*H/h];
      }
      this.crops.set(id,[x,y,w,h]);
    }
  }
  constructor(private dir:string,private assets:Record<string,MediaAsset>,private signal?:AbortSignal){}
  async get(ref:SampleRef,through=ref.displayID):Promise<Picture>{
    checkAbort(this.signal);
    const a=this.assets[ref.asset];
    if(!a||a.digest!==ref.assetDigest)fail("decode_identity","Sample references an unavailable asset.",{node:ref.asset},3);
    const plane=layout(a,ref.key);
    if(a.image)return readImage(a,plane);
    const id=ref.displayID,crop=this.crops.get(a.id);
    if(crop)plane.size=[crop[2],crop[3]];
    let cursor=this.cursors.get(a.id);
    if(cursor&&cursor.ids[cursor.at]!==id){
      if(cursor.pending)this.ahead-=planeBytes(plane);
      await cursor.frames.return(undefined);this.cursors.delete(a.id);cursor=undefined;
    }
    if(!cursor){
      const last=Math.min(a.video!.presentable-1,Math.max(id,through));
      const selected=this.selected.get(a.id);
      const ids=selected?selected.slice(selected.indexOf(id),selected.indexOf(id)+384):[id];
      for(let i=1;i<ids.length;i++)if(ids[i]>last||ids[i]-ids[i-1]>40){ids.length=i;break}
      const region=crop??[0,0,...plane.size],window=this.windows.get(a.id);
      const filter=crop?"crop="+[crop[2],crop[3],crop[0],crop[1]].join(":")+",":"";
      const frames=window&&region.every((x,i)=>x===window.crop[i])&&ids.every(x=>window.ids.includes(x))
        ?buffered(window,ids,planeBytes(plane)):readVideo(this.dir,a,ref,ids,plane,filter,this.signal);
      cursor={ids,at:0,frames};
      this.cursors.set(a.id,cursor);
    }
    {
      const {done,value:item}=await (cursor.pending??cursor.frames.next());
      if(cursor.pending){cursor.pending=undefined;this.ahead-=planeBytes(plane)}
      if(done)fail("decode_incomplete","A requested sample is missing.",{node:a.id,observed:id},4);
      cursor.at++;
      if(item.id===id){
        if(cursor.at===cursor.ids.length){await cursor.frames.next();this.cursors.delete(a.id)}
        else if(this.ahead+item.data.length<=24*1024*1024){
          // Drain the next PTS-checked frame while the current one is on
          // the GPU or blocked on encoder backpressure.
          this.ahead+=item.data.length;
          cursor.pending=cursor.frames.next();
          cursor.pending.catch(()=>{}); // propagated on consumption
        }
        return {plane,data:item.data};
      }
    }
    fail("decode_identity","Out-of-order frame.",{},4);
  }
  async close(){
    await Promise.all(Array.from(this.cursors.values(),c=>c.frames.return(undefined)));
    this.cursors.clear();
    this.ahead=0;
  }
}
