import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { HZ, SoundError, type AudioSpan, type Control, type MixRequest, type MixResult } from "./types.js";
import { AudioSession, asBytes, checkRange, validateSource, writeFully, type Plane } from "./io.js";
import { stretch } from "./stretch.js";

interface Track {
  start: number;
  end: number;
  spans: AudioSpan[];
  source?: string;
  meter?: Envelope;
}
interface Piece {
  owner: Track;
  span: AudioSpan;
  plane: Plane;
  start: number;
  rampIn: number;
  rampOut: number;
}

export function validateAudio(spans: readonly AudioSpan[]) {
  const tracks = new Map<string, Track>();
  for (const span of spans.slice().sort((a, b) => a.outStart - b.outStart)) {
    const { id, outStart, outEnd, sourceStart, sourceEnd, duck } = span;
    validateSource(span);
    checkRange(outStart, outEnd, id);
    if (sourceEnd <= sourceStart) {
      throw new SoundError("audio_reverse", "Reverse or frozen audio needs an explicit choice.", id,
        "Mute or detach production sound on this occurrence.");
    }
    checkRange(sourceStart, sourceEnd, id);
    if (span.rate && (span.rate.length !== 2 || span.rate.some(n => !(typeof n==="number"&&Number.isSafeInteger(n)&&n>0)))) {
      throw new SoundError("audio_rate", "An audio slope needs two positive integers.", id);
    }
    if (span.fade?.some(n => n < 0 || !Number.isSafeInteger(n))) {
      throw new SoundError("fade_range", "Fade durations must be nonnegative sample counts.", id);
    }
    const track: Track = tracks.get(id) ?? { start: outStart, end: outStart, source: duck, spans: [] };
    if (track.end > outStart) throw new SoundError("audio_overlap", "Audio occurrence overlaps itself.", id);
    if (track.source !== duck) throw new SoundError("duck_source", "One occurrence needs one sidechain source.", id);
    track.spans.push(span);
    track.end = outEnd;
    tracks.set(id, track);
  }
  const complete = new Set<string>();
  for (const name of tracks.keys()) {
    let id: string | undefined = name;
    const seen = new Set<string>();
    while (id && !complete.has(id)) {
      if (seen.has(id)) throw new SoundError("duck_cycle", "Sidechain cycle through " + id + ".", name);
      seen.add(id);
      const track = tracks.get(id);
      if (!track) throw new SoundError("duck_missing", "No active sound occurrence named " + id + ".", name);
      id = track.source;
    }
    for (const key of seen) complete.add(key);
  }
  return tracks;
}

const RMS = 960;
const ATTACK = Math.exp(-1 / (HZ * 0.012));
const RELEASE = Math.exp(-1 / (HZ * 0.180));
const EDGE = 96;
/** Mapped pre-fader energy. Kept per ducked track since reductions can differ. */
class Envelope {
  private readonly ring = new Float64Array(RMS);
  private at = 0;
  private sum = 0;
  private db = 0;

  next(power: number, reduction: number) {
    this.sum += power - this.ring[this.at];
    this.ring[this.at] = power;
    this.at = (this.at + 1) % RMS;
    const level = 10 * Math.log10(Math.max(this.sum / RMS, 1e-20));
    const target = reduction * Math.min(1, Math.max(0, (level + 42) / 18));
    const k = target > this.db ? ATTACK : RELEASE;
    this.db = k * this.db + (1 - k) * target;
    return this.db;
  }
}

/** Stretch one continuous change of clock, then apply authored controls on
 * each span. A redundant split must not reset waveform alignment. */
function* runs(spans: AudioSpan[]) {
  let begin = 0;
  for (let i = 1; i <= spans.length; i++) {
    const prev = spans[i - 1], next = spans[i];
    if (next && connected(prev, next) && sameSlope(prev, next)) continue;
    yield spans.slice(begin, i);
    begin = i;
  }
}

function sameSlope(a: AudioSpan, b: AudioSpan) {
  const [ap, aq] = a.rate ?? [a.sourceEnd - a.sourceStart, a.outEnd - a.outStart];
  const [bp, bq] = b.rate ?? [b.sourceEnd - b.sourceStart, b.outEnd - b.outStart];
  return BigInt(ap) * BigInt(bq) === BigInt(bp) * BigInt(aq);
}

