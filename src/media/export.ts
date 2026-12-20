// Content-addressed GOPs, direct WebCodecs encode or deep FFmpeg pipe,
// then a stream-copy mux and mandatory verification of the final bytes.
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {evaluateProject} from "../tokens.js";
import {totalDuration} from "../math.js";
import type {Project} from "../schema.js";
import {cueDir,ensureDir} from "../store.js";
import {Renderer,type Stage} from "../renderer/browser.js";
import type {EncoderSettings} from "../renderer/types.js";
import {collectAudio,measureLoudness} from "./audio.js";
import {decodeJobs,type SourceJob} from "./decode.js";
import {sampleClock} from "./sampling.js";
import {audioCache,Fingerprints,planSegments,publish,resolveFrames,type Plan,type Segment} from "./chunks.js";
import {prepareRanges} from "./range-stream.js";
import {colorTagAndPtsCheck,packetReport,set709,tag709,vui709} from "./integrity.js";
import { run } from "./ffprobe.js";

export const CODECS = ["mp4", "prores-422-hq", "prores-4444", "dnxhr-hqx", "hevc-10bit", "h264-10bit", "vp9-10bit","h264","h265","prores","alpha_webm"] as const;
export type Codec = (typeof CODECS)[number];

interface CodecSpec { ext: string; deep: boolean; alpha: boolean; v: (q: "draft" | "final") => string[]; audio: "aac" | "pcm" | "opus"; vcodec: string; pix: string; /** pix_fmt ffprobe reports when it differs from the encode format */ probe_pix?: string }
const formats: Record<Exclude<Codec,"h264"|"prores">, CodecSpec> = {
  "h265":{ext:".mp4",deep:false,alpha:false,audio:"aac",vcodec:"hevc",pix:"yuv420p",v:q=>["-c:v","libx265","-pix_fmt","yuv420p","-tag:v","hvc1","-preset",q==="final"?"fast":"ultrafast","-crf","19","-x265-params","bframes=0:log-level=error:pools=2"]},
  "alpha_webm":{ext:".webm",deep:true,alpha:true,audio:"opus",vcodec:"vp9",pix:"yuva420p",probe_pix:"yuv420p",v:()=>["-c:v","libvpx-vp9","-pix_fmt","yuva420p","-auto-alt-ref","0","-b:v","0","-crf","18","-deadline","good","-cpu-used","5","-row-mt","1","-threads","2"]},
  "mp4": { ext: ".mp4", deep: false, alpha: false, audio: "aac", vcodec: "h264", pix: "yuv420p", v: (q) => ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "high", ...(q === "final" ? ["-preset", "medium", "-crf", "17"] : ["-preset", "ultrafast", "-crf", "28"]), "-threads", "2"] },
  "prores-422-hq": { ext: ".mov", deep: true, alpha: false, audio: "pcm", vcodec: "prores", pix: "yuv422p10le", v: () => ["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", "-vendor", "apl0"] },
  "prores-4444": { ext: ".mov", deep: true, alpha: true, audio: "pcm", vcodec: "prores", pix: "yuva444p10le", probe_pix: "yuva444p12le", v: () => ["-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16", "-vendor", "apl0"] },
  "dnxhr-hqx": { ext: ".mov", deep: true, alpha: false, audio: "pcm", vcodec: "dnxhd", pix: "yuv422p10le", v: () => ["-c:v", "dnxhd", "-profile:v", "dnxhr_hqx", "-pix_fmt", "yuv422p10le"] },
  "hevc-10bit": { ext: ".mp4", deep: true, alpha: false, audio: "aac", vcodec: "hevc", pix: "yuv420p10le", v: (q) => ["-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1", "-preset", q === "final" ? "fast" : "ultrafast", "-crf", "18", "-x265-params", "log-level=error:pools=2"] },
  "h264-10bit": { ext: ".mp4", deep: true, alpha: false, audio: "aac", vcodec: "h264", pix: "yuv420p10le", v: (q) => ["-c:v", "libx264", "-pix_fmt", "yuv420p10le", "-profile:v", "high10", "-preset", q === "final" ? "medium" : "ultrafast", "-crf", "17", "-threads", "2"] },
  "vp9-10bit": { ext: ".webm", deep: true, alpha: false, audio: "opus", vcodec: "vp9", pix: "yuv420p10le", v: () => ["-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p10le", "-profile:v", "2", "-b:v", "0", "-crf", "24", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-threads", "2"] },
};

export const CODEC_SPECS:Record<Codec,CodecSpec>={...formats,h264:formats.mp4,prores:formats["prores-422-hq"]};
export interface ExportArgs { output_path: string; refresh_cache?:boolean; crf?:number; hardware_accel?:boolean; faststart?:boolean; audio_bitrate?:string; start_ms?:number; end_ms?:number; quality?: "draft" | "final"; codec?: Codec; normalize_audio?: boolean; workers?: number; progress?: (done: number, total: number) => void }

export function outputSize(project: Project, quality: "draft" | "final") {
  const { width: W, height: H } = project.stage;
  if (quality === "final" || Math.min(W, H) <= 720) return { width: W, height: H };
  const s = 720 / Math.min(W, H);
  const even = (n: number) => Math.max(2, Math.round((n * s) / 2) * 2);
  return { width: even(W), height: even(H) };
}

export function workerCount(req?: number): number {
  if (req) return Math.max(1, Math.min(8, req));
  const env = Number(process.env.CUE_WORKERS);
  if (env > 0) return Math.min(8, env);
  return Math.max(2, Math.min(6, Math.floor(os.cpus().length / 2)));
}

type Quality="draft"|"final";
type Size={width:number;height:number};
async function encodeSegment(r:Renderer,st:Stage,plan:Plan,segment:Segment,inputs:SourceJob[],spec:CodecSpec,quality:Quality,
  size:Size,fps:number,out:string,opts:ExportArgs,hardware?:EncoderSettings){
  const started=performance.now();
  const frames=resolveFrames(segment,plan.assets);
  const jobs=inputs.map(({range,...job})=>({...job,raw:r.files.mediaStream(range)}));
  const raw=spec.deep?(spec.alpha?64:48):8;
  const url=r.files.serve("/batch/"+crypto.randomUUID(),JSON.stringify({frames,jobs,pre:segment.pre,raw,size}),"application/json");
  const staged=performance.now();
  try{
    const hevc=spec.vcodec==="hevc";
    const es=out.endsWith(".h264")?out:out+"."+spec.vcodec;
    if(hardware&&await st.encStart(hardware,es)){
      const opened=performance.now();
      let stats;
      let count=0;
      let drained=0;
      try{stats=await st.batch(url,true);}finally{drained=performance.now();count=await st.encEnd();}
      Object.assign(stats,{stage_ms:staged-started,encoder_open_ms:opened-staged,
        batch_ms:drained-opened,drain_ms:performance.now()-drained});
      if(count!==segment.count)throw new Error(`encoder produced ${count} of ${segment.count} frames`);
      if(es!==out)await run("ffmpeg",["-v","error","-y","-fflags","+genpts","-r",String(fps),"-f",spec.vcodec,"-i",es,
        "-c:v","copy",...(hevc?["-tag:v","hvc1"]:[]),...vui709(spec.vcodec),...tag709,"-movflags","+write_colr","-an",out]);
      return {encoder:"webcodecs",stats};
    }
    if(hardware&&(size.width!==st.w||size.height!==st.h))await st.prepare([],{width:st.w,height:st.h});
    const stats=await encodePipe(st,url,segment.count,spec,quality,size,fps,out,opts);
    return {encoder:opts.hardware_accel?"nvenc":"ffmpeg",stats};
  }finally{
    r.files.release(url);
    for(const j of jobs)r.files.release(j.raw);
  }
}

async function encodePipe(st:Stage,url:string,count:number,spec:CodecSpec,quality:Quality,
  size:Size,fps:number,out:string,opts:ExportArgs){
  const W=size.width,H=size.height;
  const input = spec.deep
    ? ["-f", "rawvideo", "-pix_fmt", spec.alpha ? "rgba64le" : "rgb48le", "-s", `${W}x${H}`, "-framerate", String(fps), "-i", "pipe:0"]
    : ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${W}x${H}`, "-framerate", String(fps), "-i", "pipe:0"];
  // RGB → Y'CbCr with the BT.709 matrix in studio range (swscale defaults to BT.601 otherwise)
  const yuv = spec.pix.startsWith("yuv");
  const sc = yuv ? "out_color_matrix=bt709:out_range=tv" : "";
  const vf = [sc ? `scale=${sc}` : "", `format=${spec.pix}`,set709].filter(Boolean).join(",");
  const scale = ["-vf", vf];
  let settings=spec.v(quality);
  if(opts.crf!==undefined&&settings.includes("-crf"))settings[settings.indexOf("-crf")+1]=String(opts.crf);
  if(opts.hardware_accel) {
    const hevc=spec.vcodec==="hevc";
    settings=["-c:v",hevc?"hevc_nvenc":"h264_nvenc","-preset","p4","-rc","constqp","-qp",String(opts.crf??(quality==="final"?17:26)),...(hevc?["-tag:v","hvc1"]:[])];
  }
  if(["hevc","h264"].includes(spec.vcodec)){
    settings.push("-bf","0",...vui709(spec.vcodec));
    if(!out.endsWith(".h264"))settings.push("-movflags","+write_colr");
  }
  const args = ["-hide_banner", "-loglevel", "error", "-y", ...input, ...scale, ...settings, ...tag709, "-r", String(fps), "-an", out];
  const ff = spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"] });
  let err = "";
  ff.stderr.on("data", (d: Buffer) => { err += d.toString(); });
  const done = new Promise<number>((res, rej) => { ff.on("error", rej); ff.on("close", (c) => res(c ?? -1)); });
  const write = (buf: Buffer) => new Promise<void>((res, rej) => {
    if (ff.stdin.destroyed) return rej(new Error(`ffmpeg closed its input: ${err.trim().slice(-400)}`));
    ff.stdin.write(buf, (e) => (e ? rej(e) : res()));
  });
  ff.stdin.on("error",()=>{}); // surfaced by write or process exit below
  const batch=st.batch(url,false);
  const pipe=async()=>{
    for(let i=0;i<count;i++)await write(await st.nextSink());
  };
  try{
    const [stats]=await Promise.all([batch,pipe()]);
    ff.stdin.end();
    const code=await done;
    if(code!==0)throw new Error(`FFmpeg chunk encode failed (${code}): ${err.trim().slice(-500)}`);
    return stats;
  }catch(e){
    ff.stdin.destroy();
    ff.kill();
    await done.catch(()=>{});
    throw e;
  }
}

export interface VerifyResult { decoded_frames:number; integrity?:Awaited<ReturnType<typeof colorTagAndPtsCheck>>; ok: boolean; width: number; height: number; fps: number; duration_ms: number; frames: number; video_codec: string; pix_fmt: string; audio_codec: string | null; audio_sample_rate: number | null; audio_channels: number | null; loudness?: { lufs: number; true_peak_db: number; lra: number }; errors: string[] }

export async function verifyVideo(file: string, expect: { width: number; height: number; fps: number; duration_ms: number; needs_audio: boolean; vcodec?: string; acodec?: string; pix?: string; lufs?: number;peak?:number }): Promise<VerifyResult> {
  const [j,meter]=await Promise.all([packetReport(file,true),expect.needs_audio&&expect.lufs!==undefined?measureLoudness(file):undefined]);
  const v = j.streams.find((s) => s.codec_type === "video");
  const a = j.streams.find((s) => s.codec_type === "audio");
  const errors: string[] = [];
  if (!v) errors.push("no video stream");
  const [n, d] = String(v?.r_frame_rate ?? "0/1").split("/").map(Number);
  const fps = d ? n / d : 0;
  const frames = j.packets.filter(p=>p.stream_index===v?.index).length;
  if (v&&Number(v.nb_read_frames)!==frames) errors.push("decoded "+v.nb_read_frames+" frames for "+frames+" access units");
  const vdur = frames && fps ? (frames / fps) * 1000 : Number(v?.duration ?? j.format.duration ?? 0) * 1000;
  const res = {
    decoded_frames:Number(v?.nb_read_frames??0),width: Number(v?.width ?? 0), height: Number(v?.height ?? 0), fps, frames, duration_ms: Math.round(vdur), pix_fmt: String(v?.pix_fmt ?? ""),
    video_codec: String(v?.codec_name ?? ""), audio_codec: a ? String(a.codec_name) : null,
    audio_sample_rate: a ? Number(a.sample_rate) : null, audio_channels: a ? Number(a.channels) : null,
  };
  if (res.width !== expect.width || res.height !== expect.height) errors.push(`resolution ${res.width}×${res.height} != expected ${expect.width}×${expect.height}`);
  if (Math.abs(fps - expect.fps) > 0.01) errors.push(`fps ${fps} != expected ${expect.fps}`);
  const frameMs = 1000 / expect.fps;
  if (Math.abs(vdur - expect.duration_ms) > frameMs + 0.5) errors.push(`duration ${vdur.toFixed(1)}ms not within ±1 frame of ${expect.duration_ms}ms`);
  if (expect.vcodec && res.video_codec !== expect.vcodec) errors.push(`video codec ${res.video_codec} != ${expect.vcodec}`);
  if (expect.pix && res.pix_fmt !== expect.pix) errors.push(`pix_fmt ${res.pix_fmt} != ${expect.pix}`);
  if (expect.needs_audio) {
    const want = expect.acodec ?? "aac";
    if (!a || !String(a.codec_name).startsWith(want)) errors.push(`expected a ${want} audio stream but found ${res.audio_codec ?? "none"}`);
    if (a) {
      const adur = Number(a.duration ?? j.format.duration ?? 0) * 1000;
      if (Math.abs(adur - expect.duration_ms) > 120) errors.push(`audio duration ${adur.toFixed(0)}ms differs from movie ${expect.duration_ms}ms by >120ms`);
    }
  }
  let loudness: VerifyResult["loudness"];
  if (a && expect.lufs !== undefined) {
    loudness = meter??await measureLoudness(file);
    if (!Number.isFinite(loudness.lufs)||Math.abs(loudness.lufs - expect.lufs) > 1) errors.push(`integrated loudness ${loudness.lufs} LUFS not within ±1 of ${expect.lufs}`);
    if (!Number.isFinite(loudness.true_peak_db)||loudness.true_peak_db > (expect.peak??-1)) errors.push(`true peak ${loudness.true_peak_db} dBTP above ${expect.peak??-1}`);
  }
  const integrity=v&&["h264","hevc"].includes(v.codec_name)?await colorTagAndPtsCheck(file,j):undefined;
  if(integrity)errors.push(...integrity.errors);
  return { ok: errors.length === 0, ...res, integrity, ...(loudness ? { loudness } : {}), errors };
}

/** Turn only new Annex B GOPs into independently playable cache entries.
 * Each starts with IDR + SPS/PPS. Split on frame counts, including the short
 * leading and trailing chunks of an arbitrary draft. No video re-encode. */
async function cacheAvc(work:string,segments:Segment[],fps:number){
  const list=path.join(work,"new.txt");
  fs.writeFileSync(list,segments.map(s=>s.key+".h264").join("\n"));
  let n=0;
  const boundaries=segments.slice(0,-1).map(s=>n+=s.count);
  const output=boundaries.length?
    ["-f","segment","-segment_frames",boundaries.join(","),"-reset_timestamps","1",
      "-segment_format_options","movflags=+write_colr","chunk-%d.mp4"]:
    ["-movflags","+write_colr","chunk-0.mp4"];
  await run("ffmpeg",["-v","error","-y","-fflags","+genpts","-r",String(fps),"-f","h264",
    "-i","concatf:"+list,"-c:v","copy",...vui709("h264"),...tag709,"-an",...output],{cwd:work});
  for(const [i,c] of segments.entries())publish(path.join(work,`chunk-${i}.mp4`),c.path);
}

/** Build decode plans only for misses. The CPU and GPU stages share the
 * exact sample selection, including holds, reversed trims and echo offsets. */
async function indexActive(r:Renderer,plan:Plan,segments:Segment[],maxDim:number){
  const unique=new Set<string>();
  for(const s of segments)for(const frame of s.frames)
    for(const m of frame.matchAll(/cue-frame:\/\/([0-9a-f]{64})/g))unique.add(plan.sources.get(m[1])!);
  const queue=[...unique];
  await Promise.all(Array.from({length:Math.min(3,queue.length)},async()=>{
    for(let file=queue.shift();file;file=queue.shift())await sampleClock(file);
  }));
  const jobs=new Map<Segment,SourceJob[]>();
  const software=[];
  for(const c of segments){
    const frames=resolveFrames(c,plan.assets);
    const inputs=await decodeJobs(r.files,frames,plan.sources,maxDim,path.resolve(c.path,"../../decoded"));
    jobs.set(c,inputs);
    for(const j of inputs)if(!j.config)software.push(j.range);
  }
  return {jobs,ranges:await prepareRanges(software)};
}

/** v0.1 name kept for callers. */
export const verifyMp4 = (file: string, expect: { width: number; height: number; fps: number; duration_ms: number; needs_audio: boolean }) => verifyVideo(file, expect);

export async function exportVideo(root: string, project: Project, args: ExportArgs) {
  const t0 = Date.now();
  project=evaluateProject(project);
  const quality = args.quality ?? "final";
  const codec: Codec = args.codec ?? "mp4";
  const spec = CODEC_SPECS[codec];
  if (!spec) throw new Error(`unknown codec "${codec}" (have: ${CODECS.join(", ")})`);
  if(args.crf!==undefined&&!spec.v(quality).includes("-crf"))throw new Error("this intra-frame profile uses fixed quantization instead of crf");
  if(args.hardware_accel&&(spec.deep||!["h264","hevc"].includes(spec.vcodec)))throw new Error("hardware_accel requires 8-bit h264 or h265");
  if(spec.audio==="pcm"&&args.audio_bitrate)throw new Error("PCM uses a fixed sample format");
  if(spec.ext===".webm"&&args.faststart)throw new Error("faststart is available for MP4 and MOV");
  let out = path.resolve(root, args.output_path);
  if (path.extname(out).toLowerCase() !== spec.ext) out = out.replace(/\.[a-z0-9]+$/i, "") + spec.ext;
  ensureDir(path.dirname(out));
  const fps = project.stage.fps;
  const full=totalDuration(project);
  if(!full)throw new Error("project has no shots");
  const startFrame=Math.round((args.start_ms??0)*fps/1000);
  const endFrame=Math.round((args.end_ms??full)*fps/1000);
  const nFrames=endFrame-startFrame;
  if(nFrames<=0||startFrame<0||endFrame>Math.round(full*fps/1000))throw new Error("range must contain at least one frame and lie inside the movie");
  const total=nFrames*1000/fps;
  const range=startFrame||args.end_ms!==undefined?{start_ms:startFrame*1000/fps,end_ms:endFrame*1000/fps}:undefined;
  const size = outputSize(project, quality);

  if(size.width%2||size.height%2)throw new Error("chroma-subsampled video needs even dimensions");
  const fingerprints=new Fingerprints(root);
  const audioInputs=await collectAudio(root,project);
  const loud=args.normalize_audio??quality==="final";
  const mixP=audioCache(root,project,fingerprints,audioInputs,{loudnorm:loud,codec:spec.audio,bitrate:args.audio_bitrate,range});
  mixP.catch(()=>{}); // joined below
  const r=await Renderer.get(),tb=Date.now();
  const hw=args.hardware_accel!==false&&["h264","hevc"].includes(spec.vcodec)&&!spec.deep&&!process.env.CUE_NO_HWENC;
  const elementary=hw&&spec.vcodec==="h264";
  const hardware:EncoderSettings|undefined=hw?{...size,codec:elementary?"avc1.640034":"hvc1.1.6.L153.B0",
    fps,q:args.crf??(quality==="final"?17:26),kind:elementary?"avc":"hevc",gop:fps*2}:undefined;
  const chunkExt=elementary?".h264":spec.ext;
  const plan=await planSegments(r,root,project,fingerprints,startFrame,endFrame,spec.alpha,spec.ext,
    {quality,codec,size,crf:args.crf,hw,accel:args.hardware_accel,software_decode:!!process.env.CUE_NO_HWDEC},args.refresh_cache);
  const buildMs=Date.now()-tb;
  const misses=plan.segments.filter(c=>!c.hit);
  const rendered=misses.reduce((n,c)=>n+c.count,0);
  const W=Math.min(misses.length,args.workers||process.env.CUE_WORKERS?workerCount(args.workers):hw?2:Math.min(3,workerCount()));
  const work=ensureDir(cueDir(root,"cache","export_chunks",crypto.randomUUID()));
  const chunks=plan.segments.map(c=>c.path);
  const encoders=new Set<string>();
  const devices=new Set<string>();
  const timings:Record<string,number>={};
  let done=nFrames-rendered,renderMs=0,setupMs=0;
  const tmp=`${out}.${crypto.randomUUID()}.part${spec.ext}`;
  try{
    const setupStart=performance.now();
    const indexed=indexActive(r,plan,misses,Math.max(project.stage.width,project.stage.height));
    indexed.catch(()=>{});
    if(W)await r.withStages(W,project.stage.width,project.stage.height,async stages=>{
      const [{jobs}]=await Promise.all([indexed,...stages.map(async st=>devices.add(await st.prepare(plan.effects,hw?size:project.stage,hardware)))]);
      const tr=performance.now();
      setupMs=tr-setupStart;
      const queue=misses.slice();
      const workers=await Promise.allSettled(stages.map(async (st,worker)=>{
        for(let c=queue.shift();c;c=queue.shift()){
          const file=path.join(work,c.key+chunkExt);
          const started=performance.now();
          const {encoder,stats}=await encodeSegment(r,st,plan,c,jobs.get(c)!,spec,quality,size,fps,file,args,hardware);
          if(process.env.CUE_PROF)console.error(JSON.stringify({worker,frame:c.start,ms:Math.round(performance.now()-started),
            ...Object.fromEntries(Object.entries(stats).map(([k,v])=>[k,Math.round(v)]))}));
          encoders.add(encoder);
          for(const [k,v] of Object.entries(stats))timings[k]=(timings[k]??0)+v;
          if(!elementary)publish(file,c.path);
          done+=c.count;args.progress?.(done,nFrames);
        }
      }));
      renderMs=performance.now()-tr;
      for(const w of workers)if(w.status==="rejected")throw w.reason;
    });
  if(elementary&&misses.length)await cacheAvc(work,misses,fps);
  // 4. concat + mux
  const mix = await mixP;
  const list = path.join(work, "list.txt");
  const paths=chunks.map(c=>c.replace(/\\/g,"/"));
  fs.writeFileSync(list,paths.map(c=>`file '${c.replace(/'/g,"'\\''")}'`).join("\n"));
  const input=["-f","concat","-safe","0","-i",list];
  const acodec = ["-c:a","copy"];
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...input,
    ...(mix ? ["-i", mix.path] : []), "-map", "0:v:0", ...(mix ? ["-map", "1:a:0", ...acodec] : []), "-c:v", "copy",
    ...(spec.ext===".mp4"?[...tag709,...vui709(spec.vcodec)]:[]), "-t", (total / 1000).toFixed(3),
    ...(spec.ext === ".mp4" || spec.ext === ".mov" ? ["-movflags", args.faststart===false?"+write_colr":"+faststart+write_colr"] : []), tmp]);

  // 5. mandatory verification
  const verify = await verifyVideo(tmp, { width: size.width, height: size.height, fps, duration_ms: total, needs_audio: audioInputs.length > 0, vcodec: spec.vcodec, pix: spec.probe_pix ?? spec.pix, acodec: spec.audio === "pcm" ? "pcm" : spec.audio, ...(loud && audioInputs.length ? {lufs:project.loudness_master?.target_lufs??-14,peak:project.loudness_master?.true_peak_dbtp??-1} : {}) });
  if (!verify.ok) throw new Error(`export verification FAILED for ${out}: ${verify.errors.join("; ")}`);
  fs.renameSync(tmp,out);
  const totalS = (Date.now() - t0) / 1000;
  return {
    path: out, codec, width: verify.width, height: verify.height, fps: verify.fps, duration_ms: verify.duration_ms,
    has_audio:verify.audio_codec!==null,size_bytes:fs.statSync(out).size,frames:verify.frames,quality,workers:W,
    encoder:encoders.size?[...encoders].sort().join("+"):"cache",render_devices:[...devices].sort(),
    audio_inputs:audioInputs.map(a=>a.label),render_seconds:+totalS.toFixed(3),
    render_fps:rendered?+(rendered*1000/renderMs).toFixed(1):0,render_ms:Math.round(renderMs),
    end_to_end_fps:+(nFrames/totalS).toFixed(1),scene_build_ms:buildMs,renderer_setup_ms:Math.round(setupMs),
    software_ranges:(await indexed).ranges,
    chunk_render_cache:{hits:chunks.length-misses.length,misses:misses.length,rendered_frames:rendered,
      audio_hit:mix?.hit??false,segments:plan.segments.map(({key,start,count,hit})=>({key,start,count,hit}))},
    ...(process.env.CUE_PROF?{timings}:{}),verify,
  };
  }finally{
    fs.rmSync(tmp,{force:true});
    fs.rmSync(work,{recursive:true,force:true,maxRetries:5});
  }
}

/** v0.1-compatible entry point. */
export const exportMp4 = (root: string, project: Project, args: ExportArgs) => exportVideo(root, project, { codec: "mp4", ...args });
