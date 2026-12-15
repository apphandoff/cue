// cue v0.2 — export: a parallel pool of Chromium stage workers (HTML-in-Canvas + WebGL2 Float16 compositor), each
// rendering a contiguous chunk of frames straight into its own ffmpeg encoder (JPEG pipe for 8-bit, 16-bit RGB(A)
// readback for 10-bit/alpha codecs), then a stream-copy concat + audio mux and a mandatory ffprobe verification.
// 7 codecs: mp4 (H.264 8-bit), prores-422-hq, prores-4444 (alpha), dnxhr-hqx, hevc-10bit, h264-10bit, vp9-10bit.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activeAt, totalDuration } from "../math.js";
import type { Project, VideoItem } from "../schema.js";
import { assetPath, cueDir, ensureDir } from "../store.js";
import { Renderer, baseMedia, signalBus, type Stage } from "../renderer/browser.js";
import { sceneAtGlobal, type SceneCtx } from "../renderer/scene.js";
import type { FrameScene } from "../renderer/types.js";
import { collectAudio, measureLoudness, mixAudio } from "./audio.js";
import { run } from "./ffprobe.js";
import { extractSequence } from "./frames.js";

export const CODECS = ["mp4", "prores-422-hq", "prores-4444", "dnxhr-hqx", "hevc-10bit", "h264-10bit", "vp9-10bit"] as const;
export type Codec = (typeof CODECS)[number];

