// cue v0.2 — hidden-channel signal bus: 10 ms analysis tracks (FFT bands sub/bass/mid/high, rms, beat onsets, speech envelope)
// cached per file in .cue/cache/signals/, plus a deterministic sampler that applies smoothing / attack / release per binding.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cueDir, ensureDir } from "../store.js";
import {fileStamp} from "../file-identity.js";
import { run } from "./ffprobe.js";
import type { SignalSampler } from "../math.js";
import { pieceLayout, shotOffsets, soundStart, videoSourceMs } from "../math.js";
import { walkItems, type Binding, type Project, type VideoItem } from "../schema.js";

export const HOP_MS = 10;
export const SIGNAL_RATE = 44100;
const FFT_N = 2048;
export const BANDS = { sub: [20, 60], bass: [60, 250], mid: [250, 4000], high: [4000, 16000] } as const;
const SIGNALS_VERSION = 3;

export interface SignalTracks {
  version: number;
  hop_ms: number;
  duration_ms: number;
  rms: Float32Array; sub: Float32Array; bass: Float32Array; mid: Float32Array; high: Float32Array;
  onset: Float32Array; speech: Float32Array;
  onsets_ms: number[];
}

// ───────────── FFT (in-place radix-2) ─────────────

const REV = new Uint32Array(FFT_N), TW_RE = new Float64Array(FFT_N / 2), TW_IM = new Float64Array(FFT_N / 2);
for (let i = 0, j = 0; i < FFT_N; i++) { REV[i] = j; let bit = FFT_N >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; }
for (let k = 0; k < FFT_N / 2; k++) { TW_RE[k] = Math.cos((-2 * Math.PI * k) / FFT_N); TW_IM[k] = Math.sin((-2 * Math.PI * k) / FFT_N); }

function fft(re: Float64Array, im: Float64Array): void {
  const n = FFT_N;
  for (let i = 0; i < n; i++) { const j = REV[i]; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half, wr = TW_RE[k * step], wi = TW_IM[k * step];
        const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
}

function percentile(a: Float32Array, p: number): number {
  const s = Float32Array.from(a).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))] || 0;
}
function normalize(a: Float32Array, floorDb = -60): Float32Array {
  // energies → dB → 0..1 against the 97th percentile, with a floor
  const db = a.map((v) => 10 * Math.log10(v + 1e-12));
  const top = percentile(db, 0.97), lo = Math.max(floorDb, top - 48);
  return db.map((v) => Math.min(1, Math.max(0, (v - lo) / Math.max(1e-6, top - lo))));
}

