import { setImmediate } from "node:timers/promises";
import { AudioSession, checkRange, fileHash, fingerprint, validateSource, type Plane } from "./io.js";
import { HZ, SoundError, type AudioEvidence, type PrepareAudioRequest, type TimedToken, type Window } from "./types.js";
import { attacks } from "./stretch.js";
import { remoteSpeech } from "./remote.js";
import { normalizeWord, survivingTokenIds } from "./words.js";

const HOP = HZ / 200; // 5 ms
const MONO_FLOOR = .5 / 32768; // below the least step in the 16-bit transfer
const QUIET = 10 ** (-36 / 10);

/** Measure the recording, including its stream offset. No linguistic inference
 * or context from a cut-out sentence contributes to the word intervals. */
async function energy(source: Plane, start: number, end: number, signal?: AbortSignal) {
  const base = Math.floor(start / HOP) * HOP;
  const power = new Float64Array(Math.ceil((end - base) / HOP));
  const channels = source.channels;
  let peak = 0, mono = 0;
  for (let offset = start; offset < end; offset += HZ) {
    await setImmediate(undefined, { signal });
    const data = source.read(offset, Math.min(HZ, end - offset));
    for (let i = 0, sample = offset; i < data.length; i += channels, sample++) {
      const l = data[i], r = data[i + channels - 1];
      peak = Math.max(peak, Math.abs(l), Math.abs(r));
      mono = Math.max(mono, Math.abs((l + r) / 2));
      power[Math.floor((sample - base) / HOP)] += (l*l + r*r) / (2 * HOP);
    }
  }
  if (!Number.isFinite(peak)) throw new SoundError("audio_corrupt", "Invalid sound samples in the source interval.");
  return { base, power, peak, mono };
}

type Levels = Awaited<ReturnType<typeof energy>>;

/** A peak is the center of a measured 25 ms RMS window entirely within
 * the observed word. Very short words have no fabricated peak. */
function wordPeak(word: TimedToken, { base, power }: Levels) {
  let best = 0, sample: number | undefined;
  for (let k = Math.ceil((word.startSample - base) / HOP); base + (k + 5) * HOP <= word.endSample; k++) {
    const value = power[k] + power[k+1] + power[k+2] + power[k+3] + power[k+4];
    if (value > best) { best = value; sample = base + (k + 2.5) * HOP; }
  }
  return sample;
}

/** A pause must lie between supported words, avoid unresolved windows and
 * have measured low energy. A trim, an ASR gap or room noise alone is insufficient. */
export function observedPauses(tokens: TimedToken[], gaps: Window[], { base, power }: Pick<Levels, "base" | "power">) {
  const voice: Window[] = [], pauses: Window[] = [];
  for (const { startSample: a, endSample: b } of tokens) {
    const last = voice.at(-1);
    if (last && last[1] >= a) voice[voice.length - 1] = [last[0], Math.max(last[1], b)];
    else voice.push([a, b]);
  }
  for (let i = 1; i < voice.length; i++) {
    const a = voice[i-1][1], b = voice[i][0];
    if (gaps.some(([s,e]) => e > a && s < b)) continue;
    const stop = Math.floor((b - base) / HOP);
    let first = -1;
    for (let k = Math.ceil((a - base) / HOP); k <= stop; k++) {
      if (k < stop && power[k] < QUIET) {
        if (first < 0) first = k;
      } else if (first >= 0) {
        pauses.push([base + first * HOP, base + k * HOP]);
        first = -1;
      }
    }
  }
  return { voice, pauses };
}

/** On-demand evidence. Submit only the intersection with the physically
 * present decoded stream. FFmpeg has already consumed AAC skip and padding. */
