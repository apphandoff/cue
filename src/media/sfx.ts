// cue v0.2 — local, zero-credit sound library: 10 categories of procedurally synthesized, mastered SFX + music beds
// (rendered once to .cue/sfx/<category>/<name>.wav, deterministic) plus any audio the user drops into assets/sfx/.
import fs from "node:fs";
import path from "node:path";
import { cueDir, ensureDir } from "../store.js";
import { AUDIO_EXT, probe } from "./ffprobe.js";

export const SFX_CATEGORIES = ["whoosh", "impact", "riser", "click", "pop", "transition", "ambience", "ui", "music", "foley"] as const;
export type SfxCategory = (typeof SFX_CATEGORIES)[number];
const SR = 48000;
const LIB_VERSION = 3;

// ───────────── DSP primitives ─────────────

function rng(seed: number) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return (s / 0xffffffff) * 2 - 1; }; }

/** RBJ biquad, coefficients recomputed per call when f changes (cheap enough offline). */
class Biquad {
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  private b0 = 1; private b1 = 0; private b2 = 0; private a1 = 0; private a2 = 0;
  constructor(private type: "lp" | "hp" | "bp" | "peak" | "lowshelf", private q = 0.707, private gainDb = 0) {}
  set(f: number) {
    const w = (2 * Math.PI * Math.min(f, SR * 0.45)) / SR, cs = Math.cos(w), sn = Math.sin(w), al = sn / (2 * this.q), A = Math.pow(10, this.gainDb / 40);
    let b0 = 0, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
    if (this.type === "lp") { b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = b0; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
    else if (this.type === "hp") { b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = b0; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
    else if (this.type === "bp") { b0 = al; b1 = 0; b2 = -al; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
    else if (this.type === "peak") { b0 = 1 + al * A; b1 = -2 * cs; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * cs; a2 = 1 - al / A; }
    else { const sq = 2 * Math.sqrt(A) * al; b0 = A * (A + 1 - (A - 1) * cs + sq); b1 = 2 * A * (A - 1 - (A + 1) * cs); b2 = A * (A + 1 - (A - 1) * cs - sq); a0 = A + 1 + (A - 1) * cs + sq; a1 = -2 * (A - 1 + (A + 1) * cs); a2 = A + 1 + (A - 1) * cs - sq; }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0;
    return this;
  }
  run(x: number) { const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2; this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y; return y; }
}

/** Small Schroeder/Freeverb-style stereo reverb for tails. */
function reverb(L: Float32Array, R: Float32Array, size: number, mix: number, damp = 0.4) {
  const combs = [1557, 1617, 1491, 1422, 1277, 1356, 1188, 1116].map((n) => Math.round(n * size * (SR / 44100)));
  const aps = [556, 441, 341, 225].map((n) => Math.round(n * (SR / 44100)));
  const proc = (inp: Float32Array, spread: number) => {
    const out = new Float32Array(inp.length);
    const bufs = combs.map((n) => ({ b: new Float32Array(n + spread), i: 0, f: 0 }));
    for (let i = 0; i < inp.length; i++) {
      let s = 0;
      for (const c of bufs) { const y = c.b[c.i]; c.f = y * (1 - damp) + c.f * damp; c.b[c.i] = inp[i] * 0.015 + c.f * 0.84; c.i = (c.i + 1) % c.b.length; s += y; }
      out[i] = s;
    }
    for (const n of aps) { const b = new Float32Array(n + spread); let k = 0; for (let i = 0; i < out.length; i++) { const bo = b[k]; const y = -out[i] + bo; b[k] = out[i] + bo * 0.5; k = (k + 1) % b.length; out[i] = y; } }
    return out;
  };
  const wl = proc(L, 0), wr = proc(R, 23);
  for (let i = 0; i < L.length; i++) { L[i] = L[i] * (1 - mix * 0.5) + wl[i] * mix; R[i] = R[i] * (1 - mix * 0.5) + wr[i] * mix; }
}

interface Buf { L: Float32Array; R: Float32Array }
const make = (sec: number): Buf => ({ L: new Float32Array(Math.round(sec * SR)), R: new Float32Array(Math.round(sec * SR)) });
const smooth = (x: number) => x * x * (3 - 2 * x);

/** Peak-normalize to -1 dBFS with a gentle tanh safety, 3 ms de-click fades. */
function master(b: Buf, peakDb = -1): Buf {
  let mx = 1e-9;
  for (let i = 0; i < b.L.length; i++) mx = Math.max(mx, Math.abs(b.L[i]), Math.abs(b.R[i]));
  const g = Math.pow(10, peakDb / 20) / mx;
  const fade = Math.round(0.003 * SR);
  for (let i = 0; i < b.L.length; i++) {
    const e = Math.min(1, i / fade, (b.L.length - 1 - i) / fade);
    b.L[i] = Math.tanh(b.L[i] * g * 1.05) * 0.96 * e; b.R[i] = Math.tanh(b.R[i] * g * 1.05) * 0.96 * e;
  }
  return b;
}

function writeWav(file: string, b: Buf) {
  const n = b.L.length, buf = Buffer.alloc(44 + n * 4);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 4, 4); buf.write("WAVE", 8); buf.write("fmt ", 12); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) { buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, b.L[i])) * 32767), 44 + i * 4); buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, b.R[i])) * 32767), 46 + i * 4); }
  fs.writeFileSync(file, buf);
}