interface CodecSpec { ext: string; deep: boolean; alpha: boolean; v: (q: "draft" | "final") => string[]; audio: "aac" | "pcm" | "opus"; vcodec: string; pix: string; /** pix_fmt ffprobe reports when it differs from the encode format */ probe_pix?: string }
export const CODEC_SPECS: Record<Codec, CodecSpec> = {
  "mp4": { ext: ".mp4", deep: false, alpha: false, audio: "aac", vcodec: "h264", pix: "yuv420p", v: (q) => ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "high", ...(q === "final" ? ["-preset", "medium", "-crf", "17"] : ["-preset", "ultrafast", "-crf", "28"]), "-threads", "2"] },
  "prores-422-hq": { ext: ".mov", deep: true, alpha: false, audio: "pcm", vcodec: "prores", pix: "yuv422p10le", v: () => ["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", "-vendor", "apl0"] },
  "prores-4444": { ext: ".mov", deep: true, alpha: true, audio: "pcm", vcodec: "prores", pix: "yuva444p10le", probe_pix: "yuva444p12le", v: () => ["-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16", "-vendor", "apl0"] },
  "dnxhr-hqx": { ext: ".mov", deep: true, alpha: false, audio: "pcm", vcodec: "dnxhd", pix: "yuv422p10le", v: () => ["-c:v", "dnxhd", "-profile:v", "dnxhr_hqx", "-pix_fmt", "yuv422p10le"] },
  "hevc-10bit": { ext: ".mp4", deep: true, alpha: false, audio: "aac", vcodec: "hevc", pix: "yuv420p10le", v: (q) => ["-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1", "-preset", q === "final" ? "fast" : "ultrafast", "-crf", "18", "-x265-params", "log-level=error:pools=2"] },
  "h264-10bit": { ext: ".mp4", deep: true, alpha: false, audio: "aac", vcodec: "h264", pix: "yuv420p10le", v: (q) => ["-c:v", "libx264", "-pix_fmt", "yuv420p10le", "-profile:v", "high10", "-preset", q === "final" ? "medium" : "ultrafast", "-crf", "17", "-threads", "2"] },
  "vp9-10bit": { ext: ".webm", deep: true, alpha: false, audio: "opus", vcodec: "vp9", pix: "yuv420p10le", v: () => ["-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p10le", "-profile:v", "2", "-b:v", "0", "-crf", "24", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-threads", "2"] },
};

export interface ExportArgs { output_path: string; quality?: "draft" | "final"; codec?: Codec; normalize_audio?: boolean; workers?: number; progress?: (done: number, total: number) => void }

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
export async function buildScenes(r: Renderer, root: string, project: Project, nFrames: number, alpha: boolean): Promise<FrameScene[]> {
  const base = await baseMedia(r, root, project);
  const signals = await signalBus(r, root, project);
  const reqs = new Map<string, Set<number>>();
  const media = { ...base, videoFrame: (item: VideoItem, srcMs: number) => { const ms = Math.round(srcMs); let s = reqs.get(item.src); if (!s) reqs.set(item.src, (s = new Set())); s.add(ms); return `VF{${item.src}@${ms}}VF`; } };
  const sc: SceneCtx = { project, media, signals, alpha };
  const fps = project.stage.fps;
  const scenes: string[] = [];
  for (let i = 0; i < nFrames; i++) {
    const T = (i * 1000) / fps;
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
async function encodeChunkHw(st: Stage, scenes: FrameScene[], from: number, to: number, preroll: number, spec: CodecSpec, quality: "draft" | "final", size: { width: number; height: number }, fps: number, out: string, tick: () => void): Promise<boolean> {
  if (spec.vcodec !== "h264" || spec.deep || process.env.CUE_NO_HWENC || size.width !== scenes[0].w || st.w % 2 || st.h % 2) return false;
  for (let i = Math.max(0, from - preroll); i < from; i++) await st.frame(scenes[i]);
  const es = `${out}.h264`;
  if (!(await st.encStart({ codec: "avc1.640034", fps, q: quality === "final" ? 17 : 26, kind: "avc", gop: fps * 2 }, es))) return false;
  try {
    for (let i = from; i < to; i++) { await st.frameEnc(scenes[i]); tick(); }
  } finally { await st.encEnd(); }
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-fflags", "+genpts", "-r", String(fps), "-f", "h264", "-i", es, "-c:v", "copy",
    "-bsf:v", "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0", "-color_range", "tv", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-an", out]);
  fs.rmSync(es, { force: true });
  return true;
}

async function encodeChunk(st: Stage, scenes: FrameScene[], from: number, to: number, preroll: number, spec: CodecSpec, quality: "draft" | "final", size: { width: number; height: number }, fps: number, out: string, tick: () => void): Promise<void> {
  const W = scenes[0].w, H = scenes[0].h;
  const input = spec.deep
    ? ["-f", "rawvideo", "-pix_fmt", spec.alpha ? "rgba64le" : "rgb48le", "-s", `${W}x${H}`, "-framerate", String(fps), "-i", "pipe:0"]
    : ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${W}x${H}`, "-framerate", String(fps), "-i", "pipe:0"];
  // RGB → Y'CbCr with the BT.709 matrix in studio range (swscale defaults to BT.601 otherwise)
  const yuv = spec.pix.startsWith("yuv");
  const sc = [size.width !== W ? `${size.width}:${size.height}:flags=lanczos` : "", yuv ? "out_color_matrix=bt709:out_range=tv" : ""].filter(Boolean).join(":");
  const vf = [sc ? `scale=${sc}` : "", `format=${spec.pix}`].filter(Boolean).join(",");
  const scale = ["-vf", vf];
  const args = ["-hide_banner", "-loglevel", "error", "-y", ...input, ...scale, ...spec.v(quality), "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-r", String(fps), "-an", out];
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

export async function verifyVideo(file: string, expect: { width: number; height: number; fps: number; duration_ms: number; needs_audio: boolean; vcodec?: string; acodec?: string; pix?: string; lufs?: number }): Promise<VerifyResult> {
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
    if (Math.abs(loudness.lufs - expect.lufs) > 1.5) errors.push(`integrated loudness ${loudness.lufs} LUFS not within ±1.5 of ${expect.lufs}`);
    if (loudness.true_peak_db > -0.5) errors.push(`true peak ${loudness.true_peak_db} dBTP above -0.5`);
  }
  return { ok: errors.length === 0, ...res, ...(loudness ? { loudness } : {}), errors };
}

/** v0.1 name kept for callers. */
export const verifyMp4 = (file: string, expect: { width: number; height: number; fps: number; duration_ms: number; needs_audio: boolean }) => verifyVideo(file, expect);

export async function exportVideo(root: string, project: Project, args: ExportArgs) {
  const t0 = Date.now();
  const quality = args.quality ?? "final";
  const codec: Codec = args.codec ?? "mp4";
  const spec = CODEC_SPECS[codec];
  if (!spec) throw new Error(`unknown codec "${codec}" (have: ${CODECS.join(", ")})`);
  let out = path.resolve(root, args.output_path);
  if (path.extname(out).toLowerCase() !== spec.ext) out = out.replace(/\.[a-z0-9]+$/i, "") + spec.ext;
  ensureDir(path.dirname(out));
  const fps = project.stage.fps;
  const total = totalDuration(project);
  if (total <= 0) throw new Error("project has no shots");
  const nFrames = Math.round((total * fps) / 1000);
  const size = outputSize(project, quality);

  // 1. audio
  const audioInputs = await collectAudio(root, project);
  const loud = args.normalize_audio ?? quality === "final";
  const mixP = audioInputs.length ? mixAudio(root, project, { loudnorm: loud, codec: spec.audio === "aac" ? "aac" : spec.audio === "opus" ? "opus" : "pcm" }) : Promise.resolve(null);

  // 2. scenes (pure, once) + exact video frames
  const r = await Renderer.get();
  const tb = Date.now();
  const scenes = await buildScenes(r, root, project, nFrames, spec.alpha);
  const buildMs = Date.now() - tb;

  // 3. parallel chunked render + encode
  // the GPU H.264 path saturates the hardware encoder at two sessions; more workers only contend
  const hw = spec.vcodec === "h264" && !spec.deep && !process.env.CUE_NO_HWENC;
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
      const encoded = await encodeChunkHw(st, scenes, from, to, trailsFrames, spec, quality, size, fps, file, tick);
      encoders.add(encoded ? "webcodecs" : "ffmpeg");
      if (!encoded) await encodeChunk(st, scenes, from, to, trailsFrames, spec, quality, size, fps, file, tick);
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
  const acodec = spec.audio === "aac" ? ["-c:a", "aac", "-b:a", "256k", "-ar", "48000", "-ac", "2"] : spec.audio === "opus" ? ["-c:a", "libopus", "-b:a", "192k", "-ar", "48000", "-ac", "2"] : ["-c:a", "pcm_s24le", "-ar", "48000", "-ac", "2"];
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, ...(mix ? ["-i", mix.path] : []), "-map", "0:v:0", ...(mix ? ["-map", "1:a:0", ...acodec] : []), "-c:v", "copy", "-t", (total / 1000).toFixed(3), ...(spec.ext === ".mp4" || spec.ext === ".mov" ? ["-movflags", "+faststart"] : []), tmp]);
  fs.renameSync(tmp, out);
  fs.rmSync(work, { recursive: true, force: true });

  // 5. mandatory verification
  const verify = await verifyVideo(out, { width: size.width, height: size.height, fps, duration_ms: total, needs_audio: audioInputs.length > 0, vcodec: spec.vcodec, pix: spec.probe_pix ?? spec.pix, acodec: spec.audio === "pcm" ? "pcm" : spec.audio, ...(loud && audioInputs.length ? { lufs: -14 } : {}) });
  if (!verify.ok) throw new Error(`export verification FAILED for ${out}: ${verify.errors.join("; ")}`);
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
