// Map requested media samples onto their exact presentation times. Feed MP4
// access units in decode order, including reference frames before the trim.
import fs from "node:fs";
import {visualEntry} from "./iso.js";
import {sampleClock,sampleSelection} from "./sampling.js";
import {parseRate} from "./ffprobe.js";
import type {FileServer} from "../renderer/browser.js";
import type {DecodeJob} from "../renderer/types.js";
import type {Command,Rect} from "../renderer/direct.js";
export type Samples=Command["samples"][];

// Keep the visible source pixels before FFmpeg scales a wide source for a
// narrow viewport. Align to chroma pairs and retain a filtering apron.
export function sourceWindow(visible:Rect,w:number,h:number){
  const [l,t,r,b]=visible;
  if(!visible.every(Number.isFinite)||w%2||h%2)return;
  const left=Math.max(0,2*Math.floor(l*w/2)-4),top=Math.max(0,2*Math.floor(t*h/2)-4);
  const width=Math.min(w,2*Math.ceil(r*w/2)+4)-left,height=Math.min(h,2*Math.ceil(b*h/2)+4)-top;
  if(width<=0||height<=0||width===w&&height===h)return;
  const crop:Rect=[left/w,top/h,width/w,height/h];
  return {crop,width,height,filter:`crop=${width}:${height}:${left}:${top},`};
}
export function apertures(frames:Samples,maxDim:number){
  const map=new Map<string,{size:number;bounds:Rect}>();
  for(const scene of frames)for(const {url,size,visible} of scene){
    // Live and frozen exposures never share a decoder. In particular a
    // moving insert must not recrop a held print at a chunk boundary.
    const source=url.slice(12,76)+(url.includes("/hold:")?"/hold":""),[l,t,r,b]=visible??[0,0,1,1];
    const region=map.get(source)??{size:0,bounds:[1,1,0,0] as Rect};
    const a=region.bounds;
    a[0]=Math.min(l,a[0]);a[1]=Math.min(t,a[1]);
    a[2]=Math.max(r,a[2]);a[3]=Math.max(b,a[3]);
    region.size=Math.max(region.size,Math.min(maxDim,Math.ceil((size||Infinity)/64)*64));
    map.set(source,region);
  }
  return map;
}
function requests(frames:Samples){
  const refs=new Map<string,Map<string,number[]>>();
  for(const [i,scene] of frames.entries()){
    for(const {url} of scene){
      const key=url.slice(12,76)+"/"+url.split("/").at(-1);
      let entry=refs.get(key);
      if(!entry)refs.set(key,entry=new Map());
      let times=entry.get(url);
      if(!times)entry.set(url,times=[]);
      if(times.at(-1)!==i)times.push(i);
    }
  }
  // Intercut snippets, stacked duplicates and short echoes frequently ask
  // for the same GOP. Share their decode lane unless both clocks are far
  // apart on the same output frame (independent offsets in a split screen).
  const lanes:{key:string;hold:boolean;times:Map<number,number>;entry:Map<string,number[]>}[]=[];
  for(const [id,entry] of refs){
    const key=id.slice(0,64),hold=id.startsWith("hold:",65);
    const times=new Map<number,number>();
    for(const [u,indices] of entry)for(const i of indices)times.set(i,parseInt(u.slice(77),10));
    const lane=lanes.find(l=>l.key===key&&l.hold===hold&&[...times].every(([i,t])=>Math.abs((l.times.get(i)??t)-t)<155));
    if(!lane)lanes.push({key,hold,times,entry});
    else{
      for(const [i,t] of times)if(!lane.times.has(i))lane.times.set(i,t);
      for(const [u,indices] of entry)lane.entry.set(u,indices);
    }
  }
  return lanes;
}
export type SourceJob=Omit<DecodeJob,"raw">&{range:{args:string[];bytes:number;plate?:string}};
export async function decodeJobs(files:FileServer,frames:Samples,sources:Map<string,string>,maxDim:number){
  const result:SourceJob[]=[];
  const regions=apertures(frames,maxDim);
  for(const {key,entry,hold} of requests(frames)){
    const {size:limit,bounds}=regions.get(hold?key+"/hold":key)!;
    const file=sources.get(key);
    if(!file)throw new Error("unknown media reference "+key);
    const {packets,s,order,nearest,seek,rotation,w:displayW,h:displayH}=await sampleClock(file);
    const native=new Map<number,Array<{url:string;first:number;last:number}>>();
    for(const [url,indices] of entry){
      const ms=parseInt(url.slice(77),10);
      const i=nearest(ms);
      let uses=native.get(i);
      if(!uses)native.set(i,uses=[]);
      uses.push({url,first:indices[0],last:indices.at(-1)!});
    }
    let config:DecodeJob["config"];
    if(!hold&&!process.env.CUE_NO_HWDEC&&s.codec_name==="h264"&&s.pix_fmt==="yuv420p"&&/\.(mp4|mov|m4v)$/i.test(file)){
      const fd=fs.openSync(file,"r");
      try{
        const {description}=visualEntry(fd);
        config={codec:"avc1."+description.subarray(1,4).toString("hex"),description:description.toString("base64"),
          width:Number(s.width),height:Number(s.height),rotation};
      }finally{fs.closeSync(fd);}
    }
    // Use bounded windows. Far-apart trims of one source never cause
    // decoding the unused minutes in between them.
    const idx=[...native.keys()].sort((a,b)=>a-b);
    const fps=parseRate(String(s.avg_frame_rate))||30;
    for(let a=0,b;a<idx.length;a=b){
      b=a+1;
      while(b<idx.length&&idx[b]-idx[b-1]<fps*.65)b++;
      const samples=idx.slice(a,b);
      const first=samples[0],last=samples.at(-1)!;
      const uses=samples.flatMap(i=>native.get(i)!.map(use=>({...use,index:i})));
      let start=Math.min(...samples.map(i=>order[i].i)),end=Math.max(...samples.map(i=>order[i].i))+1;
      while(start>0&&!packets[start].flags.includes("K"))start--;
      const chunk=packets.slice(start,end);
      const offset=Number(chunk[0].pos);
      const times=new Map(order.slice(Math.max(0,first-1),last+1).map((x,j)=>[x.i,j+Math.max(0,first-1)]));
      const units=chunk.map((p,i)=>({offset:Number(p.pos)-offset,size:Number(p.size),key:p.flags.includes("K"),
        index:times.get(start+i)??(-i-1),pts:p.pts}));
      // FFmpeg is also the fallback for formats the platform decoder rejects
      // (e.g. 4:2:2 HEVC and ProRes 4444). Preserve straight alpha on import.
      const alpha=/^(yuva|gbrap|rgba|bgra|argb|abgr|ya|ayuv)/.test(String(s.pix_fmt));
      const area=sourceWindow(bounds,displayW,displayH);
      const w=area?.width??displayW,h=area?.height??displayH;
      // A held exposure has one sampling density even when a camera move
      // magnifies it in the following chunk. Never refilter it at the seam.
      const scale=Math.min(1,(hold?maxDim:limit)/Math.max(w,h));
      const width=Math.max(2,Math.round(w*scale/2)*2),height=Math.max(2,Math.round(h*scale/2)*2);
      // Preserve straight alpha for camera overlays. Opaque sources can be
      // uploaded as planar samples at 3/8 the cost of full RGBA.
      const format=alpha?"RGBA":"I420";
      const matrix=alpha?"":":out_color_matrix=bt709:out_range=tv";
      // Skip unwanted native samples before scaling or passing pixels over
      // the pipe. This halves traffic for a 60 Hz overlay on a 30 Hz stage.
      const select=samples.length===last-first+1?"":sampleSelection(samples,first)+",";
      const filter=`${select}${area?.filter??""}scale=${width}:${height}:flags=bicubic${matrix},format=${alpha?"rgba":"yuv420p"}`;
      const ff=["-v","error","-threads",s.codec_name==="hevc"?"6":"4","-ss",seek(first),"-i",file,"-an","-sn",
        "-filter_threads","3","-vf",filter,"-fps_mode","passthrough",
        "-frames:v",String(samples.length),"-f","rawvideo","pipe:1"];
      const range={args:ff,bytes:width*height*(alpha?4:1.5)*samples.length,
        plate:hold&&first===last?JSON.stringify([key,first,filter]):undefined};
      result.push({key,url:files.url(file)+"?v="+key,config,offset,units,uses,
        format,first,last,width,height,range,crop:area?.crop});
    }
  }
  return result;
}