// ───────────── instruments ─────────────

/** Filtered-noise whoosh: band-pass sweep with bell envelope and stereo travel. */
function whoosh(dur: number, f0: number, f1: number, q: number, seed: number, travel = 0.8): Buf {
  const b = make(dur), r = rng(seed), bpL = new Biquad("bp", q), bpR = new Biquad("bp", q), lp = new Biquad("lp", 0.7);
  const n = b.L.length;
  for (let i = 0; i < n; i++) {
    const p = i / n;
    const env = Math.pow(Math.sin(Math.PI * Math.pow(p, 0.8)), 2.2);
    const f = f0 * Math.pow(f1 / f0, smooth(p));
    if (i % 32 === 0) { bpL.set(f); bpR.set(f * 1.06); lp.set(f * 3); }
    const x = lp.run(r());
    const pan = (p - 0.5) * travel;
    b.L[i] = bpL.run(x) * env * (1 - pan); b.R[i] = bpR.run(x) * env * (1 + pan);
  }
  reverb(b.L, b.R, 0.6, 0.18);
  return master(b);
}

function impact(dur: number, fHi: number, fLo: number, noise: number, seed: number, verb: number): Buf {
  const b = make(dur), r = rng(seed), lp = new Biquad("lp", 0.8).set(2400), hp = new Biquad("hp", 0.7).set(30);
  let ph = 0;
  const n = b.L.length;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const f = fLo + (fHi - fLo) * Math.exp(-t * 18);
    ph += (2 * Math.PI * f) / SR;
    const body = Math.sin(ph) * Math.exp(-t * 4.2) * Math.min(1, t / 0.002);
    const crack = lp.run(r()) * noise * Math.exp(-t * 30);
    const s = hp.run(Math.tanh((body * 1.4 + crack) * 1.3));
    b.L[i] = s; b.R[i] = s;
  }
  reverb(b.L, b.R, 1.1, verb, 0.55);
  return master(b);
}