async function resolvePieces(session: AudioSession, tracks: Map<string, Track>, req: MixRequest) {
  const pieces: Piece[] = [];
  const meters = new Map<string, Float64Array>();
  const first = new Map<number, AudioSpan[]>(), last = new Map<number, AudioSpan[]>();
  const mark = (map: Map<number, AudioSpan[]>, key: number, span: AudioSpan) => {
    const list = map.get(key) ?? [];
    list.push(span);
    map.set(key, list);
  };
  let from = req.start;
  for (const track of tracks.values()) {
    for (const s of track.spans) { mark(first, s.outStart, s); mark(last, s.outEnd, s); }
    if (!track.source || track.start >= req.end || track.end <= req.start) continue;
    const sidechain = tracks.get(track.source)!;
    track.meter = new Envelope();
    meters.set(track.source, new Float64Array(BLOCK));
    from = Math.min(from, sidechain.start);
  }
  for (const [id, owner] of tracks) {
    const needed = meters.has(id) ? from : req.start;
    for (const run of runs(owner.spans)) {
      const a = run[0], b = run[run.length - 1];
      if (a.outStart >= req.end || b.outEnd <= needed) continue;
      const source = await session.decode(a);
      const { plane, start } = await stretch(
        session, source, a.sourceStart, b.sourceEnd - a.sourceStart, b.outEnd - a.outStart,
      );
      for (const span of run) {
        if (span.outStart >= req.end || span.outEnd <= needed) continue;
        const before = last.get(span.outStart), after = first.get(span.outEnd);
        const edge = Math.min(EDGE, span.outEnd - span.outStart);
        const rampIn = before && !before.some(prev => connected(prev, span)) ? edge : 0;
        const rampOut = after && !after.some(next => connected(span, next)) ? edge : 0;
        pieces.push({ owner, span, plane, start: start + (span.outStart - a.outStart), rampIn, rampOut });
      }
    }
  }
  return { pieces, meters, from };
}

function connected(a: AudioSpan, b: AudioSpan) {
  return !b.sourceJump && a.outEnd === b.outStart && a.sourceEnd === b.sourceStart && a.channels === b.channels &&
    (a.digest || a.path) === (b.digest || b.path) && a.stream === b.stream && (a.origin ?? 0) === (b.origin ?? 0) &&
    a.duck === b.duck && (a.id === b.id || (
      parameter(a.gain, a.outEnd - 1, 0) === parameter(b.gain, b.outStart, 0) &&
      parameter(a.pan, a.outEnd - 1, 0) === parameter(b.pan, b.outStart, 0)
    ));
}

function parameter(value: Control | undefined, at: number, fallback: number) {
  return typeof value === "function" ? value(at) : (value ?? fallback);
}

function ramp(position: number, length: number) {
  return position >= length ? 1 : Math.sin(Math.PI * 0.5 * position / Math.max(1, length - 1));
}

function fade(piece: Piece, sample: number) {
  const { owner, span, rampIn, rampOut } = piece;
  const a = ramp(sample - owner.start, span.fade?.[0] ?? 0);
  const b = ramp(owner.end - 1 - sample, span.fade?.[1] ?? 0);
  return Math.min(a, ramp(sample - span.outStart, rampIn)) *
         Math.min(b, ramp(span.outEnd - 1 - sample, rampOut));
}

function mixPiece(
  piece: Piece, raw: Float32Array, first: number, at: number,
  mix: Float64Array, reduction?: Float64Array,
) {
  const { span, plane } = piece;
  const stereo = plane.channels === 2;
  for (let i = 0, s = first; i < raw.length; i += plane.channels, s++) {
    const k = s - at;
    const db = parameter(span.gain, s, 0) - (reduction?.[k] ?? 0);
    const pan = parameter(span.pan, s, 0);
    if (!Number.isFinite(db) || !Number.isFinite(pan) || Math.abs(pan) > 1) {
      throw new SoundError("audio_control", "Expected finite gain and pan in [-1,1] at sample " + s + ".", span.id);
    }
    const gain = 10 ** (db / 20) * fade(piece, s);
    const angle = (pan + 1) * Math.PI / 4;
    const l = stereo ? (pan > 0 ? Math.cos(pan * Math.PI / 2) : 1) : Math.cos(angle);
    const r = stereo ? (pan < 0 ? Math.cos(pan * Math.PI / 2) : 1) : Math.sin(angle);
    // A decoded signed zero is part of a lossless unity copy. Do not add an
    // implicit positive zero before the first contribution in either channel.
    const left = raw[i] * gain * l, right = raw[i + (stereo ? 1 : 0)] * gain * r;
    mix[2 * k] = mix[2 * k] === 0 ? left : mix[2 * k] + left;
    mix[2 * k + 1] = mix[2 * k + 1] === 0 ? right : mix[2 * k + 1] + right;
  }
}

