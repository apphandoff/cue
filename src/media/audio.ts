// cue v0.1 — FFmpeg filter_complex audio mixer: clip audio + sounds, trims, atempo, loops, fades,
// volume lanes, auto-ducking under speech, amix, optional loudnorm, waveform PNG.
import fs from "node:fs";
import path from "node:path";
import { evalLane, laneBlocks, shotOffsets, totalDuration } from "../math.js";
import { walkItems, type Move, type Project, type VideoItem } from "../schema.js";
import { assetPath, cueDir, ensureDir } from "../store.js";
import { filterScriptArgs, probe, run } from "./ffprobe.js";
import { hear } from "./hear.js";

export interface AudioInput {
  label: string;               // "video:<item>" | "sound:<id>"
  file: string;
  global_start_ms: number;
  trim_start_ms: number;
  trim_end_ms?: number;
  out_duration_ms: number;     // how long it plays on the movie timeline
  speed: number;
  volume: number;
  volume_lane?: { rest: number; blocks: Move[]; offset_ms: number };
  fade_in_ms: number;
  fade_out_ms: number;
  loop: boolean;
  duck?: { target_volume: number; attack_ms: number; release_ms: number };
  is_speech_source: boolean;
}

export interface Span { start_ms: number; end_ms: number }

/** Every audible stream in the project, positioned on the global timeline. */
export async function collectAudio(root: string, project: Project): Promise<AudioInput[]> {
  const total = totalDuration(project);
  const offs = shotOffsets(project);
  const out: AudioInput[] = [];
  for (let si = 0; si < project.shots.length; si++) {
    const shot = project.shots[si];
    const videos: VideoItem[] = [];
    walkItems(shot.items, (it) => { if (it.type === "video") videos.push(it); });
    for (const v of videos) {
      if (v.muted || v.freeze_at_ms !== undefined) continue;
      const file = assetPath(root, v.src);
      if (!fs.existsSync(file)) continue;
      const info = await probe(file);
      if (!info.has_audio) continue;
      const speed = v.speed ?? 1;
      const ts = v.trim_start_ms ?? 0;
      const visibleMs = Math.min(v.end_ms, shot.duration_ms) - v.start_ms;
      const srcAvail = Math.min(v.trim_end_ms ?? info.duration_ms, info.duration_ms) - ts;
      const outDur = Math.floor(Math.min(visibleMs, srcAvail / speed));
      if (outDur <= 0) continue;
      const blocks = laneBlocks(v.moves, "volume");
      out.push({
        label: `video:${v.id}`, file, global_start_ms: offs[si].start_ms + v.start_ms,
        trim_start_ms: ts, trim_end_ms: ts + Math.ceil(outDur * speed), out_duration_ms: outDur, speed,
        volume: v.volume ?? 1,
        volume_lane: blocks.length ? { rest: v.volume ?? 1, blocks, offset_ms: offs[si].start_ms } : undefined,
        fade_in_ms: 0, fade_out_ms: 0, loop: false, is_speech_source: true,
      });
    }
  }
  for (const s of project.sounds) {
    const file = assetPath(root, s.src);
    if (!fs.existsSync(file)) continue;
    const info = await probe(file);
    if (!info.has_audio) continue;
    const speed = s.speed ?? 1;
    const ts = s.trim_start_ms ?? 0;
    const te = Math.min(s.trim_end_ms ?? info.duration_ms, info.duration_ms);
    const room = total - s.start_ms;
    if (room <= 0 || te <= ts) continue;
    const outDur = Math.floor(s.loop ? room : Math.min(room, (te - ts) / speed));
    const blocks = laneBlocks(s.moves, "volume");
    out.push({
      label: `sound:${s.id}`, file, global_start_ms: s.start_ms, trim_start_ms: ts, trim_end_ms: te,
      out_duration_ms: outDur, speed, volume: s.volume ?? 1,
      // sound moves are on the global movie clock: rest = 1 multiplier is applied on top of `volume`
      volume_lane: blocks.length ? { rest: s.volume ?? 1, blocks, offset_ms: 0 } : undefined,
      fade_in_ms: s.fade_in_ms ?? 0, fade_out_ms: s.fade_out_ms ?? 0, loop: !!s.loop,
      duck: s.duck_under_speech, is_speech_source: false,
    });
  }
  return out;
}

