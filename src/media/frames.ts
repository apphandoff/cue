// cue v0.1 — deterministic FFmpeg frame extraction + cache. Never screen-records a <video> element.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {fileStamp} from "../file-identity.js";
import {sampleClock} from "./sampling.js";
import { cueDir, ensureDir } from "../store.js";
import { probe, run } from "./ffprobe.js";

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
