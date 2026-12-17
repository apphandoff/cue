// cue v0.2 — export: a parallel pool of Chromium stage workers (HTML-in-Canvas + WebGL2 Float16 compositor), each
// rendering a contiguous chunk of frames straight into its own ffmpeg encoder (JPEG pipe for 8-bit, 16-bit RGB(A)
// readback for 10-bit/alpha codecs), then a stream-copy concat + audio mux and a mandatory ffprobe verification.
// 7 codecs: mp4 (H.264 8-bit), prores-422-hq, prores-4444 (alpha), dnxhr-hqx, hevc-10bit, h264-10bit, vp9-10bit.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {evaluateProject} from "../tokens.js";
import { activeAt, totalDuration } from "../math.js";
import type { Project, VideoItem } from "../schema.js";
import { assetPath, cueDir, ensureDir } from "../store.js";
import { Renderer, baseMedia, signalBus, type Stage } from "../renderer/browser.js";
import { sceneAtGlobal, type SceneCtx } from "../renderer/scene.js";
import type { FrameScene } from "../renderer/types.js";
import { collectAudio, measureLoudness, mixAudio } from "./audio.js";
import { run } from "./ffprobe.js";
import { extractSequence } from "./frames.js";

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
export interface ExportArgs { output_path: string; crf?:number; hardware_accel?:boolean; faststart?:boolean; audio_bitrate?:string; start_ms?:number; end_ms?:number; quality?: "draft" | "final"; codec?: Codec; normalize_audio?: boolean; workers?: number; progress?: (done: number, total: number) => void }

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

/** Build every frame's scene once (pure), recording the exact source frames each video layer needs. */
export async function buildScenes(r: Renderer, root: string, project: Project, nFrames: number, alpha: boolean, startFrame=0): Promise<FrameScene[]> {
  const base = await baseMedia(r, root, project);
  const signals = await signalBus(r, root, project);
  const reqs = new Map<string, Set<number>>();
  const media = { ...base, videoFrame: (item: VideoItem, srcMs: number) => { const ms = Math.round(srcMs); let s = reqs.get(item.src); if (!s) reqs.set(item.src, (s = new Set())); s.add(ms); return `VF{${item.src}@${ms}}VF`; } };
  const sc: SceneCtx = { project, media, signals, alpha };
  const fps = project.stage.fps;
  const scenes: string[] = [];
  for (let i = 0; i < nFrames; i++) {
    const T = ((startFrame+i) * 1000) / fps;
    scenes.push(JSON.stringify(sceneAtGlobal(sc, T, activeAt(project, T))));
  }
  // Never decode minutes of unused footage between far-apart trims of one source.
  const maxDim = Math.max(project.stage.width, project.stage.height);
  const urls = new Map<string, string>();
  for (const [src, set] of reqs) {
    const ms = [...set].sort((a, b) => a - b);
    const file = assetPath(root, src);
    if (!fs.existsSync(file)) throw new Error(`missing video asset: ${src}`);
    for (let i = 0, end; i < ms.length; i = end) {
      end = i + 1;
      while (end < ms.length && ms[end] - ms[end - 1] < 1000) end++;
      const lo = ms[i], hi = ms[end - 1];
      const seq = await extractSequence(root, "export", file, lo, hi - lo + 1000 / fps, fps, 1, maxDim);
      for (let j = i; j < end; j++) urls.set(`${src}@${ms[j]}`, r.files.url(seq.frameAt(ms[j] - lo)));
    }
  }
  return scenes.map((s) => JSON.parse(s.replace(/VF\{(.*?)\}VF/g, (_, k: string) => urls.get(k) ?? "about:blank")) as FrameScene);
}

const PROF: { frame: number; read: number; ff: number; n: number } | null = process.env.CUE_PROF ? { frame: 0, read: 0, ff: 0, n: 0 } : null;
process.on("exit", () => { if (PROF?.n) process.stderr.write(`[export prof] per-frame frame ${(PROF.frame / PROF.n).toFixed(1)}ms read ${(PROF.read / PROF.n).toFixed(1)}ms ffmpeg-wait ${(PROF.ff / PROF.n).toFixed(1)}ms\n`); });
/** H.264 on the GPU (WebCodecs → NVENC/QuickSync/AMF): the canvas is encoded in-page at a constant quantizer, only the
 *  Annex-B bitstream crosses to node, then it is remuxed (no re-encode) with BT.709 tags. Falls back when unsupported. */