/** Speech intervals on the global timeline: ASR word spans if available, else non-silent spans. */
export async function speechSpans(root: string, inputs: AudioInput[]): Promise<Span[]> {
  const spans: Span[] = [];
  for (const a of inputs.filter((x) => x.is_speech_source)) {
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

const sec = (ms: number) => (ms / 1000).toFixed(4);

function atempoChain(speed: number): string[] {
  const out: string[] = [];
  let s = speed;
  while (s > 2) { out.push("atempo=2"); s /= 2; }
  while (s < 0.5) { out.push("atempo=0.5"); s /= 0.5; }
  if (Math.abs(s - 1) > 1e-6) out.push(`atempo=${s.toFixed(6)}`);
  return out;
}

/** Ducking gain expression: 1 → target/base inside speech spans, with linear attack/release ramps. */
export function duckExpr(spans: Span[], ratio: number, attackMs: number, releaseMs: number): string | null {
  if (!spans.length) return null;
  const att = Math.max(attackMs, 1) / 1000, rel = Math.max(releaseMs, 1) / 1000;
  const terms = spans.map((s) => {
    const a = s.start_ms / 1000, b = s.end_ms / 1000;
    return `min(clip((t-${(a - att).toFixed(4)})/${att.toFixed(4)},0,1),clip((${(b + rel).toFixed(4)}-t)/${rel.toFixed(4)},0,1))`;
  });
  let d = terms[0];
  for (let i = 1; i < terms.length; i++) d = `max(${d},${terms[i]})`;
  // isnan guard: ffmpeg's volume filter evaluates the expression once at init with t=NaN
  return `if(isnan(t),1,1-${(1 - ratio).toFixed(6)}*${d})`;
}

/** Piecewise-linear lane gain (lane value / rest) sampled every 20 ms inside blocks. */
export function laneExpr(rest: number, blocks: Move[], offsetMs: number): string | null {
  if (!blocks.length || rest <= 0) return null;
  const pts: Array<[number, number]> = [];
  for (const b of blocks) {
    // ≤ ~100 linear segments per block keeps the nested ffmpeg expression shallow
    const step = Math.max(20, Math.ceil((b.end_ms - b.start_ms) / 100));
    for (let t = b.start_ms; t < b.end_ms; t += step) pts.push([t, evalLane(rest, blocks, t).final / rest]);
    pts.push([b.end_ms, evalLane(rest, blocks, b.end_ms).final / rest]);
  }
  pts.sort((a, b) => a[0] - b[0]);
  // build from the end: if(lt(t,t1), lerp(p0,p1), if(lt(t,t2), ...)) with holds outside
  const ts = pts.map(([t]) => (t + offsetMs) / 1000);
  let expr = pts[pts.length - 1][1].toFixed(5);
  for (let i = pts.length - 1; i >= 1; i--) {
    const [t0, v0] = [ts[i - 1], pts[i - 1][1]];
    const [t1, v1] = [ts[i], pts[i][1]];
    const seg = t1 > t0 ? `(${v0.toFixed(5)}+(${(v1 - v0).toFixed(5)})*(t-${t0.toFixed(4)})/${(t1 - t0).toFixed(4)})` : v1.toFixed(5);
    expr = `if(lt(t,${t1.toFixed(4)}),${seg},${expr})`;
  }
  return `if(lt(t,${ts[0].toFixed(4)}),${pts[0][1].toFixed(5)},${expr})`;
}

export interface MixResult { path: string; inputs: AudioInput[]; duration_ms: number; filter: string; speech_spans: Span[] }

/**
 * Mix every audible stream into one 48 kHz stereo AAC file (or null when the project is silent).
 * `range` trims the final mix (used by render_waveform).
 */
export async function mixAudio(root: string, project: Project, opts: { loudnorm?: boolean; out?: string; range?: Span } = {}): Promise<MixResult | null> {
  const inputs = await collectAudio(root, project);
  if (!inputs.length) return null;
  const total = totalDuration(project);
  const speech = inputs.some((i) => i.duck) ? await speechSpans(root, inputs) : [];
  const args: string[] = ["-hide_banner", "-loglevel", "error", "-y"];
  const chains: string[] = [];
  inputs.forEach((a, i) => {
    args.push("-i", a.file);
    const f: string[] = [];
    f.push(`atrim=start=${sec(a.trim_start_ms)}${a.trim_end_ms !== undefined ? `:end=${sec(a.trim_end_ms)}` : ""}`, "asetpts=PTS-STARTPTS");
    f.push(...atempoChain(a.speed));
    f.push("aresample=48000", "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo");
    if (a.loop) {
      const loopLen = ((a.trim_end_ms ?? 0) - a.trim_start_ms) / a.speed;
      f.push(`aloop=loop=-1:size=${Math.max(1, Math.round((loopLen / 1000) * 48000))}`);
    }
    f.push(`atrim=end=${sec(a.out_duration_ms)}`, "asetpts=PTS-STARTPTS");
    if (a.fade_in_ms > 0) f.push(`afade=t=in:st=0:d=${sec(a.fade_in_ms)}`);
    if (a.fade_out_ms > 0) f.push(`afade=t=out:st=${sec(Math.max(0, a.out_duration_ms - a.fade_out_ms))}:d=${sec(Math.min(a.fade_out_ms, a.out_duration_ms))}`);
    f.push(`volume=${a.volume.toFixed(4)}`);
    if (a.global_start_ms > 0) f.push(`adelay=delays=${Math.round(a.global_start_ms)}:all=1`);
    // sample-count timestamps: aloop/adelay can emit frames without usable pts, which would make the
    // eval=frame volume expressions below see t=NaN (ffmpeg then zeroes that frame)
    f.push("asetpts=N/SR/TB");
    if (a.volume_lane) {
      const e = laneExpr(a.volume_lane.rest, a.volume_lane.blocks, a.volume_lane.offset_ms);
      if (e) f.push(`volume='${e}':eval=frame`);
    }
    if (a.duck && a.volume > 0) {
      const e = duckExpr(speech, Math.min(1, a.duck.target_volume / a.volume), a.duck.attack_ms, a.duck.release_ms);
      if (e) f.push(`volume='${e}':eval=frame`);
    }
    chains.push(`[${i}:a]${f.join(",")}[a${i}]`);
  });
  const mixIn = inputs.map((_, i) => `[a${i}]`).join("");
  let post = `${mixIn}amix=inputs=${inputs.length}:duration=longest:dropout_transition=0:normalize=0,asetpts=N/SR/TB,apad=whole_dur=${sec(total)},atrim=end=${sec(total)}`;
  if (opts.loudnorm) post += ",loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000";
  if (opts.range) post += `,atrim=start=${sec(opts.range.start_ms)}:end=${sec(opts.range.end_ms)},asetpts=PTS-STARTPTS`;
  post += "[mix]";
  const filter = [...chains, post].join(";");
  const outPath = opts.out ?? path.join(ensureDir(cueDir(root, "cache", "audio")), `mix_${Date.now()}_${process.pid}.m4a`);
  const scriptPath = `${outPath}.filter.txt`;
  fs.writeFileSync(scriptPath, filter);
  try {
    await run("ffmpeg", [...args, ...(await filterScriptArgs(scriptPath)), "-map", "[mix]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", outPath]);
  } finally {
    fs.rmSync(scriptPath, { force: true });
  }
  return { path: outPath, inputs, duration_ms: opts.range ? opts.range.end_ms - opts.range.start_ms : total, filter, speech_spans: speech };
}

/** Waveform PNG of an audio file via showwavespic. */
export async function waveformPng(audioFile: string, outPng: string, width = 1600, height = 360): Promise<string> {
  ensureDir(path.dirname(outPng));
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", audioFile, "-filter_complex", `aformat=channel_layouts=mono,showwavespic=s=${width}x${height}:colors=0x7CC4FF:scale=sqrt`, "-frames:v", "1", outPng]);
  return outPng;
}
