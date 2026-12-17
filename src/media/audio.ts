// cue v0.2 — FFmpeg audio engine: every audible stream (video pieces incl. reversed/varispeed, nested comps, sounds) →
// per-clip DSP rack (voice preset, 5-band EQ, DJ filter, distortion, compressor / sidechain, tempo-synced ping-pong delay,
// convolution reverb with synthetic IRs) + 7 automation lanes + pan → amix → loudnorm.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ease, evalLane, laneBlocks, pieceLayout, shotOffsets, soundStart, totalDuration } from "../math.js";
import { walkItems, type AudioFx, type Automation, type Comp, type Move, type Project, type VideoItem } from "../schema.js";
import { assetPath, cueDir, ensureDir } from "../store.js";
import { filterScriptArgs, probe, run } from "./ffprobe.js";
import {renderRamp,type WarpSegment} from "./varispeed.js";
import { hear } from "./hear.js";

export interface AudioInput {
  controls?: VideoItem["audio"];
  warp?: WarpSegment[];
  id: string;                  // sound id or video item id (sidechain key)
  label: string;               // "video:<item>#<piece>" | "sound:<id>"
  file: string;
  global_start_ms: number;
  trim_start_ms: number;
  trim_end_ms?: number;
  reversed: boolean;
  out_duration_ms: number;
  speed: number;
  volume: number;
  pan: number;
  lanes: { volume?: LaneSpec; pan?: LaneSpec };
  fade_in_ms: number;
  fade_out_ms: number;
  loop: boolean;
  duck?: { target_volume: number; attack_ms: number; release_ms: number };
  effects?: AudioFx;
  automation?: Automation;
  /** ms offset of this input's clock inside its owner's automation clock (pieces of one video share the item clock) */
  automation_offset_ms: number;
  is_speech_source: boolean;
}
/** A lane (moves) evaluated on the global clock. */
interface LaneSpec { rest: number; blocks: Move[]; offset_ms: number }

export interface Span { start_ms: number; end_ms: number }

const sec = (ms: number) => (ms / 1000).toFixed(4);

function atempoChain(speed: number): string[] {
  const out: string[] = [];
  let s = speed;
  while (s > 2) { out.push("atempo=2"); s /= 2; }
  while (s < 0.5) { out.push("atempo=0.5"); s /= 0.5; }
  if (Math.abs(s - 1) > 1e-6) out.push(`atempo=${s.toFixed(6)}`);
  return out;
}

// ───────────── collection ─────────────

async function hasAudio(file: string): Promise<{ ok: boolean; duration_ms: number }> {
  if (!fs.existsSync(file)) return { ok: false, duration_ms: 0 };
  const info = await probe(file);
  return { ok: info.has_audio, duration_ms: info.duration_ms };
}

async function collectVideo(root: string, v: VideoItem, globalItemStart: number, clip: Span, out: AudioInput[]): Promise<void> {
  if (v.audio?.muted) return;
  const file = assetPath(root, v.src);
  const ha = await hasAudio(file);
  if (!ha.ok) return;
  const vol = v.audio?.volume ?? 1;
  const volBlocks = laneBlocks(v.moves, "volume"), panBlocks = laneBlocks(v.moves, "pan");
  const lay = pieceLayout(v);
  const itemDur = v.end_ms - v.start_ms;
  for (const L of lay) {
    const pc = L.piece;
    if (pc.hold_ms !== undefined) continue;
    const start = L.start, end = Math.min(L.end, itemDur);
    if (end <= start) continue;
    let gs = globalItemStart + start, ge = globalItemStart + end;
    // clip to the visible window (shot bounds / comp instance)
    const cs = Math.max(gs, clip.start_ms), ce = Math.min(ge, clip.end_ms);
    if (ce <= cs) continue;
    const sp = pc.speed ?? 1;
    const srcOut = Math.min(pc.src_out_ms ?? ha.duration_ms, ha.duration_ms);
    let ts: number, te: number;
    if (pc.reversed) { te = srcOut - (cs - gs) * sp; ts = Math.max(pc.src_in_ms, srcOut - (ce - gs) * sp); }
    else { ts = pc.src_in_ms + (cs - gs) * sp; te = Math.min(srcOut, pc.src_in_ms + (ce - gs) * sp); }
    if (te <= ts) continue;
    gs = cs; ge = Math.min(ce, cs + (te - ts) / sp);
    const isFirst = L.index === 0, isLast = L.index === lay.length - 1 || end >= itemDur;
    const segment=pc.ramp?{duration:ge-gs,from:pc.reversed?te:ts,to:pc.reversed?ts:te}:undefined;
    const previous=out.at(-1);
    if(segment && previous?.id===v.id && previous.warp?.at(-1)?.to===segment.from &&
       Math.abs(previous.global_start_ms+previous.out_duration_ms-gs)<1) {
      previous.warp.push(segment);
      previous.out_duration_ms+=segment.duration;
      previous.fade_out_ms=isLast?v.audio?.fade_out_ms??0:6;
      continue;
    }
    out.push({
      controls:v.audio,warp:segment?[segment]:undefined,
      id: v.id, label: `video:${v.id}#${L.index}`, file, global_start_ms: Math.round(gs), trim_start_ms: ts, trim_end_ms: te, reversed: !!pc.reversed,
      out_duration_ms: ge - gs, speed: sp, volume: vol, pan: v.audio?.pan ?? 0,
      lanes: { volume: volBlocks.length ? { rest: vol, blocks: volBlocks, offset_ms: globalItemStart - v.start_ms } : undefined, pan: panBlocks.length ? { rest: v.audio?.pan ?? 0, blocks: panBlocks, offset_ms: globalItemStart - v.start_ms } : undefined },
      fade_in_ms: isFirst ? v.audio?.fade_in_ms ?? 0 : 6, fade_out_ms: isLast ? v.audio?.fade_out_ms ?? 0 : 6, loop: false,
      effects: v.audio?.effects, automation: v.audio?.automation, automation_offset_ms: Math.round(gs - globalItemStart), is_speech_source: true,
    });
  }
}