const BLOCK = 16_384;
function renderBlock(
  pieces: Piece[], meters: Map<string, Float64Array>, tracks: Map<string, Track>,
  at: number, end: number, firstOutput: number,
) {
  const count = end - at;
  for (const data of meters.values()) data.fill(0);
  const inputs: { piece: Piece; first: number; raw: Float32Array }[] = [];
  for (const piece of pieces) {
    const { span, plane, start } = piece;
    const first = Math.max(at, span.outStart), last = Math.min(end, span.outEnd);
    if (last <= first) continue;
    const energy = meters.get(span.id);
    if (!energy && last <= firstOutput) continue;
    const raw = plane.read(start + first - span.outStart, last - first);
    if (energy) {
      for (let i = 0, k = first - at; i < raw.length; i += plane.channels, k++) {
        const x = raw[i], y = raw[i + plane.channels - 1];
        energy[k] = (x * x + y * y) * 0.5;
      }
    }
    if (last > firstOutput) inputs.push({ piece, first, raw });
  }
  const reductions = new Map<Track, Float64Array>();
  for (const track of tracks.values()) {
    if (!track.meter || !track.source) continue;
    const raw = meters.get(track.source)!;
    const values = new Float64Array(count);
    let knot = 0;
    for (let i = 0; i < count; i++) {
      const s = at + i;
      while (knot + 1 < track.spans.length && track.spans[knot + 1].outStart <= s) knot++;
      const span = track.spans[knot];
      const amount = parameter(span.reduction, Math.max(span.outStart, Math.min(s, span.outEnd - 1)), 8);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new SoundError("audio_control", "Sidechain reduction must be nonnegative.", span.id);
      }
      values[i] = track.meter.next(raw[i], amount);
    }
    reductions.set(track, values);
  }
  const out = new Float64Array(count * 2);
  for (const { piece, first, raw } of inputs) mixPiece(piece, raw, first, at, out, reductions.get(piece.owner));
  return Float32Array.from(out.subarray(Math.max(0, firstOutput - at) * 2));
}

// Stereo 32-bit IEEE float WAV with fact count. RF64 carries large renders.
function wav(samples: number) {
  const size = samples * 8, large = size + 48 > 0xffffffff;
  const header = Buffer.alloc(large ? 92 : 56);
  header.write(large ? "RF64" : "RIFF");
  header.writeUInt32LE(large ? 0xffffffff : size + 48, 4);
  header.write("WAVE", 8);
  if (large) {
    header.write("ds64", 12);
    header.writeUInt32LE(28, 16);
    header.writeBigUInt64LE(BigInt(size + 84), 20);
    header.writeBigUInt64LE(BigInt(size), 28);
    header.writeBigUInt64LE(BigInt(samples), 36);
  }
  const fmt = header.subarray(large ? 48 : 12);
  fmt.write("fmt ");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(3, 8);
  fmt.writeUInt16LE(2, 10);
  fmt.writeUInt32LE(HZ, 12);
  fmt.writeUInt32LE(HZ * 8, 16);
  fmt.writeUInt16LE(8, 20);
  fmt.writeUInt16LE(32, 22);
  fmt.write("fact", 24);
  fmt.writeUInt32LE(4, 28);
  fmt.writeUInt32LE(Math.min(0xffffffff, samples), 32);
  fmt.write("data", 36);
  fmt.writeUInt32LE(large ? 0xffffffff : size, 40);
  return header;
}

/** Pass the complete knots for each occurrence. Request ranges limit publication,
 * never the pre-roll required by sidechains, phase alignment or edge fades. */
export async function mixAudio(spans: readonly AudioSpan[], req: MixRequest): Promise<MixResult> {
  req.signal?.throwIfAborted();
  checkRange(req.start, req.end);
  const tracks = validateAudio(spans);
  const samples = req.end - req.start;
  const path = resolve(req.out);
  if (spans.some(s => resolve(s.path) === path)) {
    throw new SoundError("output_alias", "An output cannot replace an audio source.");
  }
  await mkdir(dirname(path), { recursive: true });
  const work = path + "." + randomUUID() + ".tmp";
  const session = await AudioSession.open(req.cacheDir, req.signal);
  const hash = createHash("sha256");
  let peak = 0, clipped = 0;
  try {
    const { pieces, meters, from } = await resolvePieces(session, tracks, req);
    const fd = openSync(work, "wx");
    try {
      const header = wav(samples);
      writeFully(fd, header);
      hash.update(header);
      for (let at = from; at < req.end; at += BLOCK) {
        await setImmediate(undefined, { signal: req.signal });
        const end = Math.min(req.end, at + BLOCK);
        const data = renderBlock(pieces, meters, tracks, at, end, req.start);
        for (let i = 0; i < data.length; i++) {
          const value = Math.abs(data[i]);
          if (!Number.isFinite(value)) throw new SoundError("audio_overflow", "Non-finite PCM in output.");
          if (value > 1) clipped++;
          peak = Math.max(peak, value);
        }
        const bytes = asBytes(data);
        writeFully(fd, bytes);
        hash.update(bytes);
        if (end > req.start) req.onProgress?.(end - req.start, samples);
      }
    } finally { closeSync(fd); }
    req.signal?.throwIfAborted();
    await rename(work, path);
    return { path, samples, peak, clipped, digest: hash.digest("hex") };
  } finally {
    await session.close();
    await rm(work, { force: true, maxRetries: 3 });
  }
}
