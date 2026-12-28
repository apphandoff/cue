import {createHash} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {parseColor} from "../color.js";
import {videoSourceAt} from "../math.js";
import type {Isolation,Item} from "../schema.js";
import {cueDir,ensureDir} from "../store.js";
import {run} from "./ffprobe.js";

/** Match the matte shader's display-referred thresholds. This only rejects
 * degenerate source coverage. It deliberately doesn't score edge quality. */
function coverage(buf:Buffer,c:Isolation){
  const key=parseColor(c.key_color??"#00ff00");
  const ky=key[0]*.2126+key[1]*.7152+key[2]*.0722;
  const thresh=c.threshold??(c.mode==="white_bg_key"?.602:c.mode==="black_bg_key"?.1:c.mode==="luma_key"?.45:.22);
  const d=Math.max(.0001,c.softness);
  let total=0;
  for(let i=0;i<buf.length;i+=4){
    const r=buf[i]/255,g=buf[i+1]/255,b=buf[i+2]/255;
    const lo=Math.min(r,g,b),hi=Math.max(r,g,b),y=.2126*r+.7152*g+.0722*b;
    const x=c.mode==="white_bg_key"?lo-.45*(hi-lo):c.mode==="black_bg_key"?hi:
      c.mode==="luma_key"?y:Math.hypot(r-y-key[0]+ky,g-y-key[1]+ky,b-y-key[2]+ky);
    const u=Math.min(1,Math.max(0,(x-thresh+d)/(2*d)));
    const v=u*u*(3-2*u);
    total+=((c.mode==="white_bg_key")!==c.invert?1-v:v)*(buf[i+3]/255);
  }
  return total*4/buf.length;
}

export async function sampleKey(root:string,file:string,stamp:string,it:Extract<Item,{type:"image"|"video"}>){
  const c=it.cutout!;
  const offsets=it.type==="image"?[0]:[.1,.5,.9].map(f=>{
    const range=c.time_range;
    if(range)return Math.round((range[0]+f*(range[1]-range[0]))*1000);
    return Math.round(videoSourceAt(it,it.start_ms+f*(it.end_ms-it.start_ms)).src_ms);
  });
  const samples=[];
  for(const ms of new Set(offsets)){
    const hash=createHash("sha256").update(JSON.stringify([file,stamp,ms])).digest("hex");
    const dst=path.join(ensureDir(cueDir(root,"cache","key-samples")),hash+".rgba");
    if(!fs.existsSync(dst)){
      const {stdout}=await run("ffmpeg",["-v","error","-threads","2",...(ms?["-ss",String(ms/1000)]:[]),"-i",file,
        "-an","-frames:v","1","-vf","scale=128:96:flags=area,format=rgba","-f","rawvideo","-"]);
      if(stdout.length!==128*96*4)throw new Error("empty key sample at "+ms+"ms");
      fs.writeFileSync(dst,stdout);
    }
    samples.push(coverage(fs.readFileSync(dst),c));
  }
  return samples;
}
