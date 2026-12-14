// cue v0.1 — export_mp4: frame-by-frame Chromium → PNG → ffmpeg image2pipe stdin, mixed AAC audio,
// H.264 mux, mandatory ffprobe verification (resolution, fps, duration ±1 frame, AAC present when audio exists).
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { activeAt, totalDuration } from "../math.js";
import { walkItems, type ImageItem, type Project, type VideoItem } from "../schema.js";
import { assetPath, ensureDir } from "../store.js";
import { Renderer, mediaDims } from "../renderer/browser.js";
import { sceneAtGlobal, type MediaCtx } from "../renderer/scene.js";
import { collectAudio, mixAudio } from "./audio.js";
import { run } from "./ffprobe.js";
import { extractSequence, extractStill, type FrameSequence } from "./frames.js";

export interface ExportArgs { output_path: string; quality?: "draft" | "final"; normalize_audio?: boolean; progress?: (done: number, total: number) => void }

export function outputSize(project: Project, quality: "draft" | "final") {
  const { width: W, height: H } = project.stage;
  if (quality === "final" || Math.min(W, H) <= 720) return { width: W, height: H };
  const s = 720 / Math.min(W, H);
  const even = (n: number) => Math.max(2, Math.round((n * s) / 2) * 2);
  return { width: even(W), height: even(H) };
}

/** Build the export MediaCtx: one batched ffmpeg extraction per video item. */
async function exportCtx(r: Renderer, root: string, project: Project): Promise<MediaCtx> {
  await r.files.start();
  const dims = await mediaDims(root, project);
  const maxDim = Math.max(project.stage.width, project.stage.height);
  const projHash = crypto.createHash("sha1").update(JSON.stringify(project)).digest("hex").slice(0, 10);
  const seqs = new Map<string, FrameSequence>();
  const stills = new Map<string, string>();
  const images = new Map<string, string>();
  for (const shot of project.shots) {
    const vids: VideoItem[] = [];
    walkItems(shot.items, (it) => {
      if (it.type === "video") vids.push(it);
      if (it.type === "image") images.set(it.id, r.files.url(assetPath(root, it.src)));
    });
    for (const v of vids) {
      const f = assetPath(root, v.src);
      const v1 = v as any; // v0.1 bridge (pieces handled by the v0.2 exporter)
      if (v1.freeze_at_ms !== undefined) { stills.set(v.id, r.files.url(await extractStill(root, f, v1.freeze_at_ms, maxDim))); continue; }
      const outDur = Math.min(v.end_ms, shot.duration_ms) - v.start_ms;
      seqs.set(v.id, await extractSequence(root, `export_${projHash}`, f, v.pieces[0]?.src_in_ms ?? 0, outDur, project.stage.fps, v.pieces[0]?.speed ?? 1, maxDim));
    }
  }
  return {
    frameUrl(item: VideoItem | ImageItem, srcMs: number) {
      if (item.type === "image") return images.get(item.id)!;
      const still = stills.get(item.id);
      if (still) return still;
      const seq = seqs.get(item.id);
      if (!seq) throw new Error(`no frames for video "${item.id}"`);
      return r.files.url(seq.frameAt((srcMs - (item.pieces[0]?.src_in_ms ?? 0)) / (item.pieces[0]?.speed ?? 1)));
    },
    dims: (src) => dims.get(src) ?? { w: 1, h: 1 },
    fontUrl: (src) => r.files.url(assetPath(root, src)),
  };
}

export interface VerifyResult { ok: boolean; width: number; height: number; fps: number; duration_ms: number; frames: number; video_codec: string; audio_codec: string | null; audio_sample_rate: number | null; audio_channels: number | null; errors: string[] }