async function collectShotItems(root: string, p: Project, items: VideoItem[] | import("../schema.js").Item[], shotGlobal: number, clip: Span, out: AudioInput[], depth: number): Promise<void> {
  const list: import("../schema.js").Item[] = [];
  walkItems(items as import("../schema.js").Item[], (it) => list.push(it));
  for (const it of list) {
    if (it.type === "video") await collectVideo(root, it as VideoItem, shotGlobal + it.start_ms, { start_ms: Math.max(clip.start_ms, shotGlobal + it.start_ms), end_ms: Math.min(clip.end_ms, shotGlobal + it.end_ms) }, out);
    if (it.type === "comp" && depth < 8) {
      const comp = p.comps.find((c) => c.id === it.comp_id) as Comp | undefined;
      if (!comp) continue;
      const base = shotGlobal + it.start_ms - (it.time_offset_ms ?? 0);
      const inst = { start_ms: Math.max(clip.start_ms, shotGlobal + it.start_ms), end_ms: Math.min(clip.end_ms, shotGlobal + it.end_ms) };
      let cur = 0;
      for (const cs of comp.shots) { await collectShotItems(root, p, cs.items, base + cur, { start_ms: Math.max(inst.start_ms, base + cur), end_ms: Math.min(inst.end_ms, base + cur + cs.duration_ms) }, out, depth + 1); cur += cs.duration_ms; }
    }
  }
}

/** Every audible stream in the project, positioned on the global timeline. */
export async function collectAudio(root: string, project: Project): Promise<AudioInput[]> {
  const total = totalDuration(project);
  const offs = shotOffsets(project);
  const out: AudioInput[] = [];
  for (let si = 0; si < project.shots.length; si++) {
    const shot = project.shots[si];
    await collectShotItems(root, project, shot.items, offs[si].start_ms, { start_ms: offs[si].start_ms, end_ms: offs[si].end_ms }, out, 0);
  }
  for (const s of project.sounds) {
    if (s.muted) continue;
    const file = assetPath(root, s.src);
    const ha = await hasAudio(file);
    if (!ha.ok) continue;
    const speed = s.speed ?? 1;
    const ts = s.trim_start_ms ?? 0;
    const te = Math.min(s.trim_end_ms ?? ha.duration_ms, ha.duration_ms);
    let start = soundStart(project, s);
    let trim = ts;
    if (start < 0) { trim = ts - start * speed; start = 0; }
    const room = total - start;
    if (room <= 0 || te <= trim) continue;
    const outDur = Math.floor(s.loop ? room : Math.min(room, (te - trim) / speed));
    const vb = laneBlocks(s.moves, "volume"), pb = laneBlocks(s.moves, "pan");
    out.push({
      controls:s,
      id: s.id, label: `sound:${s.id}`, file, global_start_ms: start, trim_start_ms: trim, trim_end_ms: te, reversed: false,
      out_duration_ms: outDur, speed, volume: s.volume ?? 1, pan: s.pan ?? 0,
      // sound moves run on the global movie clock
      lanes: { volume: vb.length ? { rest: s.volume ?? 1, blocks: vb, offset_ms: 0 } : undefined, pan: pb.length ? { rest: s.pan ?? 0, blocks: pb, offset_ms: 0 } : undefined },
      fade_in_ms: s.fade_in_ms ?? 0, fade_out_ms: s.fade_out_ms ?? 0, loop: !!s.loop,
      duck: s.duck_under_speech, effects: s.effects, automation: s.automation, automation_offset_ms: (trim-ts)/speed, is_speech_source: s.category === "dialogue" || s.category === "voice",
    });
  }
  return out;
}

/** Speech intervals on the global timeline: ASR word spans if available, else non-silent spans. */
export async function speechSpans(root: string, inputs: AudioInput[]): Promise<Span[]> {
  const spans: Span[] = [];
  for (const a of inputs.filter((x) => x.is_speech_source && !x.reversed)) {
    const h = await hear(root, a.file);
    const src = h.words.length ? mergeSpans(h.words, 150) : h.voiced;
    for (const w of src) {
      const s = Math.max(w.start_ms, a.trim_start_ms), e = Math.min(w.end_ms, a.trim_end_ms ?? Infinity);
      if (e <= s) continue;
      const gs = a.global_start_ms + (s - a.trim_start_ms) / a.speed;
      const ge = a.global_start_ms + (e - a.trim_start_ms) / a.speed;
      spans.push({ start_ms: Math.round(gs), end_ms: Math.round(Math.min(ge, a.global_start_ms + a.out_duration_ms)) });
    }
  }
  return mergeSpans(spans.sort((x, y) => x.start_ms - y.start_ms), 250);
}

export function mergeSpans(spans: Span[], gapMs: number): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.start_ms - b.start_ms)) {
    const last = out[out.length - 1];
    if (last && s.start_ms - last.end_ms <= gapMs) last.end_ms = Math.max(last.end_ms, s.end_ms);
    else out.push({ start_ms: s.start_ms, end_ms: s.end_ms });
  }
  return out;
}

// ───────────── expressions ─────────────

/** Piecewise-linear expression of points [t_sec, v] (holds outside), ≤ 160 segments. */
export function pwlExpr(ptsIn: Array<[number, number]>, tVar = "t"): string {
  let pts = [...ptsIn].sort((a, b) => a[0] - b[0]);
  if (pts.length > 160) { const step = (pts.length - 1) / 159; pts = Array.from({ length: 160 }, (_, i) => pts[Math.round(i * step)]); }
  if (pts.length === 1) return pts[0][1].toFixed(5);
  let expr = pts[pts.length - 1][1].toFixed(5);
  for (let i = pts.length - 1; i >= 1; i--) {
    const [t0, v0] = pts[i - 1], [t1, v1] = pts[i];
    const seg = t1 > t0 ? `(${v0.toFixed(5)}+(${(v1 - v0).toFixed(5)})*(${tVar}-${t0.toFixed(4)})/${(t1 - t0).toFixed(4)})` : v1.toFixed(5);
    expr = `if(lt(${tVar},${t1.toFixed(4)}),${seg},${expr})`;
  }
  return `if(isnan(${tVar}),${pts[0][1].toFixed(5)},if(lt(${tVar},${pts[0][0].toFixed(4)}),${pts[0][1].toFixed(5)},${expr}))`;
}

