// Map requested media samples onto their exact presentation times. Feed MP4
// access units in decode order, including reference frames before the trim.
import fs from "node:fs";
import {visualEntry} from "./iso.js";
import {sampleClock} from "./sampling.js";
import {probe} from "./ffprobe.js";
import type {FileServer} from "../renderer/browser.js";
import type {DecodeJob,FrameScene,NodeScene} from "../renderer/types.js";

function requests(frames:FrameScene[]){
  const refs=new Map<string,Map<string,number[]>>();
  for(const [i,scene] of frames.entries()){
    function visit(n:NodeScene){
      const url=n.at?.src;
      if(url?.startsWith("cue-frame://")){
        const key=url.slice(12,76)+"/"+url.split("/").at(-1);
        let entry=refs.get(key);
        if(!entry)refs.set(key,entry=new Map());
        let times=entry.get(url);
        if(!times)entry.set(url,times=[]);
        if(times.at(-1)!==i)times.push(i);
      }
      n.ch?.forEach(visit);
    }
    for(const s of scene.shots)for(const p of s.plates)p.nodes.forEach(visit);
  }
  // Intercut snippets, stacked duplicates and short echoes frequently ask
  // for the same GOP. Share their decode lane unless both clocks are far
  // apart on the same output frame (independent offsets in a split screen).
  const lanes:{key:string;times:Map<number,number>;entry:Map<string,number[]>}[]=[];
  for(const [id,entry] of refs){
    const key=id.slice(0,64);
    const times=new Map<number,number>();
    for(const [u,indices] of entry)for(const i of indices)times.set(i,parseInt(u.slice(77),10));
    const lane=lanes.find(l=>l.key===key&&[...times].every(([i,t])=>Math.abs((l.times.get(i)??t)-t)<155));
    if(!lane)lanes.push({key,times,entry});
    else{
      for(const [i,t] of times)if(!lane.times.has(i))lane.times.set(i,t);
      for(const [u,indices] of entry)lane.entry.set(u,indices);
    }
  }
  return lanes;
}
export async function decodeJobs(files:FileServer,frames:FrameScene[],sources:Map<string,string>,maxDim:number){
  const result:DecodeJob[]=[];
  for(const {key,entry} of requests(frames)){
    const file=sources.get(key);
    if(!file)throw new Error("unknown media reference "+key);
    const info=await probe(file);
    const {packets,s,order,nearest,seek}=await sampleClock(file);
    const native=new Map<number,Array<{url:string;first:number;last:number}>>();
    for(const [url,indices] of entry){
      const ms=parseInt(url.slice(77),10);
      const i=nearest(ms);
      let uses=native.get(i);
      if(!uses)native.set(i,uses=[]);
      uses.push({url,first:indices[0],last:indices.at(-1)!});
    }
    let config:DecodeJob["config"];
    const rotation=(s.side_data_list as {rotation:number}[]|undefined)?.find(s=>s.rotation)?.rotation??0;
    if(!process.env.CUE_NO_HWDEC&&s.codec_name==="h264"&&s.pix_fmt==="yuv420p"&&/\.(mp4|mov|m4v)$/i.test(file)){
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
    const fps=info.fps||30;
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
      const scale=Math.min(1,maxDim/Math.max(info.width!,info.height!));
      const width=Math.max(2,Math.round(info.width!*scale/2)*2),height=Math.max(2,Math.round(info.height!*scale/2)*2);
      const alpha=/^(yuva|gbrap|rgba|bgra|argb|abgr|ya|ayuv)/.test(info.pix_fmt??"");
      // Preserve straight alpha for camera overlays. Opaque sources can be
      // uploaded as planar samples at 3/8 the cost of full RGBA.
      const format=alpha?"RGBA":"I420";
      const matrix=alpha?"":":out_color_matrix=bt709:out_range=tv";
      // Skip unwanted native samples before scaling or passing pixels over
      // the pipe. This halves traffic for a 60 Hz overlay on a 30 Hz stage.
      const select=samples.length===last-first+1?"":`select='${samples.map(i=>`eq(n,${i-first})`).join("+")}',`;
      const filter=`${select}scale=${width}:${height}:flags=bicubic${matrix},format=${alpha?"rgba":"yuv420p"}`;
      const ff=["-v","error","-threads","4","-ss",seek(first),"-i",file,"-an","-sn",
        "-filter_threads","3","-vf",filter,"-fps_mode","passthrough",
        "-frames:v",String(samples.length),"-f","rawvideo","pipe:1"];
      result.push({key,url:files.url(file),config,offset,units,uses,
        raw:files.mediaStream(ff),format,first,last,width,height});
    }
  }
  return result;
}