export async function verifyMp4(file: string, expect: { width: number; height: number; fps: number; duration_ms: number; needs_audio: boolean }): Promise<VerifyResult> {
  const r = await run("ffprobe", ["-v", "error", "-count_packets", "-show_streams", "-show_format", "-of", "json", file]);
  const j = JSON.parse(r.stdout.toString()) as { streams: Record<string, unknown>[]; format: Record<string, unknown> };
  const v = j.streams.find((s) => s.codec_type === "video");
  const a = j.streams.find((s) => s.codec_type === "audio");
  const errors: string[] = [];
  if (!v) errors.push("no video stream");
  const [n, d] = String(v?.r_frame_rate ?? "0/1").split("/").map(Number);
  const fps = d ? n / d : 0;
  const frames = Number(v?.nb_read_packets ?? v?.nb_frames ?? 0);
  const vdur = Number(v?.duration ?? j.format.duration ?? 0) * 1000;
  const res = {
    width: Number(v?.width ?? 0), height: Number(v?.height ?? 0), fps, frames, duration_ms: Math.round(vdur),
    video_codec: String(v?.codec_name ?? ""), audio_codec: a ? String(a.codec_name) : null,
    audio_sample_rate: a ? Number(a.sample_rate) : null, audio_channels: a ? Number(a.channels) : null,
  };
  if (res.width !== expect.width || res.height !== expect.height) errors.push(`resolution ${res.width}×${res.height} != expected ${expect.width}×${expect.height}`);
  if (Math.abs(fps - expect.fps) > 0.01) errors.push(`fps ${fps} != expected ${expect.fps}`);
  const frameMs = 1000 / expect.fps;
  if (Math.abs(vdur - expect.duration_ms) > frameMs + 0.5) errors.push(`duration ${vdur.toFixed(1)}ms not within ±1 frame of ${expect.duration_ms}ms`);
  if (expect.needs_audio && res.audio_codec !== "aac") errors.push(`expected an AAC audio stream (project has audible inputs) but found ${res.audio_codec ?? "none"}`);
  if (expect.needs_audio && a) {
    const adur = Number(a.duration ?? 0) * 1000;
    if (Math.abs(adur - expect.duration_ms) > 100) errors.push(`audio duration ${adur.toFixed(0)}ms differs from movie ${expect.duration_ms}ms by >100ms`);
  }
  return { ok: errors.length === 0, ...res, errors };
}

export async function exportMp4(root: string, project: Project, args: ExportArgs) {
  const t0 = Date.now();
  const quality = args.quality ?? "final";
  const out = path.resolve(root, args.output_path);
  ensureDir(path.dirname(out));
  const fps = project.stage.fps;
  const total = totalDuration(project);
  if (total <= 0) throw new Error("project has no shots");
  const nFrames = Math.round((total * fps) / 1000);
  const size = outputSize(project, quality);

  // 1. audio (first-class): mix everything audible
  const audioInputs = await collectAudio(root, project);
  const mix = audioInputs.length ? await mixAudio(root, project, { loudnorm: args.normalize_audio ?? quality === "final" }) : null;

  // 2. video frames
  const r = await Renderer.get();
  const ctx = await exportCtx(r, root, project);
  const tmp = `${out}.${process.pid}.part.mp4`;
  const vArgs = [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "image2pipe", "-framerate", String(fps), "-vcodec", "png", "-i", "pipe:0",
    ...(mix ? ["-i", mix.path] : []),
    "-map", "0:v:0", ...(mix ? ["-map", "1:a:0"] : []),
    ...(size.width !== project.stage.width ? ["-vf", `scale=${size.width}:${size.height}:flags=lanczos`] : []),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", String(fps),
    ...(quality === "final" ? ["-preset", "medium", "-crf", "18"] : ["-preset", "ultrafast", "-crf", "28"]),
    ...(mix ? ["-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"] : []),
    "-t", (total / 1000).toFixed(3), "-movflags", "+faststart", tmp,
  ];
  const ff = spawn("ffmpeg", vArgs, { stdio: ["pipe", "ignore", "pipe"] });
  let ffErr = "";
  ff.stderr.on("data", (d: Buffer) => { ffErr += d.toString(); });
  const done = new Promise<number>((res, rej) => { ff.on("error", rej); ff.on("close", (c) => res(c ?? -1)); });
  const write = (buf: Buffer) => new Promise<void>((res, rej) => {
    if (ff.stdin.destroyed) return rej(new Error(`ffmpeg closed its input: ${ffErr.trim().slice(-400)}`));
    ff.stdin.write(buf, (e) => (e ? rej(e) : res()));
  });
  try {
    for (let i = 0; i < nFrames; i++) {
      const T = (i * 1000) / fps;
      const png = await r.renderPng(sceneAtGlobal(project, T, ctx, activeAt(project, T)));
      await write(png);
      if (args.progress && (i % 30 === 0 || i === nFrames - 1)) args.progress(i + 1, nFrames);
    }
  } finally {
    ff.stdin.end();
  }
  const code = await done;
  if (code !== 0) throw new Error(`ffmpeg encode failed (${code}): ${ffErr.trim().split("\n").slice(-5).join(" | ")}`);
  fs.renameSync(tmp, out);

  // 3. mandatory verification
  const verify = await verifyMp4(out, { width: size.width, height: size.height, fps, duration_ms: total, needs_audio: audioInputs.length > 0 });
  if (!verify.ok) throw new Error(`export verification FAILED for ${out}: ${verify.errors.join("; ")}`);
  return {
    path: out, width: verify.width, height: verify.height, fps: verify.fps, duration_ms: verify.duration_ms,
    has_audio: verify.audio_codec === "aac", size_bytes: fs.statSync(out).size, frames: verify.frames, quality,
    audio_inputs: audioInputs.map((a) => a.label), render_seconds: Math.round((Date.now() - t0) / 100) / 10, verify,
  };
}
