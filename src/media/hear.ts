// cue v0.1 — media_hear: word-level ASR (Groq Whisper → local whisper CLI → none), silence pauses, beat onsets.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cueDir, ensureDir } from "../store.js";
import { contentHash } from "./frames.js";
import { COMPACT_EN, compactEnglish } from "./compact-en.js";
import { probe, run } from "./ffprobe.js";

export interface Word { text: string; start_ms: number; end_ms: number }
export interface Pause { start_ms: number; end_ms: number; duration_ms: number }
export interface HearResult {
  file: string;
  duration_ms: number;
  has_audio: boolean;
  asr: "groq" | "whisper-cli" | "local" | "none";
  language?: string;
  model?: string;
  words: Word[];
  pauses: Pause[];
  beats_ms: number[];
  /** Non-silent spans (complement of pauses) — used as speech proxy for ducking when no ASR words exist. */
  voiced: Array<{ start_ms: number; end_ms: number }>;
  note?: string;
  cache: string;
}

export const HEAR_VERSION = 2;

export function hearCachePath(root: string, file: string, language?: string): string {
  return path.join(cueDir(root, "cache", "hear"), `${contentHash(file)}_${language ?? "auto"}_v${HEAR_VERSION}.json`);
}

/** Read a cached media_hear result without recomputing (null if absent). */
export function cachedHear(root: string, file: string, language?: string): HearResult | null {
  const f = hearCachePath(root, file, language);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8")) as HearResult;
  // fall back to any language variant for this file
  const dir = cueDir(root, "cache", "hear");
  if (!fs.existsSync(dir)) return null;
  const prefix = path.basename(f).split("_")[0];
  const any = fs.readdirSync(dir).find((n) => n.startsWith(prefix + "_") && n.endsWith(`_v${HEAR_VERSION}.json`));
  return any ? (JSON.parse(fs.readFileSync(path.join(dir, any), "utf8")) as HearResult) : null;
}

export async function hear(root: string, file: string, opts: { provider?: "auto" | "compact-en"; language?: string; noise_db?: number; min_silence_ms?: number } = {}): Promise<HearResult> {
  const cachePath = hearCachePath(root, file, opts.language);
  const compact = (opts.provider ?? process.env.CUE_ASR) === "compact-en";
  if (compact && opts.language && opts.language !== "en") throw new Error("compact-en supports English only");
  if (fs.existsSync(cachePath)) {
    const cached = JSON.parse(fs.readFileSync(cachePath, "utf8")) as HearResult;
    if (!compact || cached.model === COMPACT_EN || !cached.has_audio) return cached;
  }
  const noAsrPath = cachePath.replace(/\.json$/, ".noasr.json");
  if (!compact && fs.existsSync(noAsrPath) && !process.env.GROQ_API_KEY && !(await localAsrAvailable()) && (await run("sh", ["-c", "command -v whisper"], { allowFail: true })).code !== 0) {
    return JSON.parse(fs.readFileSync(noAsrPath, "utf8")) as HearResult;
  }
  ensureDir(path.dirname(cachePath));
  const info = await probe(file);
  const base: HearResult = { file, duration_ms: info.duration_ms, has_audio: info.has_audio, asr: "none", words: [], pauses: [], beats_ms: [], voiced: [], cache: cachePath };
  if (!info.has_audio) {
    base.note = "file has no audio stream";
    fs.writeFileSync(cachePath, JSON.stringify(base, null, 2));
    return base;
  }
  const pcm = await decodePcm(file, 16000);
  base.pauses = await detectPauses(file, opts.noise_db ?? -35, opts.min_silence_ms ?? 300, info.duration_ms);
  base.voiced = invertPauses(base.pauses, info.duration_ms);
  base.beats_ms = detectBeats(pcm, 16000);

  const notes: string[] = [];
  if (compact) {
    base.words = await compactEnglish(root, pcm);
    base.model = COMPACT_EN;
    base.asr = "local";
  } else if (process.env.GROQ_API_KEY) {
    try {
      base.words = await groqWords(file, opts.language);
      base.asr = "groq";
    } catch (e) {
      notes.push(`Groq ASR failed: ${(e as Error).message}`);
    }
  }
  if (base.asr === "none" && (await localAsrAvailable())) {
    const local = await transformersWords(file, opts.language).catch((e: Error) => { notes.push(`local ASR failed: ${e.message}`); return null; });
    if (local) { base.words = local; base.asr = "local"; }
  }
  if (base.asr === "none") {
    const local = await localWhisper(file, opts.language).catch((e: Error) => { notes.push(`local whisper failed: ${e.message}`); return null; });
    if (local) { base.words = local; base.asr = "whisper-cli"; }
  }
  if (base.asr === "none") {
    notes.push(`no ASR available (set GROQ_API_KEY, install @huggingface/transformers for offline Whisper, or the \`whisper\` CLI); returned pauses + beats only, words: []`);
  }
  if (notes.length) base.note = notes.join("; ");
  base.language = compact ? "en" : opts.language;
  // Only cache successful ASR runs or definitive no-ASR runs (so adding a key later re-runs ASR).
  if (base.asr !== "none") fs.writeFileSync(cachePath, JSON.stringify(base, null, 2));
  else fs.writeFileSync(cachePath.replace(/\.json$/, ".noasr.json"), JSON.stringify(base, null, 2));
  return base;
}