/** Sample moves (global clock) into points relative to an input's own clock (0 = its global start). */
function lanePoints(spec: LaneSpec, inStart: number, dur: number, map: (v: number) => number): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (const b of spec.blocks) {
    const step = Math.max(20, Math.ceil((b.end_ms - b.start_ms) / 60));
    for (let t = b.start_ms; t <= b.end_ms; t += step) pts.push([(t + spec.offset_ms - inStart) / 1000, map(evalLane(spec.rest, spec.blocks, t).final as number)]);
    pts.push([(b.end_ms + spec.offset_ms - inStart) / 1000, map(evalLane(spec.rest, spec.blocks, b.end_ms).final as number)]);
  }
  return pts.filter(([t]) => t >= -1 && t <= dur / 1000 + 1);
}

/** Automation keys (ms on the owner clock) → points on the input clock, eased segments sampled. */
function autoPoints(keys: Array<{ t: number; v: number; ease?: unknown }>, offsetMs: number): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    pts.push([(k.t - offsetMs) / 1000, k.v]);
    const n = keys[i + 1];
    if (n && k.ease && k.ease !== "linear") {
      for (let j = 1; j < 12; j++) { const p = j / 12; pts.push([(k.t + (n.t - k.t) * p - offsetMs) / 1000, k.v + (n.v - k.v) * ease(k.ease as never, p, n.t - k.t)]); }
    }
  }
  return pts;
}

/** Ducking gain expression: 1 → ratio inside speech spans, with linear attack/release ramps. */
export function duckExpr(spans: Span[], ratio: number, attackMs: number, releaseMs: number): string | null {
  if (!spans.length) return null;
  const att = Math.max(attackMs, 1) / 1000, rel = Math.max(releaseMs, 1) / 1000;
  const terms = spans.map((s) => {
    const a = s.start_ms / 1000, b = s.end_ms / 1000;
    return `min(clip((t-${(a - att).toFixed(4)})/${att.toFixed(4)},0,1),clip((${(b + rel).toFixed(4)}-t)/${rel.toFixed(4)},0,1))`;
  });
  let d = terms[0];
  for (let i = 1; i < terms.length; i++) d = `max(${d},${terms[i]})`;
  return `if(isnan(t),1,1-${(1 - ratio).toFixed(6)}*${d})`;
}

// ───────────── reverb impulse responses ─────────────

const SPACES = { room: { rt: 0.45, damp: 6500, er: 0.012, density: 0.9 }, hall: { rt: 1.9, damp: 5200, er: 0.024, density: 1 }, plate: { rt: 1.3, damp: 9000, er: 0.002, density: 1.4 }, cavern: { rt: 3.6, damp: 3200, er: 0.045, density: 0.7 } } as const;

/** Deterministic stereo IR (48 kHz WAV): predelay, early reflections, exponentially decaying diffuse tail with HF damping. */
export function reverbIr(root: string, space: keyof typeof SPACES, decay = 1, predelayMs = 0): string {
  const sp = SPACES[space];
  const rt = sp.rt * decay;
  const key = crypto.createHash("sha1").update(`ir2|${space}|${rt.toFixed(3)}|${predelayMs}`).digest("hex").slice(0, 16);
  const file = path.join(ensureDir(cueDir(root, "cache", "ir")), `${key}.wav`);
  if (fs.existsSync(file)) return file;
  const rate = 48000;
  const len = Math.ceil(rate * (rt * 1.2 + predelayMs / 1000 + 0.05));
  const L = new Float32Array(len), R = new Float32Array(len);
  let seed = 1234567;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff * 2 - 1; };
  const pre = Math.round((predelayMs / 1000) * rate);
  // early reflections
  for (let k = 0; k < 10; k++) {
    const t = pre + Math.round(rate * sp.er * (1 + k * 0.6 + rnd() * 0.2));
    if (t < len) { const g = 0.6 * Math.pow(0.82, k); L[t] += g * (k % 2 ? 0.7 : 1); R[t] += g * (k % 2 ? 1 : 0.7); }
  }
  // diffuse tail with one-pole lowpass whose cutoff falls over time
  let lpL = 0, lpR = 0;
  const tailStart = pre + Math.round(rate * sp.er);
  for (let i = tailStart; i < len; i++) {
    const t = (i - tailStart) / rate;
    const env = Math.pow(10, (-3 * t) / rt) * 0.35 * sp.density;
    const fc = sp.damp * Math.exp(-t / (rt * 0.9)) + 400;
    const a = 1 - Math.exp((-2 * Math.PI * fc) / rate);
    lpL += a * (rnd() - lpL); lpR += a * (rnd() - lpR);
    L[i] += lpL * env; R[i] += lpR * env;
  }
  // normalize energy
  let e = 0; for (let i = 0; i < len; i++) e += L[i] * L[i] + R[i] * R[i];
  const g = 1 / Math.sqrt(e / 2 + 1e-9);
  const buf = Buffer.alloc(44 + len * 4);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + len * 4, 4); buf.write("WAVE", 8); buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(len * 4, 40);
  for (let i = 0; i < len; i++) { buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(L[i] * g * 0.5 * 32767))), 44 + i * 4); buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(R[i] * g * 0.5 * 32767))), 46 + i * 4); }
  fs.writeFileSync(file, buf);
  return file;
}

// ───────────── per-input DSP ─────────────