/** Analyze decoded mono float PCM into 10 ms tracks. */
export function analyzePcm(pcm: Float32Array, rate = SIGNAL_RATE): SignalTracks {
  const hop = Math.round((rate * HOP_MS) / 1000);
  const frames = Math.max(1, Math.ceil(pcm.length / hop));
  const win = new Float64Array(FFT_N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_N - 1)));
  const bin = (hz: number) => Math.min(FFT_N / 2, Math.max(1, Math.round((hz * FFT_N) / rate)));
  const bandBins = Object.fromEntries(Object.entries(BANDS).map(([k, [a, b]]) => [k, [bin(a), bin(b)]])) as Record<keyof typeof BANDS, [number, number]>;
  const speechBins = [bin(300), bin(3400)];
  const raw = { rms: new Float32Array(frames), sub: new Float32Array(frames), bass: new Float32Array(frames), mid: new Float32Array(frames), high: new Float32Array(frames), speech: new Float32Array(frames), flux: new Float32Array(frames) };
  const re = new Float64Array(FFT_N), im = new Float64Array(FFT_N);
  let prevMag = new Float64Array(FFT_N / 2);
  let mag = new Float64Array(FFT_N / 2);
  const fluxTop = bin(8000);
  for (let f = 0; f < frames; f++) {
    const c = f * hop;
    let e = 0;
    for (let i = 0; i < hop; i++) { const v = pcm[c + i] ?? 0; e += v * v; }
    raw.rms[f] = e / hop;
    const start = c + (hop >> 1) - FFT_N / 2;
    for (let i = 0; i < FFT_N; i++) { re[i] = (pcm[start + i] ?? 0) * win[i]; im[i] = 0; }
    fft(re, im);
    let flux = 0;
    for (let k = 1; k < FFT_N / 2; k++) { const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]); mag[k] = m; const d = m - prevMag[k]; if (d > 0 && k < fluxTop) flux += d; }
    const sw = prevMag; prevMag = mag; mag = sw;
    raw.flux[f] = flux;
    for (const [name, [a, b]] of Object.entries(bandBins) as Array<[keyof typeof BANDS, [number, number]]>) { let s = 0; for (let k = a; k < b; k++) s += prevMag[k] * prevMag[k]; raw[name][f] = s / Math.max(1, b - a); }
    let sp = 0; for (let k = speechBins[0]; k < speechBins[1]; k++) sp += prevMag[k] * prevMag[k];
    raw.speech[f] = sp / (speechBins[1] - speechBins[0]);
  }
  // onsets: adaptive-threshold peak picking on spectral flux (median of ±150 ms × 1.5 + mean floor), 120 ms refractory
  const onsets: number[] = [];
  const W = 15;
  const fluxMean = raw.flux.reduce((s, v) => s + v, 0) / frames;
  for (let f = 1; f < frames - 1; f++) {
    const lo = Math.max(0, f - W), hi = Math.min(frames, f + W + 1);
    const local = Array.from(raw.flux.subarray(lo, hi)).sort((a, b) => a - b);
    const thr = local[Math.floor(local.length / 2)] * 1.5 + fluxMean * 0.4;
    if (raw.flux[f] > thr && raw.flux[f] >= raw.flux[f - 1] && raw.flux[f] > raw.flux[f + 1]) {
      const t = f * HOP_MS;
      if (!onsets.length || t - onsets[onsets.length - 1] >= 120) onsets.push(t);
    }
  }
  const onset = new Float32Array(frames);
  let oi = 0;
  for (let f = 0; f < frames; f++) {
    const t = f * HOP_MS;
    while (oi + 1 < onsets.length && onsets[oi + 1] <= t) oi++;
    onset[f] = onsets.length && onsets[oi] <= t ? Math.exp(-(t - onsets[oi]) / 120) : 0;
  }
  // speech envelope: speech-band energy, 50 ms smoothed, gated by its own floor
  const sp = normalize(raw.speech, -55);
  const speech = new Float32Array(frames);
  for (let f = 0; f < frames; f++) { let s = 0, n = 0; for (let k = Math.max(0, f - 2); k <= Math.min(frames - 1, f + 2); k++) { s += sp[k]; n++; } speech[f] = s / n; }
  return {
    version: SIGNALS_VERSION, hop_ms: HOP_MS, duration_ms: Math.round((pcm.length / rate) * 1000),
    rms: normalize(raw.rms), sub: normalize(raw.sub), bass: normalize(raw.bass), mid: normalize(raw.mid), high: normalize(raw.high),
    onset, speech, onsets_ms: onsets,
  };
}

export async function decodeFloat(file: string, rate = SIGNAL_RATE): Promise<Float32Array> {
  const r = await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(rate), "-f", "f32le", "-"]);
  const b = r.stdout;
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

const TRACK_KEYS = ["rms", "sub", "bass", "mid", "high", "onset", "speech"] as const;
function encode(t: SignalTracks): string {
  const o: Record<string, unknown> = { version: t.version, hop_ms: t.hop_ms, duration_ms: t.duration_ms, onsets_ms: t.onsets_ms };
  for (const k of TRACK_KEYS) o[k] = Buffer.from(Uint8Array.from(t[k], (v) => Math.round(v * 255))).toString("base64");
  return JSON.stringify(o);
}
function decode(s: string): SignalTracks | null {
  const o = JSON.parse(s);
  if (o.version !== SIGNALS_VERSION) return null;
  for (const k of TRACK_KEYS) o[k] = Float32Array.from(Buffer.from(o[k], "base64"), (v) => v / 255);
  return o as SignalTracks;
}

const mem = new Map<string, SignalTracks>();
/** Signal tracks for a media file (cached by file identity). */
export async function signalsFor(root: string, file: string): Promise<SignalTracks> {
  const key = crypto.createHash("sha1").update(`${path.resolve(file)}|${fileStamp(file)}|${SIGNALS_VERSION}`).digest("hex").slice(0, 20);
  const hit = mem.get(key);
  if (hit) return hit;
  const cache = path.join(ensureDir(cueDir(root, "cache", "signals")), `${key}.json`);
  if (fs.existsSync(cache)) { const d = decode(fs.readFileSync(cache, "utf8")); if (d) { mem.set(key, d); return d; } }
  const t = analyzePcm(await decodeFloat(file));
  fs.writeFileSync(cache, encode(t));
  mem.set(key, t);
  return t;
}

// ───────────── processing + sampling ─────────────

export function trackFor(t: SignalTracks, b: Binding): Float32Array {
  switch (b.source) {
    case "audio_fft": return t[b.band ?? "bass"];
    case "rms": return t.rms;
    case "beat_onsets": return t.onset;
    case "speech_envelope": return t.speech;
    default: return t.rms;
  }
}