function riser(dur: number, seed: number, tonal: boolean): Buf {
  const b = make(dur), r = rng(seed), lpL = new Biquad("lp", 1.6), lpR = new Biquad("lp", 1.6), hp = new Biquad("hp", 0.7).set(90);
  const n = b.L.length;
  const ph = [0, 0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    const p = i / n, t = i / SR;
    const env = Math.pow(p, 1.8) * Math.min(1, (n - i) / (0.02 * SR));
    if (i % 32 === 0) { lpL.set(300 + 9000 * Math.pow(p, 2)); lpR.set(320 + 9400 * Math.pow(p, 2)); }
    let tone = 0;
    if (tonal) {
      const base = 110 * Math.pow(4, p);
      [1, 1.003, 0.997, 2, 1.5].forEach((m, k) => { ph[k] += (2 * Math.PI * base * m) / SR; tone += (((ph[k] / Math.PI) % 2) - 1) * (k > 2 ? 0.25 : 0.4); });
    }
    const x = r() * (tonal ? 0.35 : 1) + tone * 0.5 + Math.sin(2 * Math.PI * 6 * t * (1 + p * 3)) * 0.05;
    b.L[i] = hp.run(lpL.run(x)) * env; b.R[i] = lpR.run(x) * env;
  }
  reverb(b.L, b.R, 0.9, 0.25);
  return master(b);
}

function click(dur: number, f: number, seed: number, decay: number): Buf {
  const b = make(dur), r = rng(seed), bp = new Biquad("bp", 3).set(f), hp = new Biquad("hp", 0.7).set(400);
  for (let i = 0; i < b.L.length; i++) { const t = i / SR; const s = hp.run(bp.run(r()) * Math.exp(-t * decay) + Math.sin(2 * Math.PI * f * 0.5 * t) * Math.exp(-t * decay * 1.6) * 0.3); b.L[i] = s; b.R[i] = s; }
  return master(b, -3);
}

function pop(dur: number, fHi: number, fLo: number, seed: number): Buf {
  const b = make(dur), r = rng(seed), lp = new Biquad("lp", 0.7).set(6000);
  let ph = 0;
  for (let i = 0; i < b.L.length; i++) {
    const t = i / SR;
    ph += (2 * Math.PI * (fLo + (fHi - fLo) * Math.exp(-t * 55))) / SR;
    const s = lp.run(Math.sin(ph) * Math.exp(-t * 26) * Math.min(1, t / 0.0015) + r() * 0.04 * Math.exp(-t * 200));
    b.L[i] = s; b.R[i] = s;
  }
  reverb(b.L, b.R, 0.4, 0.08);
  return master(b, -2);
}

/** Soft bell / marimba voice: inharmonic partials with per-partial decay, rounded attack (no harsh sine beep). */
function bell(b: Buf, at: number, f: number, amp: number, decay: number, pan = 0, partials: Array<[number, number, number]> = [[1, 1, 1], [2.0, 0.35, 1.8], [3.01, 0.12, 2.6], [4.17, 0.05, 3.5]]) {
  const s0 = Math.round(at * SR), len = Math.min(b.L.length - s0, Math.round(SR * (4 / decay + 0.1)));
  for (let i = 0; i < len; i++) {
    const t = i / SR;
    const att = 1 - Math.exp(-t / 0.004);
    let v = 0;
    for (const [m, a, d] of partials) v += Math.sin(2 * Math.PI * f * m * t) * a * Math.exp(-t * decay * d);
    v *= amp * att;
    b.L[s0 + i] += v * (1 - pan * 0.6); b.R[s0 + i] += v * (1 + pan * 0.6);
  }
}

function uiTone(notes: Array<[number, number]>, dur: number, decay: number): Buf {
  const b = make(dur);
  notes.forEach(([at, f], k) => bell(b, at, f, 0.5, decay, k % 2 ? 0.3 : -0.3));
  const lp = [new Biquad("lp", 0.7).set(5200), new Biquad("lp", 0.7).set(5200)];
  for (let i = 0; i < b.L.length; i++) { b.L[i] = lp[0].run(b.L[i]); b.R[i] = lp[1].run(b.R[i]); }
  reverb(b.L, b.R, 0.8, 0.22);
  return master(b, -3);
}