/** Same as hear() but also accepts the no-ASR cache. Used by tools that only need pauses/beats. */
export function cachedHearAny(root: string, file: string): HearResult | null {
  const c = cachedHear(root, file);
  if (c) return c;
  const dir = cueDir(root, "cache", "hear");
  if (!fs.existsSync(dir)) return null;
  const prefix = contentHash(file);
  const any = fs.readdirSync(dir).find((n) => n.startsWith(prefix + "_") && n.endsWith(".noasr.json"));
  return any ? (JSON.parse(fs.readFileSync(path.join(dir, any), "utf8")) as HearResult) : null;
}

export async function decodePcm(file: string, rate: number): Promise<Int16Array> {
  const r = await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(rate), "-f", "s16le", "-"]);
  const b = r.stdout;
  return new Int16Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 2));
}

export async function detectPauses(file: string, noiseDb: number, minMs: number, durationMs: number): Promise<Pause[]> {
  const r = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", `silencedetect=noise=${noiseDb}dB:d=${(minMs / 1000).toFixed(3)}`, "-f", "null", "-"]);
  const out: Pause[] = [];
  let start: number | null = null;
  for (const line of r.stderr.split("\n")) {
    const s = line.match(/silence_start:\s*(-?[0-9.]+)/);
    if (s) start = Math.max(0, Math.round(Number(s[1]) * 1000));
    const e = line.match(/silence_end:\s*([0-9.]+)/);
    if (e && start !== null) {
      const end = Math.round(Number(e[1]) * 1000);
      out.push({ start_ms: start, end_ms: end, duration_ms: end - start });
      start = null;
    }
  }
  if (start !== null) out.push({ start_ms: start, end_ms: durationMs, duration_ms: durationMs - start });
  return out;
}

export function invertPauses(pauses: Pause[], durationMs: number): Array<{ start_ms: number; end_ms: number }> {
  const out: Array<{ start_ms: number; end_ms: number }> = [];
  let cur = 0;
  for (const p of [...pauses].sort((a, b) => a.start_ms - b.start_ms)) {
    if (p.start_ms > cur) out.push({ start_ms: cur, end_ms: p.start_ms });
    cur = Math.max(cur, p.end_ms);
  }
  if (cur < durationMs) out.push({ start_ms: cur, end_ms: durationMs });
  return out.filter((v) => v.end_ms - v.start_ms >= 20);
}

/**
 * Beat / transient onsets from PCM RMS energy deltas:
 *  10 ms hops → log-energy → positive flux vs. the previous 30 ms → adaptive threshold
 *  (local mean + 1.5σ over ±0.5 s) → local maxima ≥ 120 ms apart, above the noise floor.
 */
export function detectBeats(pcm: Int16Array, rate: number): number[] {
  const hop = Math.round(rate / 100);
  const n = Math.floor(pcm.length / hop);
  if (n < 5) return [];
  const e = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) s += pcm[j] * pcm[j];
    const rms = Math.sqrt(s / hop) / 32768;
    e[i] = 20 * Math.log10(rms + 1e-6);
  }
  const flux = new Float64Array(n);
  for (let i = 3; i < n; i++) flux[i] = Math.max(0, e[i] - (e[i - 1] + e[i - 2] + e[i - 3]) / 3);
  const W = 50;
  const beats: number[] = [];
  let last = -1e9;
  for (let i = 3; i < n - 1; i++) {
    if (e[i] < -45) continue;
    let sum = 0, sq = 0, c = 0;
    for (let k = Math.max(0, i - W); k < Math.min(n, i + W); k++) { sum += flux[k]; sq += flux[k] * flux[k]; c++; }
    const mean = sum / c, sd = Math.sqrt(Math.max(0, sq / c - mean * mean));
    const thr = Math.max(3, mean + 1.5 * sd);
    if (flux[i] > thr && flux[i] >= flux[i - 1] && flux[i] >= flux[i + 1] && i * 10 - last >= 120) {
      beats.push(i * 10);
      last = i * 10;
    }
  }
  return beats;
}