async function encodeChunkHw(st: Stage, scenes: FrameScene[], from: number, to: number, preroll: number, spec: CodecSpec, quality: "draft" | "final", size: { width: number; height: number }, fps: number, out: string, tick: () => void, args:ExportArgs): Promise<boolean> {
  if (args.hardware_accel===false || !["h264","hevc"].includes(spec.vcodec) || spec.deep || process.env.CUE_NO_HWENC || size.width !== scenes[0].w || st.w % 2 || st.h % 2) return false;
  for (let i = Math.max(0, from - preroll); i < from; i++) await st.frame(scenes[i]);
  const hevc=spec.vcodec==="hevc";
  const es = `${out}.${spec.vcodec}`;
  if (!(await st.encStart({ codec: hevc?"hvc1.1.6.L153.B0":"avc1.640034", fps, q:args.crf??(quality === "final" ? 17 : 26), kind: hevc?"hevc":"avc", gop: fps * 2 }, es))) return false;
  try {
    for (let i = from; i < to; i++) { await st.frameEnc(scenes[i]); tick(); }
  } finally { await st.encEnd(); }
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-fflags", "+genpts", "-r", String(fps), "-f", spec.vcodec, "-i", es, "-c:v", "copy", ...(hevc?["-tag:v","hvc1"]:[]),
    "-bsf:v", spec.vcodec+"_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0", "-color_range", "tv", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-an", out]);
  fs.rmSync(es, { force: true });
  return true;
}