function ambience(dur: number, seed: number, cutoff: number, hum: number): Buf {
  const b = make(dur), r = rng(seed), lpL = new Biquad("lp", 0.6).set(cutoff), lpR = new Biquad("lp", 0.6).set(cutoff * 1.1);
  let pl = 0, pr = 0;
  for (let i = 0; i < b.L.length; i++) {
    const t = i / SR;
    pl = 0.997 * pl + 0.03 * r(); pr = 0.997 * pr + 0.03 * r(); // brown-ish
    const sw = 0.7 + 0.3 * Math.sin(2 * Math.PI * 0.07 * t);
    b.L[i] = lpL.run(pl * 6 + r() * 0.05) * sw + Math.sin(2 * Math.PI * 55 * t) * hum;
    b.R[i] = lpR.run(pr * 6 + r() * 0.05) * sw + Math.sin(2 * Math.PI * 55 * t + 0.4) * hum;
  }
  // loop-friendly: crossfade tail into head
  const xf = Math.round(0.5 * SR);
  for (let i = 0; i < xf; i++) { const k = i / xf; b.L[i] = b.L[i] * k + b.L[b.L.length - xf + i] * (1 - k); b.R[i] = b.R[i] * k + b.R[b.R.length - xf + i] * (1 - k); }
  const out = { L: b.L.slice(0, b.L.length - xf), R: b.R.slice(0, b.R.length - xf) };
  return master(out, -12);
}

/** 120 BPM-style music bed: four-on-floor kick, swung hats, sub bass and a warm detuned pad progression. */
function musicBed(bpm: number, bars: number, chords: number[][], seed: number, style: "pulse" | "lofi" | "cinematic"): Buf {
  const beat = 60 / bpm, dur = bars * 4 * beat;
  const b = make(dur), r = rng(seed);
  const n = b.L.length;
  // pad: detuned saws → slow lowpass, per-chord envelopes
  const lpL = new Biquad("lp", 0.9), lpR = new Biquad("lp", 0.9);
  const phases = new Float64Array(32);
  const barLen = 4 * beat;
  for (let i = 0; i < n; i++) {
    const t = i / SR, bar = Math.floor(t / barLen), inBar = t - bar * barLen;
    const ch = chords[bar % chords.length];
    const env = Math.min(1, inBar / 0.35) * (0.75 + 0.25 * Math.cos((2 * Math.PI * inBar) / barLen));
    if (i % 64 === 0) { const sweep = style === "cinematic" ? 900 + 700 * Math.sin(t * 0.4) : 1400 + 500 * Math.sin(t * 0.8); lpL.set(sweep); lpR.set(sweep * 1.05); }
    let sl = 0, sr = 0;
    ch.forEach((midi, k) => {
      const f = 440 * Math.pow(2, (midi - 69) / 12);
      for (let d = 0; d < 2; d++) {
        const idx = k * 2 + d;
        phases[idx] += (2 * Math.PI * f * (d ? 1.004 : 0.996)) / SR;
        const saw = ((phases[idx] / Math.PI) % 2) - 1;
        if (d) sr += saw; else sl += saw;
      }
    });
    b.L[i] = lpL.run(sl) * 0.09 * env; b.R[i] = lpR.run(sr) * 0.09 * env;
  }
  const add = (at: number, fn: (t: number) => number, len: number, pan = 0) => {
    const s0 = Math.round(at * SR), m = Math.min(n - s0, Math.round(len * SR));
    for (let i = 0; i < m; i++) { const v = fn(i / SR); b.L[s0 + i] += v * (1 - pan); b.R[s0 + i] += v * (1 + pan); }
  };
  const hatHp = new Biquad("hp", 0.7).set(7000);
  const steps = bars * 16;
  for (let s = 0; s < steps; s++) {
    const t = s * (beat / 4) + (s % 2 ? (style === "lofi" ? beat * 0.06 : beat * 0.02) : 0);
    const bar = Math.floor(s / 16), root = chords[bar % chords.length][0] - 24;
    if (s % 4 === 0 && (style !== "cinematic" || s % 8 === 0)) {
      let ph = 0;
      add(t, (u) => { ph += (2 * Math.PI * (48 + 110 * Math.exp(-u * 32))) / SR; return Math.tanh(Math.sin(ph) * 1.6) * Math.exp(-u * 6.5) * 0.85; }, 0.45);
    }
    if (style !== "cinematic" && s % 2 === 0) { const open = s % 8 === 6; add(t, (u) => hatHp.run(r()) * Math.exp(-u * (open ? 18 : 60)) * (s % 4 === 2 ? 0.16 : 0.09), open ? 0.25 : 0.08, 0.25); }
    if (style !== "cinematic" && s % 8 === 4) add(t, (u) => (r() * 0.5 * Math.exp(-u * 22) + Math.sin(2 * Math.PI * 190 * u) * Math.exp(-u * 28) * 0.4) * 0.5, 0.25, -0.1);
    if (s % 4 === 2 || (style === "cinematic" && s % 16 === 0)) {
      const f = 440 * Math.pow(2, (root - 69) / 12);
      let ph = 0;
      add(t, (u) => { ph += (2 * Math.PI * f) / SR; return (Math.sin(ph) + 0.25 * Math.sin(2 * ph)) * Math.min(1, u / 0.01) * Math.exp(-u * 3) * 0.32; }, beat * 1.5);
    }
  }
  if (style !== "pulse") reverb(b.L, b.R, 1.0, style === "cinematic" ? 0.35 : 0.18);
  else reverb(b.L, b.R, 0.7, 0.12);
  // gentle bus glue + low cut
  const hpL = new Biquad("hp", 0.7).set(28), hpR = new Biquad("hp", 0.7).set(28);
  for (let i = 0; i < n; i++) { b.L[i] = hpL.run(b.L[i]); b.R[i] = hpR.run(b.R[i]); }
  return master(b, -1.5);
}