const VOICE: Record<string, { clean: number; de_ess: number; body: number; presence: number; air: number; leveling: number; density: number }> = {
  natural: { clean: 0.3, de_ess: 0.2, body: 0.1, presence: 0.15, air: 0.1, leveling: 0.4, density: 0.2 },
  podcast: { clean: 0.5, de_ess: 0.4, body: 0.35, presence: 0.3, air: 0.2, leveling: 0.7, density: 0.5 },
  broadcast: { clean: 0.6, de_ess: 0.5, body: 0.45, presence: 0.45, air: 0.3, leveling: 0.85, density: 0.75 },
  cinematic: { clean: 0.5, de_ess: 0.3, body: 0.55, presence: 0.2, air: 0.35, leveling: 0.5, density: 0.4 },
  intimate: { clean: 0.4, de_ess: 0.45, body: 0.6, presence: 0.1, air: 0.15, leveling: 0.6, density: 0.3 },
};

const NOTE: Record<string, number> = { "1/1": 4, "1/2": 2, "1/4": 1, "1/8": 0.5, "1/16": 0.25, "1/4.": 1.5, "1/8.": 0.75, "1/4t": 2 / 3, "1/8t": 1 / 3 };
export function delayMs(d: NonNullable<AudioFx["delay"]>): number {
  if (d.time_ms !== undefined) return d.time_ms;
  return (60000 / (d.bpm ?? 120)) * NOTE[d.note ?? "1/4"];
}
const lin = (db: number) => Math.pow(10, db / 20);

interface Graph { chains: string[]; extraInputs: string[]; n: number }
function lbl(g: Graph, base: string): string { return `${base}_${g.n++}`; }

/** Wet/dry split: dry*(1-m) + wet*m where m is a constant or an expression over the input clock. */
function wetDry(g: Graph, inL: string, wet: (src: string) => string, mixConst: number, mixExpr: string | null): string {
  const d = lbl(g, "d"), w = lbl(g, "w"), wo = lbl(g, "wo"), d2 = lbl(g, "d2"), w2 = lbl(g, "w2"), out = lbl(g, "m");
  g.chains.push(`[${inL}]asplit=2[${d}][${w}]`);
  g.chains.push(`${wet(w)}[${wo}]`);
  const m = mixExpr ?? mixConst.toFixed(4);
  g.chains.push(`[${d}]volume='1-(${m})':eval=frame[${d2}]`);
  g.chains.push(`[${wo}]volume='${m}':eval=frame[${w2}]`);
  g.chains.push(`[${d2}][${w2}]amix=inputs=2:normalize=0:duration=first[${out}]`);
  return out;
}