/** Smoothing (centered moving average), then a one-pole attack/release follower — computed over the whole track once. */
export function processTrack(src: Float32Array, b: Pick<Binding, "smooth_ms" | "attack_ms" | "release_ms">): Float32Array {
  let x = src;
  const sw = Math.round((b.smooth_ms ?? 0) / HOP_MS);
  if (sw > 0) {
    const out = new Float32Array(x.length);
    let acc = 0;
    const half = Math.floor(sw / 2);
    const pref = new Float64Array(x.length + 1);
    for (let i = 0; i < x.length; i++) pref[i + 1] = pref[i] + x[i];
    for (let i = 0; i < x.length; i++) { const a = Math.max(0, i - half), z = Math.min(x.length, i + half + 1); out[i] = (pref[z] - pref[a]) / (z - a); }
    void acc;
    x = out;
  }
  const att = b.attack_ms ?? 0, rel = b.release_ms ?? 0;
  if (att > 0 || rel > 0) {
    const ka = att > 0 ? 1 - Math.exp(-HOP_MS / att) : 1, kr = rel > 0 ? 1 - Math.exp(-HOP_MS / rel) : 1;
    const out = new Float32Array(x.length);
    let env = x[0] ?? 0;
    for (let i = 0; i < x.length; i++) { const v = x[i]; env += (v > env ? ka : kr) * (v - env); out[i] = env; }
    x = out;
  }
  return x;
}

export function sampleTrack(tr: Float32Array, ms: number): number {
  if (!tr.length || ms < 0) return 0;
  const f = ms / HOP_MS, i = Math.floor(f);
  if (i >= tr.length - 1) return tr[tr.length - 1] ?? 0;
  const a = tr[i], b = tr[i + 1];
  return a + (b - a) * (f - i);
}

type Source = { file: string; map: (tGlobal: number) => number | null };

/**
 * The project's signal bus. load() analyzes every file referenced by bindings (sounds, video layers, or the mix via mixFile)
 * so that sample() is synchronous and pure during rendering.
 */
export class SignalBus implements SignalSampler {
  private tracks = new Map<string, SignalTracks>();
  private processed = new Map<string, Float32Array>();
  private sources = new Map<string, Source>();
  private mixFile: string | null = null;
  constructor(private root: string, private project: Project, private resolve: (src: string) => string) {}

  static bindingsOf(p: Project): Binding[] {
    const out: Binding[] = [];
    for (const s of [...p.shots, ...p.comps.flatMap((c) => c.shots)]) { out.push(...(s.bindings ?? [])); walkItems(s.items, (it) => out.push(...(it.bindings ?? []))); }
    return out.filter((b) => b.source !== "layer_prop");
  }

  async load(getMix?: () => Promise<string | null>): Promise<void> {
    const binds = SignalBus.bindingsOf(this.project);
    for (const b of binds) {
      if (!b.sound_id) {
        if (!this.mixFile && getMix) this.mixFile = await getMix();
        if (this.mixFile && !this.tracks.has(this.mixFile)) this.tracks.set(this.mixFile, await signalsFor(this.root, this.mixFile));
        continue;
      }
      const src = this.sourceOf(b.sound_id);
      if (src && !this.tracks.has(src.file)) this.tracks.set(src.file, await signalsFor(this.root, src.file));
    }
  }

  /** Global → source-local time mapping for a sound or a video layer. */
  private sourceOf(id: string): Source | null {
    const c = this.sources.get(id);
    if (c) return c;
    const p = this.project;
    const snd = p.sounds.find((s) => s.id === id);
    let src: Source | null = null;
    if (snd) {
      const st = soundStart(p, snd), sp = snd.speed ?? 1, trim = snd.trim_start_ms ?? 0;
      src = { file: this.resolve(snd.src), map: (t) => (t < st ? null : trim + (t - st) * sp) };
    } else {
      for (const o of shotOffsets(p)) {
        const shot = p.shots.find((s) => s.id === o.id)!;
        walkItems(shot.items, (it) => {
          if (it.id !== id || it.type !== "video" || src) return;
          const v = it as VideoItem;
          void pieceLayout;
          src = { file: this.resolve(v.src), map: (t) => { const local = t - o.start_ms; return local < v.start_ms || local >= v.end_ms ? null : videoSourceMs(v, local); } };
        });
        if (src) break;
      }
    }
    if (src) this.sources.set(id, src);
    return src;
  }

