import { closeSync, openSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { AudioSession, Plane, asBytes, fingerprint, writeFully } from "./io.js";
import { SoundError } from "./types.js";

/** Both channels use one waveform-similarity offset, so a centered voice cannot
 * wander between the speakers. Bias towards the authored time on ties or silence. */
function align(tail: Float32Array, input: Float32Array, channels: number,
               predicted: number, maximum: number, overlap: number) {
  const stop = overlap * channels;
  const score = (offset: number, stride: number) => {
    let dot = 0, a = 0, b = 0;
    for (let i = 0; i < stop; i += stride * channels) {
      for (let c = i; c < i + channels; c++) {
        const x = tail[c], y = input[c + offset * channels];
        dot += x * y;
        a += x * x;
        b += y * y;
      }
    }
    return dot / Math.max(1e-15, Math.sqrt(a * b));
  };
  let chosen = predicted;
  const scan = (lo: number, hi: number, step: number, stride: number) => {
    const merit = (offset: number) => score(offset, stride) - Math.abs(offset - predicted) * 0.0002;
    let best = merit(chosen);
    for (let n = lo; n <= hi; n += step) {
      const value = merit(n);
      if (value > best) { chosen = n; best = value; }
    }
  };
  if (maximum > 0) {
    scan(0, maximum, 4, 5);
    scan(Math.max(0, chosen - 5), Math.min(maximum, chosen + 5), 1, 1);
  }
  return { shift: chosen, correlation: Math.max(0, Math.min(1, score(chosen, 1))) };
}

/** Fixed endpoints with overlapping, pitch-preserving grains. Only one grain and
 * its search interval are resident. Every stage emits exactly target samples. */
async function stage(source: Plane, start: number, length: number, target: number, file: string, signal?: AbortSignal) {
  const ch = source.channels;
  const hop = Math.min(768, Math.floor(Math.min(length, target) / 3));
  if (hop < 1) throw new SoundError("rate_support", "Insufficient waveform to stretch this knot.");
  const width = hop * 2;
  const steps = Math.ceil((target - width) / hop);
  const search = Math.floor(hop * 0.6);
  const out = openSync(file, "wx");
  try {
    let prior = source.read(start, width);
    let at = 0;
    for (let i = 1; i <= steps; i++) {
      if (i % 64 === 0) await setImmediate(undefined, { signal });
      const next = Math.round(i * (target - width) / steps);
      const want = Math.round(i * (length - width) / steps);
      const lo = i === steps ? want : Math.max(0, want - search);
      const hi = i === steps ? want : Math.min(length - width, want + search);
      const grain = source.read(start + lo, width + hi - lo);
      const copied = next - at;
      const overlap = width - copied;
      const tail = prior.subarray(copied * ch);
      const { shift, correlation } = align(tail, grain, ch, want - lo, hi - lo, overlap);
      const selected = grain.subarray(shift * ch, (shift + width) * ch);
      for (let j = 0; j < overlap; j++) {
        const b = 0.5 - 0.5 * Math.cos(Math.PI * (j + 0.5) / overlap), a = 1 - b;
        // Unity for in-phase material, equal power when grains decorrelate.
        const norm = 1 / Math.sqrt(a * a + b * b + 2 * a * b * correlation);
        for (let c = 0; c < ch; c++) {
          const k = j * ch + c;
          selected[k] = (tail[k] * a + selected[k] * b) * norm;
        }
      }
      writeFully(out, asBytes(prior.subarray(0, copied * ch)));
      prior = selected;
      at = next;
    }
    writeFully(out, asBytes(prior));
  } finally { closeSync(out); }
}

export async function stretch(
  session: AudioSession, source: Plane, start: number, length: number, target: number,
) {
  if (length <= 0 || target <= 0) {
    throw new SoundError("audio_reverse", "Audio stretching requires a positive rate.",
      undefined, "Mute or detach the reverse or frozen production sound.");
  }
  while (length !== target) {
    const count = Math.max(Math.ceil(length / 2), Math.min(target, length * 2));
    const key = fingerprint(["wsola-v1", source.digest, source.channels, source.origin, start, length, count]);
    source = await session.materialize(key, source.channels, 0, (file) =>
      stage(source, start, length, count, file, session.signal));
    start = 0;
    length = count;
  }
  return { plane: source, start };
}