function foleyTyping(dur: number, seed: number): Buf {
  const b = make(dur), r = rng(seed);
  let t = 0.05;
  while (t < dur - 0.1) {
    const f = 1800 + r() * 600, bp = new Biquad("bp", 4).set(f), s0 = Math.round(t * SR), pan = r() * 0.3;
    for (let i = 0; i < Math.round(0.04 * SR) && s0 + i < b.L.length; i++) { const v = bp.run(r()) * Math.exp(-(i / SR) * 140) * (0.6 + 0.2 * r()); b.L[s0 + i] += v * (1 - pan); b.R[s0 + i] += v * (1 + pan); }
    t += 0.07 + Math.abs(r()) * 0.12;
  }
  reverb(b.L, b.R, 0.3, 0.1);
  return master(b, -4);
}

function paper(dur: number, seed: number): Buf {
  const b = make(dur), r = rng(seed), bp = new Biquad("bp", 0.9);
  for (let i = 0; i < b.L.length; i++) { const p = i / b.L.length; if (i % 32 === 0) bp.set(2500 + 3000 * p); const env = Math.pow(Math.sin(Math.PI * p), 1.5) * (0.6 + 0.4 * Math.abs(r())); const s = bp.run(r()) * env; b.L[i] = s * (1.2 - p); b.R[i] = s * (0.8 + p); }
  return master(b, -3);
}

const C = (n: string) => ({ C: 60, D: 62, E: 64, F: 65, G: 67, A: 69, B: 71 } as Record<string, number>)[n];

