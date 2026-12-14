// cue v0.1 — deterministic FFmpeg frame extraction + cache. Never screen-records a <video> element.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cueDir, ensureDir } from "../store.js";
import { probe, run } from "./ffprobe.js";

export function fileKey(file: string): string {
  const st = fs.statSync(file);
  return crypto.createHash("sha1").update(`${path.resolve(file)}|${st.size}|${st.mtimeMs}`).digest("hex").slice(0, 16);
}

export function contentHash(file: string): string {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(1 << 20);
  let n: number;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd);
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

/** Clamp a source timestamp to the last decodable frame. */
async function clampMs(src: string, ms: number): Promise<number> {
  const info = await probe(src);
  const frame = info.fps ? 1000 / info.fps : 40;
  return Math.max(0, Math.min(ms, Math.max(0, info.duration_ms - Math.ceil(frame * 1.5))));
}

/**
 * Exact single frame at `ms` via fast input seek (`-ss <sec> -i <src> -frames:v 1`).
 * Cached in .cue/cache/frames/<hash>/<ms>.jpg.
 */
export async function extractStill(root: string, src: string, ms: number, maxDim = 1920): Promise<string> {
  const t = await clampMs(src, Math.round(ms));
  const dir = ensureDir(cueDir(root, "cache", "frames", `${fileKey(src)}_${maxDim}`));
  const out = path.join(dir, `${String(t).padStart(8, "0")}.jpg`);
  if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
  const vf = await scaleFilter(src, maxDim);
  const tmp = `${out}.${process.pid}.tmp.jpg`;
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", (t / 1000).toFixed(3), "-i", src, "-frames:v", "1", ...(vf ? ["-vf", vf] : []), "-q:v", "2", tmp]);
  if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) throw new Error(`ffmpeg produced no frame for ${src} @ ${t}ms`);
  fs.renameSync(tmp, out);
  return out;
}

export interface FrameSequence {
  dir: string;
  count: number;
  /** Return the frame file for a given offset (ms of *output* time) from the sequence start. */
  frameAt(offsetMs: number): string;
}

/**
 * Batch-extract every frame a video item needs for export in ONE ffmpeg call:
 *   -ss <srcStart> -i <src> -t <srcDuration> -vf fps=<stageFps/speed>
 * Frame k corresponds to source time srcStart + k * speed / stageFps, i.e. output offset k / stageFps.
 */
export async function extractSequence(
  root: string, cacheName: string, src: string,
  srcStartMs: number, outDurationMs: number, stageFps: number, speed = 1, maxDim = 1920,
): Promise<FrameSequence> {
  const startMs = await clampMs(src, srcStartMs);
  const info = await probe(src);
  const srcDur = Math.min(outDurationMs * speed + 200, Math.max(1, info.duration_ms - startMs));
  const key = crypto.createHash("sha1").update(`${fileKey(src)}|${startMs}|${srcDur}|${stageFps}|${speed}|${maxDim}`).digest("hex").slice(0, 12);
  const dir = ensureDir(cueDir(root, "cache", cacheName, key));
  const done = path.join(dir, ".done");
  if (!fs.existsSync(done)) {
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
    const scale = await scaleFilter(src, maxDim);
    const vf = [`fps=${stageFps / speed}`, scale].filter(Boolean).join(",");
    await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-ss", (startMs / 1000).toFixed(3), "-i", src, "-t", (srcDur / 1000).toFixed(3),
      "-an", "-vf", vf, "-q:v", "2", "-start_number", "0", path.join(dir, "%06d.jpg"),
    ]);
    fs.writeFileSync(done, "");
  }
  const frames = fs.readdirSync(dir).filter((f) => f.endsWith(".jpg")).sort();
  if (!frames.length) throw new Error(`no frames extracted from ${src} starting at ${startMs}ms`);
  return {
    dir,
    count: frames.length,
    frameAt(offsetMs: number) {
      const k = Math.min(frames.length - 1, Math.max(0, Math.round((offsetMs * stageFps) / 1000)));
      return path.join(dir, frames[k]);
    },
  };
}
