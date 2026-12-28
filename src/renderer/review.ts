import path from "node:path";
import sharp from "sharp";
import {contentTime,firstFrameAt,pieceLayout,shotOffsets,totalDuration} from "../math.js";
import {walkItems,type Project,type VideoItem} from "../schema.js";
import {run,probe} from "../media/ffprobe.js";
import {sampleSelection} from "../media/sampling.js";
import {splicePoints} from "./splice.js";

/** First displayed frame on the incoming side. Anchor retimes replace the
 * nominal edge. A continuous speed ramp is one shot even with many knots. */
export function cutFrames(p:Project) {
  const {fps}=p.stage;
  const n=Math.round(totalDuration(p)*fps/1000);
  const points=splicePoints(p);
  const frames=new Set<number>();
  const at=(ms:number)=>firstFrameAt(ms,fps);
  const add=(ms:number)=>{
    const point=points.find(k=>Math.abs(k.edge-ms)<.001);
    frames.add(at(point?.cut??ms));
  };
  for(const {cut} of points)frames.add(at(cut));
  for(const [i,off] of shotOffsets(p).entries()){
    if(i)add(off.start_ms);
    const shot=p.shots[i],clips:VideoItem[]=[];
    walkItems(shot.items,item=>{if(item.type==="video"&&!item.hidden)clips.push(item);});
    const display=(t:number)=>{
      if(!shot.speed_cuts?.length&&!shot.moves?.some(m=>m.prop==="time_scale")&&!shot.animate_on)return off.start_ms+t;
      let lo=0,hi=shot.duration_ms;
      for(let k=0;k<22;k++){
        const mid=(lo+hi)/2;
        if(contentTime(shot,mid,fps,{presets:p.easing_presets})<t)lo=mid;
        else hi=mid;
      }
      return off.start_ms+Math.round(hi);
    };
    for(const clip of clips){
      if(clips.some(c=>c!==clip&&Math.abs(c.end_ms-clip.start_ms)<.5))add(display(clip.start_ms));
      for(const {piece,index,start} of pieceLayout(clip)){
        if(!index||clip.start_ms+start>=clip.end_ms)continue;
        const prev=clip.pieces[index-1];
        if(prev.ramp&&piece.ramp&&Math.abs((prev.src_out_ms??0)-piece.src_in_ms)<1)continue;
        add(display(clip.start_ms+start));
      }
    }
    for(const cut of shot.camera.cuts??[])add(off.start_ms+cut.at_ms);
  }
  return [...frames].filter(f=>f>0&&f<n).sort((a,b)=>a-b);
}

/** Select by presentation index in one decoder pass. Contact sheets should
 * catch faults in the actual master, including a dropped frame at concat. */
export async function masterSamples(root:string,p:Project,src:string,frames:number[],width:number){
  const file=path.resolve(root,src),meta=await probe(file);
  if(!meta.fps||Math.abs(meta.fps-p.stage.fps)>.01)throw new Error("video_path must use the project frame rate");
  const n=Math.round(totalDuration(p)*p.stage.fps/1000);
  if(meta.video_frames&&meta.video_frames!==n)throw new Error("video_path duration differs from project");
  const idx=[...new Set(frames)].sort((a,b)=>a-b);
  const height=Math.round(width*p.stage.height/p.stage.width);
  const select=sampleSelection(idx);
  const size=width*height*3;
  const {stdout}=await run("ffmpeg",["-v","error","-threads","4","-i",file,"-an","-vf",
    `${select},scale=${width}:${height}:flags=lanczos,format=rgb24`,
    "-fps_mode","passthrough","-frames:v",String(idx.length),"-f","rawvideo","-"]);
  if(stdout.length!==idx.length*size)throw new Error("not all requested frames were decoded");
  const result=new Map<number,Buffer>();
  for(const [i,k] of idx.entries()){
    result.set(k,await sharp(stdout.subarray(i*size,(i+1)*size),{raw:{width,height,channels:3}}).png({compressionLevel:1}).toBuffer());
  }
  return result;
}