interface Entry { name: string; category: SfxCategory; tags: string[]; make: () => Buf }
const LIBRARY: Entry[] = [
  { name: "whoosh_soft", category: "whoosh", tags: ["air", "swipe", "smooth", "subtle"], make: () => whoosh(0.9, 500, 2600, 1.2, 11) },
  { name: "whoosh_fast", category: "whoosh", tags: ["swish", "quick", "pass", "speed"], make: () => whoosh(0.45, 900, 5200, 1.4, 12, 1) },
  { name: "whoosh_deep", category: "whoosh", tags: ["low", "heavy", "cinematic", "swoosh"], make: () => whoosh(1.4, 180, 1400, 0.9, 13, 0.6) },
  { name: "whoosh_reverse", category: "whoosh", tags: ["suck", "reverse", "inhale", "pre"], make: () => { const w = whoosh(1.1, 3000, 400, 1.1, 14); w.L.reverse(); w.R.reverse(); return w; } },
  { name: "impact_boom", category: "impact", tags: ["sub", "drop", "hit", "cinematic", "trailer"], make: () => impact(2.2, 160, 38, 0.7, 21, 0.35) },
  { name: "impact_punch", category: "impact", tags: ["hit", "kick", "punchy", "short"], make: () => impact(0.7, 240, 55, 0.9, 22, 0.12) },
  { name: "impact_thud", category: "impact", tags: ["soft", "land", "drop", "low"], make: () => impact(1.0, 120, 45, 0.3, 23, 0.2) },
  { name: "riser_noise", category: "riser", tags: ["build", "sweep", "tension", "up"], make: () => riser(2.5, 31, false) },
  { name: "riser_tonal", category: "riser", tags: ["build", "synth", "tension", "pitch"], make: () => riser(3, 32, true) },
  { name: "click_soft", category: "click", tags: ["tap", "ui", "button", "tick"], make: () => click(0.12, 3200, 41, 90) },
  { name: "click_mech", category: "click", tags: ["key", "mechanical", "switch"], make: () => click(0.15, 2100, 42, 60) },
  { name: "tick_clock", category: "click", tags: ["clock", "tick", "timer"], make: () => click(0.1, 4800, 43, 140) },
  { name: "pop_bubble", category: "pop", tags: ["bubble", "appear", "cute", "blip"], make: () => pop(0.25, 1100, 320, 51) },
  { name: "pop_low", category: "pop", tags: ["appear", "plop", "soft"], make: () => pop(0.3, 600, 180, 52) },
  { name: "transition_swell", category: "transition", tags: ["reverse", "cymbal", "swell", "into"], make: () => { const b = make(1.6), r = rng(61), hp = new Biquad("hp", 0.7).set(3000); for (let i = 0; i < b.L.length; i++) { const p = i / b.L.length; const s = hp.run(r()) * Math.pow(p, 3); b.L[i] = s; b.R[i] = s * 0.95; } reverb(b.L, b.R, 0.8, 0.2); return master(b); } },
  { name: "transition_glitch", category: "transition", tags: ["glitch", "digital", "stutter", "data"], make: () => { const b = make(0.6), r = rng(62); let hold = 0, v = 0; for (let i = 0; i < b.L.length; i++) { if (hold-- <= 0) { hold = Math.round((0.002 + Math.abs(r()) * 0.02) * SR); v = r() * (Math.abs(r()) > 0.6 ? 1 : 0.2); } const s = Math.round(v * 8) / 8 * Math.exp(-(i / SR) * 3); b.L[i] = s; b.R[i] = s * (r() > 0 ? 1 : 0.6); } const lp = new Biquad("lp", 0.7).set(7000), lp2 = new Biquad("lp", 0.7).set(7000); for (let i = 0; i < b.L.length; i++) { b.L[i] = lp.run(b.L[i]); b.R[i] = lp2.run(b.R[i]); } return master(b, -3); } },
  { name: "room_tone", category: "ambience", tags: ["room", "bed", "air", "loop"], make: () => ambience(8.5, 71, 900, 0) },
  { name: "city_far", category: "ambience", tags: ["city", "traffic", "distant", "loop"], make: () => ambience(8.5, 72, 600, 0.004) },
  { name: "ui_notify", category: "ui", tags: ["notification", "chime", "alert", "success"], make: () => uiTone([[0, 659.25], [0.11, 987.77]], 1.2, 6) },
  { name: "ui_confirm", category: "ui", tags: ["success", "confirm", "positive", "done"], make: () => uiTone([[0, 523.25], [0.08, 659.25], [0.16, 783.99]], 1.3, 6) },
  { name: "ui_soft_tap", category: "ui", tags: ["tap", "marimba", "select"], make: () => uiTone([[0, 880]], 0.6, 9) },
  { name: "bed_pulse_120", category: "music", tags: ["beat", "electronic", "upbeat", "loop", "120bpm", "drive"], make: () => musicBed(120, 8, [[C("A") - 12, 60, 64, 67], [C("F") - 12, 60, 65, 69], [C("C"), 64, 67, 71], [C("G") - 12, 62, 67, 71]], 81, "pulse") },
  { name: "bed_lofi_90", category: "music", tags: ["chill", "lofi", "relaxed", "loop", "90bpm"], make: () => musicBed(90, 4, [[62, 65, 69, 72], [55, 59, 62, 65], [60, 64, 67, 71], [57, 60, 64, 67]], 82, "lofi") },
  { name: "bed_cinematic_70", category: "music", tags: ["cinematic", "ambient", "emotional", "pad", "70bpm"], make: () => musicBed(70, 4, [[50, 57, 62, 65], [46, 53, 58, 62], [43, 50, 55, 58], [45, 52, 57, 61]], 83, "cinematic") },
  { name: "typing", category: "foley", tags: ["keyboard", "type", "computer"], make: () => foleyTyping(2.5, 91) },
  { name: "paper_swipe", category: "foley", tags: ["paper", "page", "slide", "swipe"], make: () => paper(0.5, 92) },
];