async function encodeChunk(st: Stage, scenes: FrameScene[], from: number, to: number, preroll: number, spec: CodecSpec, quality: "draft" | "final", size: { width: number; height: number }, fps: number, out: string, tick: () => void, opts:ExportArgs): Promise<void> {
  const W = scenes[0].w, H = scenes[0].h;
  const input = spec.deep
    ? ["-f", "rawvideo", "-pix_fmt", spec.alpha ? "rgba64le" : "rgb48le", "-s", `${W}x${H}`, "-framerate", String(fps), "-i", "pipe:0"]
    : ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${W}x${H}`, "-framerate", String(fps), "-i", "pipe:0"];
  // RGB → Y'CbCr with the BT.709 matrix in studio range (swscale defaults to BT.601 otherwise)
  const yuv = spec.pix.startsWith("yuv");
  const sc = [size.width !== W ? `${size.width}:${size.height}:flags=lanczos` : "", yuv ? "out_color_matrix=bt709:out_range=tv" : ""].filter(Boolean).join(":");
  const vf = [sc ? `scale=${sc}` : "", `format=${spec.pix}`].filter(Boolean).join(",");
  const scale = ["-vf", vf];
  let settings=spec.v(quality);
  if(opts.crf!==undefined&&settings.includes("-crf"))settings[settings.indexOf("-crf")+1]=String(opts.crf);
  if(opts.hardware_accel) {
    const hevc=spec.vcodec==="hevc";
    settings=["-c:v",hevc?"hevc_nvenc":"h264_nvenc","-preset","p4","-rc","constqp","-qp",String(opts.crf??(quality==="final"?17:26)),...(hevc?["-tag:v","hvc1"]:[])];
  }
  if(["hevc","h264"].includes(spec.vcodec))settings.push("-bf","0");
  const args = ["-hide_banner", "-loglevel", "error", "-y", ...input, ...scale, ...settings, "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-r", String(fps), "-an", out];
  const ff = spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"] });
  let err = "";
  ff.stderr.on("data", (d: Buffer) => { err += d.toString(); });
  const done = new Promise<number>((res, rej) => { ff.on("error", rej); ff.on("close", (c) => res(c ?? -1)); });
  const write = (buf: Buffer) => new Promise<void>((res, rej) => {
    if (ff.stdin.destroyed) return rej(new Error(`ffmpeg closed its input: ${err.trim().slice(-400)}`));
    ff.stdin.write(buf, (e) => (e ? rej(e) : res()));
  });
  let pending: Promise<void> = Promise.resolve();
  try {
    for (let i = Math.max(0, from - preroll); i < to; i++) {
      const ta = performance.now();
      await st.frame(scenes[i]);
      const tb = performance.now();
      if (i < from) continue; // trails pre-roll: render, don't encode
      const px = spec.deep ? await st.raw16(spec.alpha) : await st.rgba8();
      const tc = performance.now();
      await pending; // keep at most one frame in flight to ffmpeg while the next renders
      if (PROF) { PROF.frame += tb - ta; PROF.read += tc - tb; PROF.ff += performance.now() - tc; PROF.n++; }
      pending = write(px).then(tick);
    }
    await pending;
  } finally { ff.stdin.end(); }
  const code = await done;
  if (code !== 0) throw new Error(`ffmpeg chunk encode failed (${code}): ${err.trim().split("\n").slice(-4).join(" | ")}`);
}

export interface VerifyResult { ok: boolean; width: number; height: number; fps: number; duration_ms: number; frames: number; video_codec: string; pix_fmt: string; audio_codec: string | null; audio_sample_rate: number | null; audio_channels: number | null; loudness?: { lufs: number; true_peak_db: number; lra: number }; errors: string[] }

export async function verifyVideo(file: string, expect: { width: number; height: number; fps: number; duration_ms: number; needs_audio: boolean; vcodec?: string; acodec?: string; pix?: string; lufs?: number;peak?:number }): Promise<VerifyResult> {
  const r = await run("ffprobe", ["-v", "error", "-count_packets", "-show_streams", "-show_format", "-of", "json", file]);
  const j = JSON.parse(r.stdout.toString()) as { streams: Record<string, unknown>[]; format: Record<string, unknown> };
  const v = j.streams.find((s) => s.codec_type === "video");
  const a = j.streams.find((s) => s.codec_type === "audio");
  const errors: string[] = [];
  if (!v) errors.push("no video stream");
  const [n, d] = String(v?.r_frame_rate ?? "0/1").split("/").map(Number);
  const fps = d ? n / d : 0;
  const frames = Number(v?.nb_read_packets ?? v?.nb_frames ?? 0);
  const vdur = frames && fps ? (frames / fps) * 1000 : Number(v?.duration ?? j.format.duration ?? 0) * 1000;
  const res = {
    width: Number(v?.width ?? 0), height: Number(v?.height ?? 0), fps, frames, duration_ms: Math.round(vdur), pix_fmt: String(v?.pix_fmt ?? ""),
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
    loudness = await measureLoudness(file);
    if (!Number.isFinite(loudness.lufs)||Math.abs(loudness.lufs - expect.lufs) > 1) errors.push(`integrated loudness ${loudness.lufs} LUFS not within ±1 of ${expect.lufs}`);
    if (!Number.isFinite(loudness.true_peak_db)||loudness.true_peak_db > (expect.peak??-1)) errors.push(`true peak ${loudness.true_peak_db} dBTP above ${expect.peak??-1}`);
  }
  return { ok: errors.length === 0, ...res, ...(loudness ? { loudness } : {}), errors };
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
  // 1. audio
  const audioInputs = await collectAudio(root, project);
  const loud = args.normalize_audio ?? quality === "final";
  const mixP = audioInputs.length ? mixAudio(root, project, { loudnorm:loud, codec:spec.audio,inputs:audioInputs,bitrate:args.audio_bitrate,range }) : Promise.resolve(null);

  mixP.catch(()=>{}); // surfaced when joining the asynchronous branches below
  // 2. scenes (pure, once) + exact video frames
  const r = await Renderer.get();
  const tb = Date.now();
  const scenes = await buildScenes(r, root, project, nFrames, spec.alpha,startFrame);
  const buildMs = Date.now() - tb;

  // 3. parallel chunked render + encode
  // the GPU H.264 path saturates the hardware encoder at two sessions; more workers only contend
  const hw = args.hardware_accel!==false && ["h264","hevc"].includes(spec.vcodec) && !spec.deep && !process.env.CUE_NO_HWENC;
  const W = Math.min(args.workers || process.env.CUE_WORKERS ? workerCount(args.workers) : hw ? 2 : workerCount(), Math.max(1, Math.floor(nFrames / 8)));
  // one Chromium per worker: pages in one browser share a single GPU process, which serializes raster + readback
  const browsers = Array.from({ length: W }, () => new Renderer(r.files));
  const stages = await Promise.all(browsers.map((b) => b.newStage(project.stage.width, project.stage.height, spec.alpha)));
  const trailsFrames = Math.ceil((Math.max(0, ...scenes.flatMap((s) => s.shots.flatMap((sh) => sh.plates.map((p) => p.trails?.length ?? 0)))) * fps) / 1000);
  const work = ensureDir(cueDir(root, "cache", "export_chunks", `${process.pid}_${Date.now()}`));
  const chunks: string[] = [];
  const encoders = new Set<string>();
  let doneFrames = 0;
  const tick = () => { doneFrames++; if (args.progress && (doneFrames % 30 === 0 || doneFrames === nFrames)) args.progress(doneFrames, nFrames); };
  const tr = Date.now();
  try {
    await Promise.all(stages.map(async (st, k) => {
      const from = Math.floor((k * nFrames) / W), to = Math.floor(((k + 1) * nFrames) / W);
      const file = path.join(work, `chunk_${String(k).padStart(2, "0")}${spec.ext}`);
      chunks[k] = file;
      // warm-up: first frame compiles shaders / loads fonts
      const encoded = await encodeChunkHw(st, scenes, from, to, trailsFrames, spec, quality, size, fps, file, tick,args);
      encoders.add(encoded ? "webcodecs" : args.hardware_accel?"nvenc":"ffmpeg");
      if (!encoded) await encodeChunk(st, scenes, from, to, trailsFrames, spec, quality, size, fps, file, tick,args);
    }));
  } finally {
    await Promise.all(browsers.map((b) => b.close()));
  }
  const renderMs = Date.now() - tr;

  // 4. concat + mux
  const mix = await mixP;
  const list = path.join(work, "list.txt");
  fs.writeFileSync(list, chunks.map((c) => `file '${c.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"));
  const tmp = `${out}.${process.pid}.part${spec.ext}`;
  const acodec = ["-c:a","copy"];
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, ...(mix ? ["-i", mix.path] : []), "-map", "0:v:0", ...(mix ? ["-map", "1:a:0", ...acodec] : []), "-c:v", "copy", "-t", (total / 1000).toFixed(3), ...(spec.ext === ".mp4" || spec.ext === ".mov" ? ["-movflags", args.faststart===false?"+write_colr":"+faststart+write_colr"] : []), tmp]);
  if(mix)fs.rmSync(mix.path,{force:true});
  fs.rmSync(work, { recursive: true, force: true });

  // 5. mandatory verification
  const verify = await verifyVideo(tmp, { width: size.width, height: size.height, fps, duration_ms: total, needs_audio: audioInputs.length > 0, vcodec: spec.vcodec, pix: spec.probe_pix ?? spec.pix, acodec: spec.audio === "pcm" ? "pcm" : spec.audio, ...(loud && audioInputs.length ? {lufs:project.loudness_master?.target_lufs??-14,peak:project.loudness_master?.true_peak_dbtp??-1} : {}) });
  if (!verify.ok) throw new Error(`export verification FAILED for ${out}: ${verify.errors.join("; ")}`);
  fs.renameSync(tmp,out);
  const totalS = (Date.now() - t0) / 1000;
  return {
    path: out, codec, width: verify.width, height: verify.height, fps: verify.fps, duration_ms: verify.duration_ms,
    has_audio: verify.audio_codec !== null, size_bytes: fs.statSync(out).size, frames: verify.frames, quality, workers: W, encoder: [...encoders].sort().join("+"),
    audio_inputs: audioInputs.map((a) => a.label), render_seconds: Math.round(totalS * 10) / 10,
    render_fps: Math.round((nFrames / (renderMs / 1000)) * 10) / 10, end_to_end_fps: Math.round((nFrames / totalS) * 10) / 10, scene_build_ms: buildMs, verify,
  };
}

/** v0.1-compatible entry point. */
export const exportMp4 = (root: string, project: Project, args: ExportArgs) => exportVideo(root, project, { codec: "mp4", ...args });
