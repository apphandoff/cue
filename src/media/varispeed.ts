import {createHash} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {cueDir,ensureDir} from "../store.js";
import {fileStamp} from "../file-identity.js";
import {run} from "./ffprobe.js";

export interface WarpSegment { duration:number; from:number; to:number }

/** Read just one contiguous run. Interpolate the *same* source boundary times
 * as the picture, with an antialiasing kernel that widens on acceleration.
 * No per-video-frame atempo resets, crossfades, holes or rounded sample drift. */
export function resampleRamp(pcm:Float32Array, baseMs:number, segments:WarpSegment[]) {
  const length=Math.round(segments.reduce((d,x)=>d+x.duration,0)*48);
  const output=new Float32Array(2*length);
  let pos=0;
  for(const segment of segments) {
    const end=pos+segment.duration*48;
    const rate=(segment.to-segment.from)/segment.duration;
    const cutoff=Math.min(1,1/Math.abs(rate)),radius=4/cutoff;
    for(let i=Math.round(pos);i<Math.round(end);i++){
      const at=(segment.from-baseMs)*48+(i-pos+.5)*rate-.5;
      let weight=0,L=0,R=0;
      for(let j=Math.max(0,Math.ceil(at-radius));j<=Math.min(Math.floor(at+radius),pcm.length/2-1);j++){
        const x=Math.PI*(j-at)*cutoff;
        const w=Math.abs(x)<1e-6?1:Math.sin(x)*Math.sin(x/4)*4/(x*x);
        weight+=w;L+=pcm[j*2]*w;R+=pcm[j*2+1]*w;
      }
      if(weight>.0001){output[i*2]=L/weight;output[i*2+1]=R/weight;}
    }
    pos=end;
  }
  return output;
}
export async function renderRamp(root:string,file:string,segments:WarpSegment[]) {
  const id=createHash("sha256").update(JSON.stringify([file,fileStamp(file),segments])).digest("hex");
  const dst=path.join(ensureDir(cueDir(root,"cache","audio")),id+".f32");
  if(!fs.existsSync(dst)){
    const points=segments.flatMap(s=>[s.from,s.to]);
    const a=Math.min(...points),b=Math.max(...points);
    const {stdout}=await run("ffmpeg",["-v","error","-ss",String(a/1000),"-t",String((b-a)/1000),"-i",file,
      "-vn","-ac","2","-ar","48000","-f","f32le","-"]);
    const pcm=new Float32Array(stdout.buffer.slice(stdout.byteOffset,stdout.byteOffset+stdout.byteLength));
    fs.writeFileSync(dst,resampleRamp(pcm,a,segments));
  }
  return dst;
}
