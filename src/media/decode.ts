import {spawn} from "node:child_process";
import {once} from "node:events";
import sharp from "sharp";
import {checkAbort,fail} from "../errors.js";
import {value} from "../clock.js";
import {getIndex,instant,requireColor,type MediaAsset,type SampleRef} from "./index.js";
import type {PlaneInfo} from "../renderer/plan.js";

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
async function* readVideo(dir:string,asset:MediaAsset,first:SampleRef,last:number,signal?:AbortSignal):AsyncGenerator<{id:number;data:Buffer}> {
  const v=asset.video!,index=getIndex(dir,v),plane=layout(asset,first.key);
  const initial=index.frames[first.displayID],final=index.frames[last];
  if(!initial||initial.pts!==first.pts||!final)fail("decode_identity","Source index changed.",{node:asset.id},3);
  const seek=Math.max(0,value(instant(v,initial.pts-v.startPTS))-.01);
  const args=["-nostdin","-hide_banner","-nostats","-v","info","-xerror","-copyts","-threads","4","-noautorotate",
    ...(seek>0?["-ss",seek.toFixed(6)]:[]),"-i",asset.path,"-map","0:"+v.index,"-an","-sn","-dn",
    "-vf","select='between(pts,"+initial.pts+","+final.pts+")',showinfo=checksum=0","-fps_mode","passthrough",
    "-frames:v",String(last-first.displayID+1),"-pix_fmt",v.pixFmt,"-threads:v","1","-f","rawvideo","pipe:1"];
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
  let data=Buffer.allocUnsafe(bytes),at=0,id=first.displayID;
  try{
    for await (const part of proc.stdout){
      checkAbort(signal);
      for(let off=0;off<part.length;){
        const n=Math.min(bytes-at,part.length-off);
        part.copy(data,at,off,off+n);off+=n;at+=n;
        if(at<bytes)continue;
        while(!pts.length&&!ended)await new Promise<void>(r=>{wake=r});
        const observed=pts.shift(),expected=index.frames[id]?.pts;
        if(observed!==expected||id>last)fail("decode_identity","The decoder returned a different presentation.",{
          node:asset.id,observed:{displayID:id,pts:observed},required:{pts:expected,timeBase:v.timeBase}},4);
        yield {id:id++,data};
        at=0;data=Buffer.allocUnsafe(bytes);
      }
    }
    const code=await complete;
    checkAbort(signal);
    if(code!==0||at||id!==last+1)fail("decode_incomplete","The decoder stopped before the end of the sample window.",{
      node:asset.id,observed:{code,id,stderr:stderr.slice(-500)},required:last+1},4);
  }finally{
    if(!ended)proc.kill();
    await complete;
  }
}
type Frames=ReturnType<typeof readVideo>;
type Cursor={next:number;last:number;frames:Frames;pending?:ReturnType<Frames["next"]>};
/** A bounded cursor per access pattern. Repeated samples are retained by the GPU until their last draw. */
export class Decoder {
  private readonly cursors=new Map<string,Cursor>();
  private ahead=0;
  constructor(private dir:string,private assets:Record<string,MediaAsset>,private signal?:AbortSignal){}
  async get(ref:SampleRef,through=ref.displayID):Promise<Picture>{
    checkAbort(this.signal);
    const a=this.assets[ref.asset];
    if(!a||a.digest!==ref.assetDigest)fail("decode_identity","Sample references an unavailable asset.",{node:ref.asset},3);
    const plane=layout(a,ref.key);
    if(a.image)return readImage(a,plane);
    const id=ref.displayID;
    let cursor=this.cursors.get(a.id);
    if(cursor&&(id<cursor.next||id>cursor.last||id-cursor.next>40)){
      if(cursor.pending)this.ahead-=planeBytes(plane);
      await cursor.frames.return(undefined);this.cursors.delete(a.id);cursor=undefined;
    }
    if(!cursor){
      const last=Math.min(a.video!.presentable-1,Math.max(id,through));
      cursor={next:id,last,frames:readVideo(this.dir,a,ref,last,this.signal)};
      this.cursors.set(a.id,cursor);
    }
    while(cursor.next<=id){
      const {done,value:item}=await (cursor.pending??cursor.frames.next());
      if(cursor.pending){cursor.pending=undefined;this.ahead-=planeBytes(plane)}
      if(done)fail("decode_incomplete","A requested sample is missing.",{node:a.id,observed:id},4);
      cursor.next++;
      if(item.id===id){
        if(id===cursor.last){await cursor.frames.next();this.cursors.delete(a.id)}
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
