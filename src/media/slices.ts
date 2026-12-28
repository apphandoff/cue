import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {z} from "zod";
import type {Project} from "../schema.js";
import {ensureDir,cueDir} from "../store.js";
import {renderGlobalPng} from "../renderer/filmstrip.js";
import {exportVideo,verifyVideo} from "./export.js";
import {set709,tag709,vui709} from "./integrity.js";
import {run} from "./ffprobe.js";
import {totalDuration} from "../math.js";

export const sliceInput=z.strictObject({
  project:z.string().optional(),output_dir:z.string(),prefix:z.string().regex(/^[\w-]+$/).default("panel"),
  count:z.number().int().min(2).max(32),format:z.enum(["png","mp4"]).default("png"),
  time_ms:z.number().int().nonnegative().optional(),crf:z.number().int().min(0).max(51).optional(),
});

/** One panoramic projection for every panel. Half-open, integer crops preserve
 * identical framing, including spatial effects and texture phase at the seam. */
export async function exportSlices(root:string,p:Project,a:z.infer<typeof sliceInput>){
  const dir=ensureDir(path.resolve(root,a.output_dir));
  const width=p.stage.width/a.count,height=p.stage.height;
  if(!Number.isInteger(width))throw new Error("canvas width must divide evenly by panel count");
  const panels=Array.from({length:a.count},(_,i)=>({
    path:path.join(dir,`${a.prefix}-${String(i+1).padStart(2,"0")}.${a.format}`),x:i*width,width,height,
  }));
  if(a.format==="png"){
    if(a.crf!==undefined)throw new Error("crf applies to MP4 slices");
    if((a.time_ms??0)>=totalDuration(p))throw new Error("time_ms outside timeline");
    const image=sharp(await renderGlobalPng(root,p,a.time_ms??0));
    await Promise.all(panels.map(panel=>image.clone().extract({left:panel.x,top:0,width,height}).png().toFile(panel.path)));
    return {panels};
  }
  if(a.time_ms!==undefined)throw new Error("time_ms selects a single PNG frame");
  if(width%2||height%2)throw new Error("each YUV 4:2:0 panel must have even dimensions");
  const file=path.join(ensureDir(cueDir(root,"cache","panorama")),`${process.pid}-${Date.now()}.mp4`);
  try {
    const master=await exportVideo(root,p,{output_path:file,quality:"final",codec:"h264",crf:8});
    const flags=[...tag709,"-bsf:v",vui709("h264"),"-movflags","+faststart+write_colr"];
    await run("ffmpeg",["-v","error","-y","-i",file,...panels.flatMap(panel=>[
      "-map","0:v:0","-map","0:a?","-vf",`crop=${width}:${height}:${panel.x}:0,${set709}`,
      "-c:v","libx264","-bf","0","-preset","veryfast","-crf",String(a.crf??16),"-threads","2",
      "-c:a","copy",...flags,panel.path,
    ])]);
    const verify=await Promise.all(panels.map(panel=>verifyVideo(panel.path,{width,height,fps:master.fps,duration_ms:master.duration_ms,
      needs_audio:master.has_audio,vcodec:"h264",pix:"yuv420p",...(master.has_audio?{lufs:p.loudness_master?.target_lufs??-14,peak:p.loudness_master?.true_peak_dbtp??-1}:{})})));
    if(verify.some(v=>!v.ok))throw new Error(verify.flatMap(v=>v.errors).join("; "));
    return {panels,verify,render_fps:master.render_fps};
  }finally{fs.rmSync(file,{force:true});}
}
