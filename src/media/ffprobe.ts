// cue v0.1 — process helpers, ffprobe media probing, scene-cut detection (media_scenes).
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import {fileStamp} from "../file-identity.js";
import fs from "node:fs";
import path from "node:path";

export interface RunResult { code: number; stdout: Buffer; stderr: string }

/** Run a binary with args (no shell). Rejects with stderr tail on non-zero exit unless allowFail. */
export function run(bin: string, args: string[], opts: { allowFail?: boolean; input?: Buffer | AsyncIterable<Buffer>; cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d: Buffer) => out.push(d));
    p.stderr.on("data", (d: Buffer) => { err += d.toString(); if (err.length > 4_000_000) err = err.slice(-2_000_000); });
    p.on("error", (e) => reject(new Error(`${bin} failed to start: ${e.message} (is it on PATH?)`)));
    p.on("close", (code) => {
      const r = { code: code ?? -1, stdout: Buffer.concat(out), stderr: err };
      if (code !== 0 && !opts.allowFail) reject(new Error(`${bin} exited ${code}: ${err.trim().split("\n").slice(-6).join(" | ")}`));
      else resolve(r);
    });
    if (opts.input && !Buffer.isBuffer(opts.input)) {
      pipeline(opts.input,p.stdin).catch(e=>{p.kill();reject(e);});
    } else p.stdin.end(opts.input);
  });
}

export async function checkBinaries(): Promise<{ ffmpeg: string; ffprobe: string }> {
  const a = await run("ffmpeg", ["-hide_banner", "-version"]);
  const b = await run("ffprobe", ["-hide_banner", "-version"]);
  return { ffmpeg: a.stdout.toString().split("\n")[0], ffprobe: b.stdout.toString().split("\n")[0] };
}

let ffmpegMajor: number | null = null;
/** Args that load a filter_complex graph from a file, portable across FFmpeg 4–8 (and Windows' 32k command-line cap). */
export async function filterScriptArgs(file: string): Promise<string[]> {
  if (ffmpegMajor === null) {
    const v = (await run("ffmpeg", ["-hide_banner", "-version"])).stdout.toString();
    const m = v.match(/ffmpeg version n?(\d+)/);
    ffmpegMajor = m ? Number(m[1]) : 6;
  }
  return ffmpegMajor >= 7 ? ["-/filter_complex", file] : ["-filter_complex_script", file];
}