/** Build the DSP rack for one input. Returns the output label (clip clock, before positioning). */
function dspRack(root: string, g: Graph, a: AudioInput, inL: string, sidechained: boolean): string {
  const fx = a.effects ?? {};
  const auto = a.automation ?? {};
  const off = a.automation_offset_ms;
  const lanes = (k: keyof Automation) => (auto[k] ? pwlExpr(autoPoints(auto[k]!, off)) : null);
  let cur = inL;
  const push = (f: string) => { const o = lbl(g, "f"); g.chains.push(`[${cur}]${f}[${o}]`); cur = o; };
  if (fx.voice) {
    const base = VOICE[fx.voice.preset];
    const amt = fx.voice.amount ?? 1;
    const tr = { ...base, ...(fx.voice.trims ?? {}) };
    const k = (v: number) => v * amt;
    push("highpass=f=75:p=2");
    if (k(tr.clean) > 0.02) push(`afftdn=nr=${(6 + k(tr.clean) * 24).toFixed(1)}:nf=-50:tn=1`);
    if (k(tr.de_ess) > 0.02) push(`deesser=i=${Math.min(1, k(tr.de_ess)).toFixed(3)}:m=0.5:f=0.5:s=o`);
    if (Math.abs(k(tr.body)) > 0.01) push(`equalizer=f=180:t=q:w=0.9:g=${(k(tr.body) * 5).toFixed(2)}`);
    if (Math.abs(k(tr.presence)) > 0.01) push(`equalizer=f=3600:t=q:w=1.1:g=${(k(tr.presence) * 5).toFixed(2)}`);
    if (Math.abs(k(tr.air)) > 0.01) push(`highshelf=f=10000:g=${(k(tr.air) * 6).toFixed(2)}`);
    if (k(tr.leveling) > 0.02) push(`dynaudnorm=f=${Math.round(500 - k(tr.leveling) * 300)}:g=15:p=0.9:m=${(3 + k(tr.leveling) * 12).toFixed(1)}`);
    if (k(tr.density) > 0.02) push(`acompressor=threshold=${lin(-18 - k(tr.density) * 10).toFixed(5)}:ratio=${(1.5 + k(tr.density) * 4).toFixed(2)}:attack=8:release=120:makeup=${lin(k(tr.density) * 6).toFixed(4)}`);
    if (fx.voice.target_lufs !== undefined) { push(`loudnorm=I=${fx.voice.target_lufs}:TP=-1.5:LRA=9`); push("aresample=48000"); }
  }
  for (const b of fx.eq ?? []) {
    const q = b.q ?? 0.9, gdb = b.gain_db ?? 0;
    if (b.type === "lowshelf") push(`lowshelf=f=${b.freq}:g=${gdb}:t=q:w=${q}`);
    else if (b.type === "highshelf") push(`highshelf=f=${b.freq}:g=${gdb}:t=q:w=${q}`);
    else if (b.type === "peak") push(`equalizer=f=${b.freq}:t=q:w=${q}:g=${gdb}`);
    else if (b.type === "lowpass") push(`lowpass=f=${b.freq}:p=2:t=q:w=${q}`);
    else push(`highpass=f=${b.freq}:p=2:t=q:w=${q}`);
  }
  if (fx.filter !== undefined && Math.abs(fx.filter) > 0.001) {
    if (fx.filter < 0) push(`lowpass=f=${Math.round(20000 * Math.pow(0.01, -fx.filter))}:p=2`);
    else push(`highpass=f=${Math.round(20 * Math.pow(400, fx.filter))}:p=2`);
  }
  // automated cutoffs: filters driven by asendcmd commands (20 ms resolution)
  for (const [lane, kind] of [["filterHighpass", "highpass"], ["filterLowpass", "lowpass"]] as const) {
    const keys = auto[lane];
    if (!keys?.length) continue;
    const pts = autoPoints(keys, off).sort((x, y) => x[0] - y[0]);
    const name = `${kind}@${lbl(g, "auto")}`;
    const cmds: string[] = [];
    const endT = Math.max(pts[pts.length - 1][0], 0);
    let last = -1;
    for (let t = Math.max(0, pts[0][0]); t <= endT + 0.02; t += 0.02) {
      let v = pts[0][1];
      for (let i = 0; i < pts.length - 1; i++) if (t >= pts[i][0] && t <= pts[i + 1][0]) { const u = (t - pts[i][0]) / Math.max(1e-6, pts[i + 1][0] - pts[i][0]); v = pts[i][1] + (pts[i + 1][1] - pts[i][1]) * u; }
      if (t > pts[pts.length - 1][0]) v = pts[pts.length - 1][1];
      const hz = Math.round(Math.max(20, Math.min(20000, v)));
      if (hz !== last) { cmds.push(`${t.toFixed(3)} ${name} f ${hz}`); last = hz; }
      if (cmds.length > 4000) break;
    }
    const cmdFile = path.join(ensureDir(cueDir(root, "cache", "audio")), `${crypto.createHash("sha1").update(cmds.join("\n")).digest("hex").slice(0, 14)}.cmd`);
    fs.writeFileSync(cmdFile, cmds.map((c) => c + ";").join("\n"));
    push(`asendcmd=f='${cmdFile.replace(/\\/g, "/").replace(/:/g, "\\:")}',${name}=f=${Math.round(pts[0][1])}:p=2`);
  }
  if (fx.distortion) {
    const d = fx.distortion;
    const type = { tape: "tanh", tube: "atan", console: "cubic", fuzz: "hard" }[d.mode];
    const pre = lin(d.drive * (d.mode === "fuzz" ? 30 : 18));
    const post = 1 / Math.sqrt(pre);
    cur = wetDry(g, cur, (src) => `[${src}]volume=${pre.toFixed(4)},asoftclip=type=${type}${d.mode === "tape" ? ",lowpass=f=12000" : d.mode === "fuzz" ? ",highpass=f=120" : ""},volume=${post.toFixed(4)}`, d.mix ?? 1, lanes("distortionMix"));
  }
  if (fx.compressor && !sidechained) {
    const c = fx.compressor;
    push(`acompressor=threshold=${lin(c.threshold_db).toFixed(6)}:ratio=${c.ratio}:attack=${c.attack_ms ?? 10}:release=${c.release_ms ?? 120}:makeup=${lin(c.makeup_db ?? 0).toFixed(4)}:knee=${lin(c.knee_db ?? 2.8).toFixed(4)}`);
  }
  if (fx.delay) {
    const d = fx.delay;
    const t = delayMs(d);
    const taps: Array<{ t: number; g: number }> = [];
    for (let k = 1; k <= 12; k++) { const gk = Math.pow(d.feedback, k - 1); if (gk < 0.02) break; taps.push({ t: t * k, g: gk }); }
    cur = wetDry(g, cur, (src) => {
      if (!d.ping_pong) return `[${src}]aecho=in_gain=1:out_gain=1:delays=${taps.map((x) => x.t.toFixed(1)).join("|")}:decays=${taps.map((x) => x.g.toFixed(4)).join("|")}`;
      // ping-pong: odd taps hard-left, even taps hard-right (mono-summed source)
      const mono = lbl(g, "pm"), l = lbl(g, "pl"), r = lbl(g, "pr");
      const left = taps.filter((_, i) => i % 2 === 0), right = taps.filter((_, i) => i % 2 === 1);
      g.chains.push(`[${src}]pan=mono|c0=0.5*c0+0.5*c1,asplit=2[${mono}][${mono}b]`);
      g.chains.push(`[${mono}]aecho=in_gain=0:out_gain=1:delays=${left.map((x) => x.t.toFixed(1)).join("|")}:decays=${left.map((x) => x.g.toFixed(4)).join("|")}[${l}]`);
      g.chains.push(`[${mono}b]aecho=in_gain=0:out_gain=1:delays=${(right.length ? right : [{ t: t * 2, g: 0.0001 }]).map((x) => x.t.toFixed(1)).join("|")}:decays=${(right.length ? right : [{ t: 0, g: 0.0001 }]).map((x) => x.g.toFixed(4)).join("|")}[${r}]`);
      return `[${l}][${r}]join=inputs=2:channel_layout=stereo`;
    }, d.mix, lanes("delayMix"));
  }
  if (fx.reverb) {
    const rv = fx.reverb;
    const ir = reverbIr(root, rv.space, rv.decay ?? 1, rv.predelay_ms ?? 0);
    const idx = g.extraInputs.indexOf(ir) >= 0 ? g.extraInputs.indexOf(ir) : g.extraInputs.push(ir) - 1;
    // the IR input is split once per use in mixAudio (labels IR<k>_<n>)
    cur = wetDry(g, cur, (src) => `[${src}][IR${idx}_${g.n}]afir=dry=0:wet=1:gtype=none:length=1,aformat=channel_layouts=stereo`, rv.mix, lanes("reverbMix"));
  }
  return cur;
}

// ───────────── mix ─────────────

export interface MixResult { path: string; inputs: AudioInput[]; duration_ms: number; filter: string; speech_spans: Span[] }

/**
 * Mix every audible stream into one 48 kHz stereo file (or null when the project is silent).
 * `range` trims the final mix (render_waveform); `loudnorm` targets -14 LUFS / -1.5 dBTP.
 */