export const studioSfx = ["camera_shutter","whoosh","pop","tick","crack","boom","glitch","riser","shimmer"] as const;
export type StudioSfx = typeof studioSfx[number];

// Each hit has a reproducible variation. The shutter is a spring-loaded curtain
// and mirror return, while the crack is a tight packet of irregular fractures.
function synthHit(name:StudioSfx, seed:number):Buf {
  const r=rng(seed^0x56a9fc21);
  const detune=2**(r()*.095);
  switch(name) {
    case "whoosh": return whoosh(.52+.055*r(),410*detune,4700*detune,1.18,seed+19,.87);
    case "pop": return pop(.29,1040*detune,284*detune,seed+27);
    case "tick": return click(.11,3560*detune,seed+13,125);
    case "boom": return impact(1.56,164*detune,45*detune,.24,seed+43,.37);
    case "riser": return riser(1.37,seed+37,true);
    case "shimmer": {
      const b=make(1.63);
      for(let n=0;n<10;n++) bell(b,.021*n+.008*Math.abs(r()),detune*880*2**([0,7,12,16,19,24][n%6]/12),.3/(1+n*.14),4+.8*r(),r()*.85);
      reverb(b.L,b.R,.75,.29);
      return master(b,-3);
    }
    case "glitch": {
      const b=make(.36),bp=new Biquad("bp",.75).set(2400*detune);
      let next=0,word=0,skip=0;
      for(let i=0;i<b.L.length;i++) {
        if(i>=next) {next+=Math.round(SR*(.021+.016*r()));skip=Math.round(5+4*r());}
        if(i%skip===0) word=Math.round(7*r())/7;
        const v=bp.run(word)*(next-i>99?1:.07)*Math.exp(-i*9/SR);
        b.L[i]=v;b.R[i]=i>87?.83*b.L[i-87]:0;
      }
      return master(b,-3);
    }
    case "camera_shutter":
    case "crack": {
      const shutter=name==="camera_shutter", b=make(shutter?.39:.28);
      const events=shutter?[0,.005,.018,.068+.004*r(),.081,.123]:[0,.002,.004,.006,.011,.018,.025,.04];
      events.forEach((at,j)=>{
        const f=(shutter?[1130,3850,630,2540,916,680][j]:2700+2200*r())*detune;
        const bp=new Biquad("bp",shutter?1.5:.65).set(f);
        const offset=Math.floor(at*SR),pan=r()*.18;
        for(let i=offset;i<b.L.length;i++) {
          const t=(i-offset)/SR;
          const v=(bp.run(r())+.17*Math.sin(2*Math.PI*f*.45*t))*Math.exp(-t*(shutter?108:226))*(shutter?[.74,.58,1,.91,.55,.24][j]:Math.exp(-.31*j));
          b.L[i]+=v*(1-pan);b.R[i]+=v*(1+pan);
        }
      });
      reverb(b.L,b.R,.24,.12);
      return master(b,-2);
    }
  }
}