export const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".svg"]);
export const AUDIO_EXT = new Set([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus"]);
export const VIDEO_EXT = new Set([".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"]);
export const FONT_EXT = new Set([".ttf", ".otf", ".woff", ".woff2"]);

export interface MediaInfo {
  file: string;
  kind: "video" | "audio" | "image" | "font" | "other";
  width?: number;
  height?: number;
  fps?: number;
  duration_ms: number;
  video_frames?: number;
  video_duration_ms?: number;
  has_audio: boolean;
  video_codec?: string;
  pix_fmt?: string;
  audio_codec?: string;
  audio_sample_rate?: number;
}

const probeCache = new Map<string, MediaInfo>();

// Canonical PCM WAVs (including the local SFX library) already carry an
// exact sample count. Leave extended chunks and non-PCM streams to FFmpeg.
function pcmInfo(file:string):MediaInfo|undefined{
  const h=Buffer.allocUnsafe(44),fd=fs.openSync(file,"r");
  try{
    if(fs.readSync(fd,h)!==44||h.toString("ascii",0,4)!=="RIFF"||h.toString("ascii",8,16)!=="WAVEfmt "||
      h.readUInt32LE(16)!==16||h.readUInt16LE(20)!==1||h.toString("ascii",36,40)!=="data")return;
    const rate=h.readUInt32LE(24),stride=h.readUInt16LE(32),size=h.readUInt32LE(40);
    if(!rate||!stride||!size||size%stride||size+44!==fs.fstatSync(fd).size||size+36!==h.readUInt32LE(4)||
      rate*stride!==h.readUInt32LE(28)||stride!==2*h.readUInt16LE(22)||h.readUInt16LE(34)!==16)return;
    return {file,kind:"audio",has_audio:true,audio_codec:"pcm_s16le",audio_sample_rate:rate,
      duration_ms:Math.round(size*1000/(stride*rate))};
  }finally{fs.closeSync(fd);}
}

export async function probe(file: string): Promise<MediaInfo> {
  const id=fileStamp(file);
  if (!id) throw new Error("missing media file "+file);
  const key = file+":"+id;
  const hit = probeCache.get(key);
  if (hit) return hit;
  const ext = path.extname(file).toLowerCase();
  if(ext===".wav"){
    const info=pcmInfo(file);
    if(info)return info;
  }
  if (FONT_EXT.has(ext)) return { file, kind: "font", duration_ms: 0, has_audio: false };
  if (ext === ".svg") return { file, kind: "image", duration_ms: 0, has_audio: false };
  const r = await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { allowFail: true });
  if (r.code !== 0) return { file, kind: "other", duration_ms: 0, has_audio: false };
  const j = JSON.parse(r.stdout.toString()) as { streams?: Record<string, unknown>[]; format?: Record<string, unknown> };
  const streams = j.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && !(s.disposition as Record<string, number> | undefined)?.attached_pic);
  const a = streams.find((s) => s.codec_type === "audio");
  const dur = Number(j.format?.duration ?? v?.duration ?? a?.duration ?? 0);
  let kind: MediaInfo["kind"] = v ? "video" : a ? "audio" : "other";
  if (v && (IMAGE_EXT.has(ext) || /image2|png_pipe|jpeg_pipe|webp_pipe/.test(String(j.format?.format_name)))) kind = "image";
  let width = v ? Number(v.width) : undefined;
  let height = v ? Number(v.height) : undefined;
  const rot = v ? rotationOf(v) : 0;
  if (rot % 180 !== 0 && width && height) [width, height] = [height, width];
  const info: MediaInfo = {
    file, kind, width, height,
    fps: v && kind === "video" ? parseRate(String(v.avg_frame_rate ?? v.r_frame_rate)) : undefined,
    duration_ms: kind === "image" ? 0 : Math.round(dur * 1000),
    // The container can outlast its picture by several AAC packets.
    video_frames: kind === "video" && Number(v?.nb_frames) > 0 ? Number(v?.nb_frames) : undefined,
    video_duration_ms: kind === "video" && Number(v?.duration) > 0 ? Math.round(Number(v?.duration) * 1000) : undefined,
    has_audio: !!a,
    video_codec: v ? String(v.codec_name) : undefined,
    pix_fmt: v?.pix_fmt ? String(v.pix_fmt) : undefined,
    audio_codec: a ? String(a.codec_name) : undefined,
    audio_sample_rate: a ? Number(a.sample_rate) : undefined,
  };
  if(probeCache.size>=1024)probeCache.delete(probeCache.keys().next().value!);
  probeCache.set(key, info);
  return info;
}

function rotationOf(v: Record<string, unknown>): number {
  const tags = v.tags as Record<string, string> | undefined;
  if (tags?.rotate) return Math.abs(Number(tags.rotate));
  const sd = (v.side_data_list as Record<string, unknown>[] | undefined)?.find((s) => "rotation" in s);
  return sd ? Math.abs(Number(sd.rotation)) : 0;
}

export function parseRate(r: string): number {
  const [n, d] = r.split("/").map(Number);
  if (!d) return n || 0;
  return Math.round((n / d) * 1000) / 1000;
}

/** media_scenes: FFmpeg scene-score cut detection. */
export async function detectScenes(file: string, threshold = 0.3) {
  if (!(threshold > 0 && threshold < 1)) throw new Error("threshold must be between 0 and 1");
  const info = await probe(file);
  if (info.kind !== "video") throw new Error(`${file} is not a video (${info.kind})`);
  const r = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-an", "-vf", `select='gt(scene,${threshold})',showinfo`, "-f", "null", "-"]);
  const cuts: number[] = [];
  for (const m of r.stderr.matchAll(/Parsed_showinfo.*?pts_time:\s*([0-9.]+)/g)) cuts.push(Math.round(Number(m[1]) * 1000));
  const bounds = [0, ...cuts.filter((c) => c > 0 && c < info.duration_ms), info.duration_ms];
  const scenes = [];
  for (let i = 0; i < bounds.length - 1; i++) scenes.push({ index: i, start_ms: bounds[i], end_ms: bounds[i + 1], duration_ms: bounds[i + 1] - bounds[i] });
  return { file, threshold, cuts_ms: cuts, scenes };
}