export async function mixAudio(root: string, project: Project, opts: { loudnorm?: boolean; out?: string; range?: Span; codec?: "aac" | "pcm" | "opus"; bitrate?: string; inputs?:AudioInput[] } = {}): Promise<MixResult | null> {
  const inputs = opts.inputs??await collectAudio(root, project);
  if (!inputs.length) return null;
  const total = totalDuration(project);
  const speech = inputs.some((i) => i.duck) ? await speechSpans(root, inputs) : [];
  const dialogue=mergeSpans(inputs.filter(a=>a.is_speech_source&&!a.controls?.ducking)
    .map(a=>({start_ms:a.global_start_ms,end_ms:a.global_start_ms+a.out_duration_ms})),0);
  const warped = await Promise.all(inputs.map(a=>a.warp?renderRamp(root,a.file,a.warp):undefined));
  const g: Graph = { chains: [], extraInputs: [], n: 0 };
  const scSources = new Set(inputs.map((a) => a.effects?.compressor?.sidechain_asset_id).filter(Boolean) as string[]);
  const args: string[] = ["-hide_banner", "-loglevel", "error", "-y"];
  const positioned: string[] = [];
  const byId = new Map<string, string[]>();
  inputs.forEach((a, i) => {
    const f: string[] = [];
    const ctl=a.controls;
    if(warped[i]) args.push("-f","f32le","-ar","48000","-ac","2","-i",warped[i]!);
    else {
      args.push("-i", a.file);
      f.push(`atrim=start=${sec(a.trim_start_ms)}${a.trim_end_ms !== undefined ? `:end=${sec(a.trim_end_ms)}` : ""}`, "asetpts=PTS-STARTPTS");
      if (a.reversed) f.push("areverse");
      f.push(...atempoChain(a.speed));
    }
    f.push("aresample=48000", "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo");
    if (ctl?.pitch_shift) f.push(`rubberband=pitch=${2**(ctl.pitch_shift/12)}:transients=crisp:channels=together`);
    if (a.loop) {
      const loopLen = ((a.trim_end_ms ?? 0) - a.trim_start_ms) / a.speed;
      // De-click the two loop endpoints without changing the sample period.
      const dur=sec(loopLen),fade=sec(Math.min(loopLen*.05,2));
      f.push(`apad=whole_dur=${dur}`,`atrim=end=${dur}`,`afade=in:d=${fade}`,
        `afade=out:st=${sec(Math.max(0,loopLen-Number(fade)*1000))}:d=${fade}`);
      f.push(`aloop=loop=-1:size=${Math.max(1, Math.round((loopLen / 1000) * 48000))}`);
    }
    f.push(`atrim=end=${sec(a.out_duration_ms)}`, "asetpts=N/SR/TB");
    const raw = `r${i}`;
    g.chains.push(`[${i}:a]${f.join(",")}[${raw}]`);
    const sidechained = !!a.effects?.compressor?.sidechain_asset_id;
    let cur = dspRack(root, g, a, raw, sidechained);
    const post: string[] = [];
    const curve={linear:"tri",log:"log",exp:"exp"}[ctl?.fade_curve??"linear"];
    if (a.fade_in_ms > 0) post.push(`afade=t=in:st=0:d=${sec(Math.min(a.fade_in_ms, a.out_duration_ms))}:curve=${curve}`);
    if (a.fade_out_ms > 0) post.push(`afade=t=out:st=${sec(Math.max(0, a.out_duration_ms - a.fade_out_ms))}:d=${sec(Math.min(a.fade_out_ms, a.out_duration_ms))}:curve=${curve}`);
    // volume: static × lane (sound/video moves) | automation volume replaces the static gain
    const autoVol = a.automation?.volume ? pwlExpr(autoPoints(a.automation.volume, a.automation_offset_ms)) : null;
    if(ctl?.volume_db!==undefined) {
      const db=ctl.volume_db;
      if(typeof db==="number")post.push(`volume=${db}dB`);
      else {
        const expr=pwlExpr(autoPoints(db,a.automation_offset_ms));
        post.push(`aeval=exprs='val(ch)*pow(10,0.05*(${expr}))':c=stereo`);
      }
    } else if (autoVol) post.push(`volume='${autoVol}':eval=frame`);
    else post.push(`volume=${a.volume.toFixed(4)}`);
    if (a.lanes.volume && a.volume > 0) post.push(`volume='${pwlExpr(lanePoints(a.lanes.volume, a.global_start_ms, a.out_duration_ms, (v) => v / a.volume))}':eval=frame`);
    if(ctl?.hard_mute_drop?.length){
      for(const d of ctl.hard_mute_drop) {
        const t0=sec(d.at_ms-a.automation_offset_ms),t1=sec(d.resume_ms-a.automation_offset_ms);
        const k=`clip(min(t-(${t0}),(${t1})+${sec(d.ramp_ms)}-t)/${sec(d.ramp_ms)},0,1)`;
        post.push(`aeval=exprs='val(ch)*(1-(1-pow(10,-3.5))*${k})':c=stereo`);
      }
    }
    // pan (balance law), static + lane + automation
    const panPts = a.automation?.pan ? autoPoints(a.automation.pan, a.automation_offset_ms) : a.lanes.pan ? lanePoints(a.lanes.pan, a.global_start_ms, a.out_duration_ms, (v) => v) : null;
    if (post.length) { const o = lbl(g, "p"); g.chains.push(`[${cur}]${post.join(",")}[${o}]`); cur = o; }
    if (panPts || Math.abs(a.pan) > 0.001) {
      const pe = panPts ? pwlExpr(panPts) : a.pan.toFixed(4);
      const L = lbl(g, "L"), R = lbl(g, "R"), L2 = lbl(g, "L2"), R2 = lbl(g, "R2"), o = lbl(g, "pan");
      g.chains.push(`[${cur}]channelsplit=channel_layout=stereo[${L}][${R}]`);
      g.chains.push(`[${L}]volume='min(1,1-(${pe}))':eval=frame[${L2}]`);
      g.chains.push(`[${R}]volume='min(1,1+(${pe}))':eval=frame[${R2}]`);
      g.chains.push(`[${L2}][${R2}]join=inputs=2:channel_layout=stereo[${o}]`);
      cur = o;
    }
    // position on the global timeline
    const o = lbl(g, "pos");
    g.chains.push(`[${cur}]${a.global_start_ms > 0 ? `adelay=delays=${Math.round(a.global_start_ms)}:all=1,` : ""}asetpts=N/SR/TB[${o}]`);
    cur = o;
    if(ctl?.ducking) {
      const d=ctl.ducking,e=duckExpr(dialogue,lin(d.duck_db),d.attack_ms,d.release_ms);
      if(e){const o=lbl(g,"duck");g.chains.push(`[${cur}]aeval=exprs='val(ch)*(${e})':c=stereo[${o}]`);cur=o;}
    }
    if (a.duck && a.volume > 0) {
      const e = duckExpr(speech, Math.min(1, a.duck.target_volume / a.volume), a.duck.attack_ms, a.duck.release_ms);
      if (e) { const d = lbl(g, "duck"); g.chains.push(`[${cur}]volume='${e}':eval=frame[${d}]`); cur = d; }
    }
    positioned.push(cur);
    byId.set(a.id, [...(byId.get(a.id) ?? []), cur]);
  });
  // sidechain compression (on the global clock): split each key source and feed sidechaincompress
  const finalLabels = [...positioned];
  const scUse = new Map<string, number>();
  inputs.forEach((a, i) => { const k = a.effects?.compressor?.sidechain_asset_id; if (k) scUse.set(k, (scUse.get(k) ?? 0) + 1); void i; });
  const scTaps = new Map<string, string[]>();
  for (const key of scSources) {
    const srcs = byId.get(key);
    if (!srcs?.length) continue;
    // merge pieces of one key source, then split: one copy to the mix, one per sidechain user
    let keyL = srcs[0];
    if (srcs.length > 1) { keyL = lbl(g, "key"); g.chains.push(`${srcs.map((s) => `[${s}]`).join("")}amix=inputs=${srcs.length}:normalize=0:duration=longest[${keyL}]`); }
    const uses = scUse.get(key) ?? 0;
    const mixCopy = lbl(g, "kmix");
    const taps = Array.from({ length: uses }, () => lbl(g, "ktap"));
    g.chains.push(`[${keyL}]asplit=${uses + 1}[${mixCopy}]${taps.map((t) => `[${t}]`).join("")}`);
    for (const s of srcs) finalLabels.splice(finalLabels.indexOf(s), 1);
    finalLabels.push(mixCopy);
    scTaps.set(key, taps);
  }
  inputs.forEach((a, i) => {
    const key = a.effects?.compressor?.sidechain_asset_id;
    const c = a.effects?.compressor;
    if (!key || !c) return;
    const tap = scTaps.get(key)?.shift();
    if (!tap) return;
    const own = positioned[i];
    const at = finalLabels.indexOf(own);
    const o = lbl(g, "sc");
    g.chains.push(`[${own}][${tap}]sidechaincompress=threshold=${lin(c.threshold_db).toFixed(6)}:ratio=${c.ratio}:attack=${c.attack_ms ?? 10}:release=${c.release_ms ?? 250}:makeup=${lin(c.makeup_db ?? 0).toFixed(4)}:knee=${lin(c.knee_db ?? 2.8).toFixed(4)}[${o}]`);
    if (at >= 0) finalLabels[at] = o;
  });
  // IR inputs: one ffmpeg input each, split for every use
  const irBase = inputs.length;
  g.extraInputs.forEach((f, k) => {
    args.push("-i", f);
    const uses = [...g.chains.join(";").matchAll(new RegExp(`\\[IR${k}_\\d+\\]`, "g"))].map((m) => m[0]);
    if (!uses.length) return;
    g.chains.unshift(`[${irBase + k}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asplit=${uses.length}${uses.join("")}`);
  });
  const mixIn = finalLabels.map((l) => `[${l}]`).join("");
  let post = `${mixIn}amix=inputs=${finalLabels.length}:duration=longest:dropout_transition=0:normalize=0,asetpts=N/SR/TB,apad=whole_dur=${sec(total)},atrim=end=${sec(total)}`;
  const rangeF = opts.range ? `,atrim=start=${sec(opts.range.start_ms)}:end=${sec(opts.range.end_ms)},asetpts=PTS-STARTPTS` : "";
  if (!opts.loudnorm) post += rangeF;
  post += "[mix]";
  const filter = [...g.chains, post].join(";\n");
  const codec = opts.codec ?? "aac";
  const ext = codec === "pcm" ? "wav" : codec === "opus" ? "opus" : "m4a";
  const outPath = opts.out ?? path.join(ensureDir(cueDir(root, "cache", "audio")), `mix_${Date.now()}_${process.pid}.${ext}`);
  const scriptPath = `${outPath}.filter.txt`;
  fs.writeFileSync(scriptPath, filter);
  const enc = codec === "pcm" ? ["-c:a", "pcm_s16le"] : codec === "opus" ? ["-c:a", "libopus", "-b:a", opts.bitrate??"160k"] : ["-c:a", "aac", "-b:a", opts.bitrate??"192k"];
  try {
    if (!opts.loudnorm) await run("ffmpeg", [...args, ...(await filterScriptArgs(scriptPath)), "-map", "[mix]", ...enc, "-ar", "48000", "-ac", "2", outPath]);
    else {
      // two-pass EBU R128: render the raw mix (float), measure, then normalize linearly with the measured stats
      const pre = `${outPath}.pre.wav`;
      try {
        await run("ffmpeg", [...args, ...(await filterScriptArgs(scriptPath)), "-map", "[mix]", "-c:a", "pcm_f32le", "-ar", "48000", "-ac", "2", pre]);
        await loudnormFile(pre, outPath, project.loudness_master?.target_lufs??-14, rangeF, enc,project.loudness_master?.true_peak_dbtp);
      } finally { fs.rmSync(pre, { force: true }); }
    }
  } finally {
    fs.rmSync(scriptPath, { force: true });
  }
  return { path: outPath, inputs, duration_ms: opts.range ? opts.range.end_ms - opts.range.start_ms : total, filter, speech_spans: speech };
}

