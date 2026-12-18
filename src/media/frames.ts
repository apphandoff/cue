// cue v0.1 — deterministic FFmpeg frame extraction + cache. Never screen-records a <video> element.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {fileStamp} from "../file-identity.js";
import {sampleClock} from "./sampling.js";
import { cueDir, ensureDir } from "../store.js";
import { probe, run, type MediaInfo } from "./ffprobe.js";

export function fileKey(file: string): string {
  return crypto.createHash("sha1").update(path.resolve(file)+"|"+fileStamp(file)).digest("hex").slice(0, 16);
}

export function contentHash(file: string): string {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(1 << 20);
  let n: number;
  try {
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest("hex");
}

async function scaleFilter(src: string, maxDim: number): Promise<string | null> {
  const info = await probe(src);
  if (!info.width || !info.height) return null;
  const big = Math.max(info.width, info.height);
  if (big <= maxDim) return null;
  const f = maxDim / big;
  const w = Math.max(2, Math.round((info.width * f) / 2) * 2);
  const h = Math.max(2, Math.round((info.height * f) / 2) * 2);
  return `scale=${w}:${h}:flags=lanczos`;
}

/** Use one absolute native-frame grid for stills, export, and generated masks. Rounding
 *  independently after a seek can shift the matte a frame relative to fast edges. */
export function nativeFrame(info: MediaInfo, ms: number) {
  const fps = info.fps || 30;
  const count = info.video_frames ?? Math.round((info.video_duration_ms ?? info.duration_ms) * fps / 1000);
  const last = Math.max(0, count - 1);
  return Math.max(0, Math.min(last, Math.round(Math.round(ms) * fps / 1000)));
}

/** Seek just before the intended PTS so a rounded-up fractional timestamp never skips a frame. */
export function seekFrame(info: MediaInfo, index: number) {
  return Math.max(0, index / (info.fps || 30) - 0.0001).toFixed(6);
}

export async function extractStill(root: string, src: string, ms: number, maxDim = 1920): Promise<string> {
  const info = await probe(src);
  const clock=await sampleClock(src);
  const t = clock.nearest(Math.round(ms));
  const dir = ensureDir(cueDir(root, "cache", "frames", `${fileKey(src)}_${maxDim}_sample`));
  const alpha = /^(yuva|gbrap|rgba|bgra|argb|abgr|ya|ayuv)/.test(info.pix_fmt ?? "");
  const ext = alpha ? "webp" : "jpg";
  const out = path.join(dir, `${String(t).padStart(8, "0")}.${ext}`);
  if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
  const vf = await scaleFilter(src, maxDim);
  const tmp = `${out}.${process.pid}.tmp.${ext}`;
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", clock.seek(t), "-i", src, "-frames:v", "1", ...(vf ? ["-vf", vf] : []), ...(alpha ? ["-pix_fmt","bgra","-c:v","libwebp","-lossless","1"] : ["-q:v","2"]), tmp]);
  if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) throw new Error(`ffmpeg produced no frame for ${src} @ frame ${t}`);
  fs.renameSync(tmp, out);
  return out;
}

export interface FrameSequence {
  dir: string;
  count: number;
  /** Return the frame file for a given offset (ms of *output* time) from the sequence start. */
  frameAt(offsetMs: number): string;
}

/** Batch-extract the native frames in a used source interval. Reuse duplicates across stage frames. */
export async function extractSequence(
  root: string, cacheName: string, src: string,
  srcStartMs: number, outDurationMs: number, stageFps: number, speed = 1, maxDim = 1920,
): Promise<FrameSequence> {
  const info = await probe(src);
  const clock=await sampleClock(src);
  const first = clock.nearest(Math.round(srcStartMs));
  const rate = info.fps || stageFps;
  const startMs = clock.order[first].t;
  const srcDur = Math.min(outDurationMs * speed + 200, Math.max(1, info.duration_ms - startMs));
  const key = crypto.createHash("sha256").update(`sample|${fileKey(src)}|${first}|${srcDur}|${rate}|${maxDim}`).digest("hex").slice(0, 20);
  const dir = ensureDir(cueDir(root, "cache", cacheName, key));
  const done = path.join(dir, ".done");
  if (!fs.existsSync(done)) {
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
    const scale = await scaleFilter(src, maxDim);
    await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-ss", clock.seek(first), "-i", src, "-t", (srcDur / 1000).toFixed(3),
      "-an", ...(scale?["-vf",scale]:[]), "-fps_mode","passthrough","-q:v", "2", "-start_number", "0", path.join(dir, "%06d.jpg"),
    ]);
    fs.writeFileSync(done, "");
  }
  const frames = fs.readdirSync(dir).filter((f) => f.endsWith(".jpg")).sort();
  if (!frames.length) throw new Error(`no frames extracted from ${src} starting at ${startMs}ms`);
  return {
    dir,
    count: frames.length,
    frameAt(offsetMs: number) {
      const k = Math.min(frames.length - 1, Math.max(0, clock.nearest(Math.round(srcStartMs + offsetMs * speed)) - first));
      return path.join(dir, frames[k]);
    },
  };
}