  sample(b: Binding, tGlobal: number): number {
    let file: string | null, local: number | null;
    if (b.sound_id) { const s = this.sourceOf(b.sound_id); if (!s) return 0; file = s.file; local = s.map(tGlobal); }
    else { file = this.mixFile; local = tGlobal; }
    if (!file || local === null) return 0;
    const t = this.tracks.get(file);
    if (!t) return 0;
    const key = `${file}|${b.source}|${b.band ?? ""}|${b.smooth_ms}|${b.attack_ms}|${b.release_ms}`;
    let tr = this.processed.get(key);
    if (!tr) { tr = processTrack(trackFor(t, b), b); this.processed.set(key, tr); }
    return sampleTrack(tr, local);
  }

  private spec = new Map<string, Float32Array>();
  /** Preload PCM for every spectrum layer (sound_id or the mix). */
  async loadSpectra(getMix?: () => Promise<string | null>): Promise<void> {
    const ids = new Set<string | undefined>();
    for (const s of [...this.project.shots, ...this.project.comps.flatMap((c) => c.shots)]) walkItems(s.items, (it) => { if (it.layer_fx?.spectrum) ids.add(it.layer_fx.spectrum.sound_id); });
    for (const id of ids) {
      if (id === undefined) { if (!this.mixFile && getMix) this.mixFile = await getMix(); if (this.mixFile) this.spec.set('', await spectrumPcm(this.mixFile)); continue; }
      const src = this.sourceOf(id);
      if (src) this.spec.set(id, await spectrumPcm(src.file));
    }
  }
  /** Spectrum bars for a sound/video (or the mix) at global ms. */
  spectrum(soundId: string | undefined, tGlobal: number, bars: number, smoothing?: number): number[] {
    const pcm = this.spec.get(soundId ?? '');
    if (!pcm) return new Array(bars).fill(0);
    let local: number | null = tGlobal;
    if (soundId) local = this.sourceOf(soundId)?.map(tGlobal) ?? null;
    if (local === null) return new Array(bars).fill(0);
    return spectrumAt(pcm, local, bars, smoothing);
  }

  /** Raw (unprocessed) onsets for a source (render_waveform beat markers / reverse_motion). */
  onsets(soundId?: string): number[] {
    const file = soundId ? this.sourceOf(soundId)?.file : this.mixFile;
    return file ? this.tracks.get(file)?.onsets_ms ?? [] : [];
  }
}

// ───────────── live spectrum (layer_fx.spectrum) ─────────────

const SPEC_RATE = 22050;
const pcmMem = new Map<string, Float32Array>();
const specRe = new Float64Array(FFT_N), specIm = new Float64Array(FFT_N);
const HANN = Float64Array.from({ length: FFT_N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_N - 1)));

/** Decoded mono PCM (22.05 kHz) for spectrum rendering, cached in memory. */
export async function spectrumPcm(file: string): Promise<Float32Array> {
  let p = pcmMem.get(file);
  if (!p) { p = await decodeFloat(file, SPEC_RATE); pcmMem.set(file, p); }
  return p;
}

/** `bars` log-spaced magnitudes (0..1) at source ms; smoothing averages the previous 0..240 ms of frames. */
export function spectrumAt(pcm: Float32Array, ms: number, bars: number, smoothing = 0.5): number[] {
  const frames = 1 + Math.round(smoothing * 6);
  const acc = new Float64Array(bars);
  for (let f = 0; f < frames; f++) {
    const center = Math.round(((ms - f * 40) / 1000) * SPEC_RATE);
    const start = center - FFT_N / 2;
    for (let i = 0; i < FFT_N; i++) { const j = start + i; specRe[i] = j >= 0 && j < pcm.length ? pcm[j] * HANN[i] : 0; specIm[i] = 0; }
    fft(specRe, specIm);
    const w = 1 / (1 + f);
    for (let b = 0; b < bars; b++) {
      const f0 = 40 * Math.pow(16000 / 40, b / bars), f1 = 40 * Math.pow(16000 / 40, (b + 1) / bars);
      const k0 = Math.max(1, Math.floor((f0 / SPEC_RATE) * FFT_N)), k1 = Math.max(k0 + 1, Math.ceil((f1 / SPEC_RATE) * FFT_N));
      let e = 0;
      for (let k = k0; k < k1 && k < FFT_N / 2; k++) e = Math.max(e, Math.hypot(specRe[k], specIm[k]));
      const db = 20 * Math.log10(e / (FFT_N / 4) + 1e-9);
      acc[b] += w * Math.min(1, Math.max(0, (db + 60) / 54));
    }
  }
  let wsum = 0;
  for (let f = 0; f < frames; f++) wsum += 1 / (1 + f);
  return Array.from(acc, (v) => +(v / wsum).toFixed(4));
}