/** Two-pass loudnorm (linear when the true-peak budget allows) to `target` LUFS / -1.5 dBTP, then a residual gain trim
 *  through a true-peak limiter if the result is still >0.5 LU off (short or very dynamic mixes). */
export async function loudnormFile(input: string, out: string, target: number, tail: string, enc: string[], peak = -1): Promise<void> {
  const ceiling=Math.max(-9,peak-.7);
  const m = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", input, "-af", `loudnorm=I=${target}:TP=${ceiling}:LRA=11:print_format=json`, "-f", "null", "-"], { allowFail: true });
  const j = JSON.parse(m.stderr.slice(m.stderr.lastIndexOf("{"), m.stderr.lastIndexOf("}") + 1) || "{}") as Record<string, string>;
  const ok = ["input_i", "input_tp", "input_lra", "input_thresh"].every((k) => Number.isFinite(Number(j[k])));
  const ln = ok && Number(j.input_i) > -70
    ? `loudnorm=I=${target}:TP=${ceiling}:LRA=11:measured_I=${j.input_i}:measured_TP=${j.input_tp}:measured_LRA=${j.input_lra}:measured_thresh=${j.input_thresh}:offset=${j.target_offset ?? 0}:linear=true`
    : `loudnorm=I=${target}:TP=${ceiling}:LRA=11`;
  const mid = `${out}.ln.wav`;
  try {
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-af", `${ln},aresample=48000`, "-c:a", "pcm_f32le", "-ar", "48000", "-ac", "2", mid]);
    const got = await measureLoudness(mid);
    const d = target - got.lufs;
    const trim = Number.isFinite(d) && Math.abs(d) > 0.5 && got.lufs > -70 ? `volume=${d.toFixed(2)}dB,alimiter=limit=${(10 ** (ceiling / 20)).toFixed(4)}:level=false:attack=1:release=60,` : "";
    // Measure the *encoded* signal. AAC and Opus may overshoot between samples.
    // Always correct from float, so retries never transcode an earlier attempt.
    let headroom=ceiling,gain=0;
    for(let pass=0;pass<4;pass++){
      const correction=pass?`volume=${gain}dB,aresample=192000,alimiter=limit=${lin(headroom)}:level=false:latency=1:attack=2:release=60,`:"";
      await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", mid, "-af", `${trim}${correction}aresample=48000${tail}`, ...enc, "-ar", "48000", "-ac", "2", out]);
      const encoded=await measureLoudness(out);
      if(!Number.isFinite(encoded.lufs)||encoded.lufs<=-70)break;
      const delta=target-encoded.lufs;
      if(encoded.true_peak_db<=peak&&(tail||Math.abs(delta)<=.65))break;
      if(!tail)gain+=delta;
      if(encoded.true_peak_db>peak)headroom-=encoded.true_peak_db-peak+.25;
      if(pass===3 && (encoded.true_peak_db>peak||(!tail&&Math.abs(delta)>1))) throw new Error(`master missed target (${encoded.lufs} LUFS, ${encoded.true_peak_db} dBTP)`);
    }
  } finally { fs.rmSync(mid, { force: true }); }
}