export function studioHit(root:string,name:StudioSfx,seed:number) {
  const file=path.join(ensureDir(cueDir(root,"sfx","studio")),`${name}-${seed}.wav`);
  if(!fs.existsSync(file)) writeWav(file,synthHit(name,seed));
  return path.relative(root,file).replaceAll("\\","/");
}

export function sfxDir(root: string) { return cueDir(root, "sfx"); }

/** Render (once) and return every library sound as { src (project-relative), name, category, tags, duration_ms }. */
export async function sfxLibrary(root: string): Promise<Array<{ src: string; name: string; category: string; duration_ms: number; tags: string[] }>> {
  const dir = sfxDir(root);
  const stamp = path.join(dir, `.v${LIB_VERSION}`);
  const out: Array<{ src: string; name: string; category: string; duration_ms: number; tags: string[] }> = [];
  const fresh = !fs.existsSync(stamp);
  for (const e of LIBRARY) {
    const f = path.join(ensureDir(path.join(dir, e.category)), `${e.name}.wav`);
    if (fresh || !fs.existsSync(f)) writeWav(f, e.make());
    const bytes = fs.statSync(f).size - 44;
    out.push({ src: path.relative(root, f).split(path.sep).join("/"), name: e.name, category: e.category, duration_ms: Math.round((bytes / 4 / SR) * 1000), tags: e.tags });
  }
  if (fresh) fs.writeFileSync(stamp, "");
  // user sounds: assets/sfx/<category?>/<file>
  const user = path.join(root, "assets", "sfx");
  const walk = (d: string): string[] => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((x) => x.isDirectory() ? walk(path.join(d, x.name)) : [path.join(d, x.name)]) : [];
  for (const f of walk(user)) {
    if (!AUDIO_EXT.has(path.extname(f).toLowerCase())) continue;
    const rel = path.relative(root, f).split(path.sep).join("/");
    const words = path.basename(f, path.extname(f)).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const parent = path.basename(path.dirname(f)).toLowerCase();
    const category = (SFX_CATEGORIES as readonly string[]).includes(parent) ? parent : SFX_CATEGORIES.find((c) => words.includes(c)) ?? "foley";
    out.push({ src: rel, name: words.join("_"), category, duration_ms: (await probe(f)).duration_ms, tags: words });
  }
  return out;
}

export async function searchSounds(root: string, query: string, category?: string, limit = 20) {
  const lib = await sfxLibrary(root);
  if (category && !(SFX_CATEGORIES as readonly string[]).includes(category)) throw new Error(`unknown sound category "${category}" (have: ${SFX_CATEGORIES.join(", ")})`);
  const q = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return lib
    .filter((s) => !category || s.category === category)
    .map((s) => {
      const hay = [s.name, s.category, ...s.tags].join(" ");
      const score = q.reduce((acc, w) => acc + (s.category === w ? 3 : 0) + (s.tags.includes(w) ? 2 : 0) + (hay.includes(w) ? 1 : 0), 0);
      return { s, score };
    })
    .filter((x) => !q.length || x.score > 0)
    .sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name))
    .slice(0, limit)
    .map((x) => x.s);
}