export async function prepareAudio(req: PrepareAudioRequest): Promise<AudioEvidence> {
  req.signal?.throwIfAborted();
  validateSource(req);
  checkRange(req.start, req.end);
  if (!["speech", "transient"].includes(req.kind) || req.provider != null && req.provider !== "groq") {
    throw new SoundError("provider_unavailable", "Speech requires Groq whisper-large-v3.");
  }
  if (("timed" in req && req.timed != null) || ("transcript" in req && req.transcript != null)) {
    throw new SoundError("speech_input", "Only provider word timestamps are supported.");
  }
  const digest = await fileHash(req.path, req.signal);
  if (req.digest && digest !== req.digest) {
    throw new SoundError("source_changed", "The recording has changed since registration.");
  }
  const session = await AudioSession.open(req.cacheDir, req.signal);
  try {
    const source = await session.decode({ ...req, digest });
    const start = Math.max(req.start, source.origin), end = Math.min(req.end, source.origin + source.samples);
    if (start >= end) throw new SoundError("audio_empty", "No sound stream overlaps the requested interval.");
    req.onProgress?.(1, 3);
    const levels = await energy(source, start, end, req.signal);
    const stream = req.stream ?? "a:0";
    const metadata: Record<string, unknown> = {
      kind: req.kind, source: digest, stream, origin: source.origin, timeBase: [1, HZ], requested: [req.start, req.end],
      support: [start, end], channels: source.channels, peak: levels.peak,
    };
    const data: Omit<AudioEvidence, "digest" | "tokens"> = {
      provider: "pcm", sampleRate: HZ, start, end, state: levels.peak ? "ready" : "silent",
      validIntervals: [[start, end]], transients: [], voice: [], pauses: [], unresolved: [], metadata,
    };
    let words: TimedToken[] = [];
    if (levels.peak && req.kind === "speech") {
      if (levels.mono < MONO_FLOOR) {
        throw new SoundError("speech_missing", "The selected interval has no representable mono signal.");
      }
      const result = await remoteSpeech({ ...req, start, end, digest },
        { pcm: source.path, base: source.origin, dir: session.dir });
      words = result.tokens;
      const { voice, pauses } = observedPauses(words, result.gaps, levels);
      data.provider = "groq";
      data.voice = voice;
      data.pauses = pauses;
      data.unresolved = result.unresolved;
      if (result.unresolved.length) data.state = "partial";
      Object.assign(metadata, result.metadata, { gaps: result.gaps, voiceBasis: "timed_words", pauseMaxDb: -36 });
    } else if (levels.peak && req.kind === "transient") {
      // Require a measured energy history. A new decoding window is not an attack.
      const events = await attacks(source, start, end - start, req.signal, 600);
      data.transients = events.map(({ at, strength, channel }) => ({ sample: start + at, strength, channel }));
      metadata.method = "waveform-rise";
      if (!data.transients.length) data.state = "partial";
    }
    req.onProgress?.(2, 3);
    const prior = req.prior;
    const old = prior?.metadata.source === digest && prior.metadata.stream === stream &&
      prior.metadata.origin === source.origin ? prior.tokens : [];
    const ids = survivingTokenIds(old, words);
    const observed = words.map((word, i) => {
      const normalized = normalizeWord(word.original);
      const id = ids[i] ?? "w" + fingerprint([digest, stream, normalized, word.startSample, word.endSample]).slice(0, 24);
      return { ...word, normalized, id, sampleRate: HZ as typeof HZ, provider: data.provider,
        sourcePTS: word.startSample, peakSample: wordPeak(word, levels) };
    });
    if (new Set(observed.map(t => t.id)).size !== observed.length) {
      throw new SoundError("speech_ambiguous", "Multiple observations claim the same source word.");
    }
    const evidenceDigest = fingerprint([req.kind, data, observed]);
    const tokens = observed.map(t => ({ ...t, evidenceDigest }));
    req.signal?.throwIfAborted();
    req.onProgress?.(3, 3);
    return { ...data, tokens, digest: evidenceDigest };
  } finally { await session.close(); }
}