async function groqWords(file: string, language?: string): Promise<Word[]> {
  const tmp = path.join(os.tmpdir(), `cue-asr-${process.pid}-${Date.now()}.flac`);
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "flac", tmp]);
  try {
    const form = new FormData();
    form.append("file", new Blob([fs.readFileSync(tmp)], { type: "audio/flac" }), "audio.flac");
    form.append("model", "whisper-large-v3-turbo");
    form.append("response_format", "verbose_json");
    form.append("timestamp_granularities[]", "word");
    if (language) form.append("language", language);
    const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST", headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` }, body: form,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const j = (await res.json()) as { words?: Array<{ word: string; start: number; end: number }> };
    return (j.words ?? []).map((w) => ({ text: w.word.trim(), start_ms: Math.round(w.start * 1000), end_ms: Math.round(w.end * 1000) })).filter((w) => w.text);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Offline Whisper (word timestamps) through transformers.js + onnxruntime-node; model cached under ~/.cache/huggingface.
 *  CUE_ASR=none disables it; CUE_ASR_MODEL picks the model (default onnx-community/whisper-base_timestamped). */
let asrAvail: boolean | null = null;
export async function localAsrAvailable(): Promise<boolean> {
  if (process.env.CUE_ASR === "none") return false;
  if (asrAvail === null) asrAvail = await import("@huggingface/transformers").then(() => true, () => false);
  return asrAvail;
}
type AsrPipe = (pcm: Float32Array, o: Record<string, unknown>) => Promise<{ chunks?: Array<{ text: string; timestamp: [number, number | null] }> }>;
let asrPipe: Promise<AsrPipe> | null = null;
async function transformersWords(file: string, language?: string): Promise<Word[]> {
  if (!asrPipe) asrPipe = (async () => {
    const { pipeline } = await import("@huggingface/transformers");
    return (await pipeline("automatic-speech-recognition", process.env.CUE_ASR_MODEL ?? "onnx-community/whisper-base_timestamped", { dtype: "fp32" })) as unknown as AsrPipe;
  })();
  const asr = await asrPipe;
  const r = await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"]);
  const b = r.stdout;
  const pcm = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.byteLength & ~3)));
  const out = await asr(pcm, { return_timestamps: "word", chunk_length_s: 30, stride_length_s: 5, ...(language ? { language } : {}) });
  const words: Word[] = [];
  for (const c of out.chunks ?? []) {
    const text = c.text.trim();
    if (!text) continue;
    const s = Math.round(c.timestamp[0] * 1000);
    const e = Math.max(s + 60, Math.round((c.timestamp[1] ?? c.timestamp[0] + 0.3) * 1000));
    words.push({ text, start_ms: s, end_ms: e });
  }
  // monotonic, non-overlapping
  for (let i = 1; i < words.length; i++) if (words[i].start_ms < words[i - 1].end_ms) words[i - 1].end_ms = Math.max(words[i - 1].start_ms + 30, words[i].start_ms);
  return words;
}

async function localWhisper(file: string, language?: string): Promise<Word[] | null> {
  const which = await run("sh", ["-c", "command -v whisper"], { allowFail: true });
  if (which.code !== 0) return null;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "cue-whisper-"));
  try {
    await run("whisper", [file, "--model", process.env.CUE_WHISPER_MODEL ?? "base", "--output_format", "json", "--word_timestamps", "True", "--output_dir", outDir, ...(language ? ["--language", language] : [])]);
    const jf = fs.readdirSync(outDir).find((f) => f.endsWith(".json"));
    if (!jf) return null;
    const j = JSON.parse(fs.readFileSync(path.join(outDir, jf), "utf8")) as { segments?: Array<{ words?: Array<{ word: string; start: number; end: number }> }> };
    return (j.segments ?? []).flatMap((s) => s.words ?? []).map((w) => ({ text: w.word.trim(), start_ms: Math.round(w.start * 1000), end_ms: Math.round(w.end * 1000) })).filter((w) => w.text);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}