/** Waveform PNG of an audio file via showwavespic. */
export async function waveformPng(audioFile: string, outPng: string, width = 1600, height = 360): Promise<string> {
  ensureDir(path.dirname(outPng));
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", audioFile, "-filter_complex", `aformat=channel_layouts=mono,showwavespic=s=${width}x${height}:colors=0x7CC4FF:scale=sqrt`, "-frames:v", "1", outPng]);
  return outPng;
}

/** Spectrogram PNG (log frequency, 0–16 kHz). */
export async function spectrogramPng(audioFile: string, outPng: string, width = 1600, height = 360): Promise<string> {
  ensureDir(path.dirname(outPng));
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", audioFile, "-lavfi", `showspectrumpic=s=${width}x${height}:legend=0:fscale=log:color=intensity:scale=log:stop=16000`, "-frames:v", "1", outPng]);
  return outPng;
}

/** Integrated loudness / true peak of a file (ebur128). */
export async function measureLoudness(file: string): Promise<{ lufs: number; true_peak_db: number; lra: number }> {
  const r = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"], { allowFail: true });
  const tail = r.stderr.slice(r.stderr.lastIndexOf("Summary:"));
  const num = (re: RegExp) => { const m = tail.match(re); return m ? Number(m[1]) : NaN; };
  return { lufs: num(/I:\s+(-?[\d.]+) LUFS/), true_peak_db: num(/Peak:\s+(-?[\d.]+) dBFS/), lra: num(/LRA:\s+(-?[\d.]+) LU/) };
}

/** Peak position + level of a file section (add_sound align: peak, normalize_audio). */
export async function peakOf(file: string, trimStartMs = 0, trimEndMs?: number): Promise<{ peak_ms: number; peak_db: number }> {
  const args = ["-hide_banner", "-loglevel", "error", "-ss", sec(trimStartMs), ...(trimEndMs !== undefined ? ["-to", sec(trimEndMs)] : []), "-i", file, "-vn", "-ac", "1", "-ar", "8000", "-f", "f32le", "-"];
  const out = (await run("ffmpeg", args)).stdout;
  const pcm = new Float32Array(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
  // peak of a 20 ms RMS envelope (transient-robust), plus true sample peak level
  let best = 0, bestI = 0, mx = 0;
  const w = 160;
  for (let i = 0; i + w <= pcm.length; i += 40) { let e = 0; for (let k = 0; k < w; k++) e += pcm[i + k] * pcm[i + k]; if (e > best) { best = e; bestI = i; } }
  for (let i = 0; i < pcm.length; i++) mx = Math.max(mx, Math.abs(pcm[i]));
  return { peak_ms: Math.round(trimStartMs + ((bestI + w / 2) / 8000) * 1000), peak_db: 20 * Math.log10(mx + 1e-12) };
}
