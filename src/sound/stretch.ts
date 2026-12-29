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

/** A repeated high-frequency onset sounds like a second hit. Detect abrupt
 * rises relative to the previous 12.5 ms on *either* channel. A falling step
 * lacks the energy rise and cannot create a second protection interval. */
async function attacks(plane: Plane, start: number, length: number, signal?: AbortSignal,
                              purpose: "stretch" | "marker" = "stretch") {
  const hop = 120, block = hop * 400, channels = plane.channels;
  // A marker needs a measured predecessor and an attack above -60 dBFS.
  // Exclude isolated codec pre-echo when a trim ends just before an impulse.
  const history = purpose === "marker" ? 5 * hop : 0;
  const floor = purpose === "marker" ? .001 : 1e-6;
  const recent = new Float64Array(5);
  const prior = new Float64Array(channels);
  let power = 0, index = 0;
  const events: { at: number; strength: number; channel: number }[] = [];
  for (let base = 0; base < length; base += block) {
    await setImmediate(undefined, { signal });
    const count = Math.min(block, length - base);
    const values = plane.read(start + base, count);
    for (let i = 0; i < count; i += hop) {
      let peak = 0, energy = 0, at = i, channel = 0;
      const end = Math.min(i + hop, count);
      for (let k = i; k < end; k++) {
        for (let c = 0; c < channels; c++) {
          const sample = values[k * channels + c];
          // A compressed impulse may have a steeper falling edge one sample
          // later. The marker follows rising magnitude, never the release.
          const rise = purpose === "marker" ?
            Math.abs(sample) - Math.abs(prior[c]) : Math.abs(sample - prior[c]);
          energy += sample * sample;
          if (rise > peak) { at = k; peak = rise; channel = c; }
          prior[c] = sample;
        }
      }
      const historyPower = purpose === "marker" ? recent.reduce((a,b) => a + b, 0) : power;
      const baseline = Math.max(1e-14, historyPower / recent.length);
      if (base + at >= history && energy > baseline * 8 && peak > floor && peak * peak * hop > baseline * 12) {
        const candidate = { at: base + at, channel, strength: peak * Math.log1p(energy / baseline) };
        const last = events.at(-1);
        if (last && candidate.at - last.at < 2400) {
          if (candidate.strength > last.strength) events[events.length - 1] = candidate;
        } else events.push(candidate);
      }
      power += energy - recent[index];
      recent[index] = energy;
      index = (index + 1) % recent.length;
    }
  }
  return events;
}

/** Align analysis to the original recording. Local pre-roll distinguishes a
 * genuine attack at the trim from a synthetic jump out of silence. Only
 * onsets inside the requested half-open interval are ever published. */
export async function observedOnsets(source: Plane, start: number, end: number, signal?: AbortSignal) {
  const hop = 120, history = 600, separation = 2400;
  const relative = start - source.origin - history - separation;
  const a = source.origin + Math.max(0, Math.floor(relative / hop) * hop);
  const b = Math.min(source.origin + source.samples, end + separation + hop);
  const events = await attacks(source, a, b - a, signal, "marker");
  return events.filter(e => a + e.at >= start && a + e.at < end)
    .map(({ at, strength, channel }) => ({ sample: a + at, strength, channel }));
}

function position(source: number, length: number, target: number) {
  if (Number.isSafeInteger(source * target)) return Math.ceil(source * target / length);
  return Number((BigInt(source) * BigInt(target) + BigInt(length - 1)) / BigInt(length));
}

/** Fixed endpoints with overlapping, pitch-preserving grains. Only one grain and
 * its search interval are resident. Every stage emits exactly target samples. */
async function region(source: Plane, start: number, length: number, target: number, out: number, signal?: AbortSignal) {
  const ch = source.channels;
  const hop = Math.min(768, Math.floor(Math.min(length, target) / 3));
  if (hop < 1) throw new SoundError("rate_support", "Insufficient waveform to stretch this knot.");
  const width = hop * 2;
  const steps = Math.ceil((target - width) / hop);
  const search = Math.floor(hop * 0.6);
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
}

/** Protect the high-salience onset and its tail with a unit-speed core. Both
 * edges of every adjacent WSOLA region are fixed, so joins stay contiguous.
 * All intermediate stages map the original event time instead of adding hops. */
async function stage(source: Plane, start: number, length: number, target: number, file: string,
                     original: number, events: number[], signal?: AbortSignal) {
  const fd = openSync(file, "wx");
  try {
    let left = 0, dest = 0;
    for (const [i, event] of events.entries()) {
      const anchor = position(event, original, length), to = position(event, original, target);
      const next = events[i+1] ?? original;
      const right = position(next, original, length), end = position(next, original, target);
      const before = Math.min(192, Math.floor(Math.min(anchor - left, to - dest) / 4));
      const after = Math.min(576, Math.floor(Math.min(right - anchor, end - to) / 4));
      if (before < 1 || after < 1) continue;
      await region(source, start + left, anchor - before - left, to - before - dest, fd, signal);
      writeFully(fd, asBytes(source.read(start + anchor - before, before + after)));
      left = anchor + after;
      dest = to + after;
    }
    await region(source, start + left, length - left, target - dest, fd, signal);
  } finally { closeSync(fd); }
}

export async function stretch(
  session: AudioSession, source: Plane, start: number, length: number, target: number,
) {
  if (length <= 0 || target <= 0) {
    throw new SoundError("audio_reverse", "Audio stretching requires a positive rate.",
      undefined, "Mute or detach the reverse or frozen production sound.");
  }
  if (length === target) return { plane: source, start };
  const original = length;
  const events = (await attacks(source, start, length, session.signal)).map(event => event.at);
  while (length !== target) {
    const count = Math.max(Math.ceil(length * 2 / 3), Math.min(target, Math.floor(length * 1.5)));
    if (count === length) throw new SoundError("rate_support", "Insufficient waveform to stretch this knot.");
    const key = fingerprint(["wsola-v2", source.digest, source.channels, source.origin, start, length, count, original, events]);
    source = await session.materialize(key, source.channels, 0, (file) =>
      stage(source, start, length, count, file, original, events, session.signal));
    start = 0;
    length = count;
  }
  return { plane: source, start };
}
