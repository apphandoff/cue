import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { child, fingerprint } from "./io.js";
import { HZ, SoundError, type PrepareAudioRequest, type TimedToken, type Window } from "./types.js";
import { normalizeWord } from "./words.js";

const MODEL = "whisper-large-v3";
const API = "https://api.groq.com/openai/v1/audio/transcriptions";
const HALF_SECOND = HZ / 2;
interface SpeechWindow {
  /** Only the necessary source window, bounded by the authorized request. */
  send: Window;
  /** Logical ownership without the overlap used for reconciliation. */
  own: Window;
}

/** Prefer the middle of observed silence. Keep one second of overlap at an
 * unavoidable cut in continuous speech. Cap uncompressed 16 kHz WAV under 16 MB. */
export function speechWindows(voice: readonly Window[], start: number, end: number, length = HZ * 480) {
  if (length < HZ * 4) throw new SoundError("speech_window", "Speech windows require at least four seconds.");
  const windows: SpeechWindow[] = [];
  const observed = voice.filter(([a, b]) => a < end && b > start);
  if (!observed.length) return windows;
  const lo = Math.max(start, observed[0][0] - HALF_SECOND);
  const hi = Math.min(end, observed.at(-1)![1] + HALF_SECOND);
  let at = lo;
  while (at < hi) {
    const stop = Math.min(at + length, hi);
    let boundary = stop;
    if (stop < hi) {
      let best = -Infinity;
      for (let i = 1; i < observed.length; i++) {
        const a = observed[i - 1][1], b = observed[i][0];
        const mid = Math.floor((a + b) / 2);
        if (mid < at + length / 2 || mid > stop) continue;
        const score = Math.min(HZ, b - a) - (stop - mid) * .025;
        if (score > best) { best = score; boundary = mid; }
      }
    }
    const filled = observed.filter(([a, b]) => a < boundary && b > at);
    if (filled.length) {
      const first = Math.max(at - HALF_SECOND, filled[0][0] - HALF_SECOND, lo);
      const last = Math.min(boundary + HALF_SECOND, filled.at(-1)![1] + HALF_SECOND, hi);
      windows.push({ send: [first, last], own: [at, boundary] });
    }
    at = boundary;
  }
  return windows;
}

interface Word { word: string; start: number; end: number }
interface ProviderResponse {
  language?: string;
  words: Word[];
  segments: Record<string, unknown>[];
  duration?: number;
  x_groq?: { id?: string };
}

function providerResponse(data: unknown): data is ProviderResponse {
  const obj = data as ProviderResponse;
  return obj && Array.isArray(obj.words) && Array.isArray(obj.segments)
    && obj.words.every(w => typeof w.word === "string" && Number.isFinite(w.start) && Number.isFinite(w.end));
}

interface Submission {
  response: ProviderResponse;
  key: string;
  digest: string;
}
interface Copy {
  pcm: string;
  base: number;
  dir: string;
  voice: Window[];
}

/** Submit once for this immutable source window. A committed receipt remains
 * readable offline. A crash after sending leaves an uncertain ticket that can
 * never initiate another upload. The synchronous provider has no cancel handle. */
async function submit(req: PrepareAudioRequest, copy: Copy, window: SpeechWindow): Promise<Submission> {
  if (!req.cacheDir) throw new SoundError("receipt_required", "Remote requests require a persistent receipt directory.");
  const dir = join(req.cacheDir, "receipts", "groq");
  const key = fingerprint([MODEL, req.digest, req.stream, req.origin ?? 0, window.send, req.language, "mono-flac16-v1"]);
  const receipt = join(dir, key + ".json");
  try {
    const saved = JSON.parse(await readFile(receipt, "utf8")) as Submission;
    if (saved.key === key && saved.digest === fingerprint([key, saved.response]) && providerResponse(saved.response)) {
      return saved;
    }
    throw new SoundError("receipt_invalid", "The remote speech receipt failed validation.");
  } catch (e) {
    if (e instanceof SyntaxError) throw new SoundError("receipt_invalid", "The remote speech receipt is incomplete.");
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (req.allowRemote !== true) throw new SoundError("remote_not_allowed", "Speech upload requires explicit per-request authorization.");
  if (!process.env.GROQ_API_KEY) {
    throw new SoundError("provider_unavailable", "Groq speech credentials are unavailable.",
      undefined, "Use the local speech provider or configure GROQ_API_KEY in the backend environment.");
  }
  const media = join(copy.dir, randomUUID() + ".flac");
  const [a, b] = window.send;
  await child("ffmpeg", [
    "-nostdin", "-v", "error", "-f", "f32le", "-ar", String(HZ), "-ac", String(req.channels),
    "-i", copy.pcm, "-af", "atrim=start_sample=" + (a - copy.base) + ":end_sample=" + (b - copy.base),
    "-map_metadata", "-1", "-ar", "16000", "-ac", "1", "-c:a", "flac", "-sample_fmt", "s16", "-y", media,
  ], req.signal);
  const body = new FormData();
  body.append("model", MODEL);
  body.append("response_format", "verbose_json");
  body.append("timestamp_granularities[]", "word");
  body.append("timestamp_granularities[]", "segment");
  body.append("temperature", "0");
  if (req.language) body.append("language", req.language);
  body.append("file", new Blob([await readFile(media)], { type: "audio/flac" }), "speech.flac");
  req.signal?.throwIfAborted();
  await mkdir(dir, { recursive: true });
  const ticket = join(dir, key + ".submitted");
  try {
    const fd = await open(ticket, "wx");
    try {
      await fd.writeFile(JSON.stringify({ key, send: window.send, model: MODEL, submittedAt: Date.now() }));
      await fd.sync();
    } finally { await fd.close(); }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new SoundError("submission_uncertain", "This window was already submitted and has no verified response.",
        undefined, "Review receipt " + key + " or prepare the same interval locally.");
    }
    throw e;
  }
  let payload: unknown;
  try {
    const result = await fetch(API, {
      method: "POST", body, signal: req.signal, redirect: "error",
      headers: { Authorization: "Bearer " + process.env.GROQ_API_KEY },
    });
    if (!result.ok) {
      await result.body?.cancel();
      throw new SoundError("provider_rejected", "Groq rejected the speech request with HTTP " + result.status + ".",
        undefined, "Inspect receipt " + key + " or prepare the same interval locally.");
    }
    payload = await result.json();
  } catch (e) {
    req.signal?.throwIfAborted();
    if (e instanceof SoundError) throw e;
    throw new SoundError("submission_uncertain", "Could not verify the speech response.",
      undefined, "Review receipt " + key + " before considering any new submission.");
  }
  if (!providerResponse(payload)) {
    throw new SoundError("receipt_invalid", "Groq returned no usable word and segment table.");
  }
  const saved = { response: payload, key, digest: fingerprint([key, payload]) };
  const work = join(dir, randomUUID() + ".pending");
  await writeFile(work, JSON.stringify(saved));
  await rename(work, receipt);
  return saved;
}

interface Observation extends SpeechWindow {
  words: TimedToken[];
}
function overlaps(a: TimedToken, b: TimedToken) {
  return Math.max(0, Math.min(a.endSample, b.endSample) - Math.max(a.startSample, b.startSample));
}
const middle = (w: TimedToken) => (w.startSample + w.endSample) / 2;

/** Reconcile overlaps using supported word identity with temporal and immediate
 * lexical neighbors. Contradictory observations at a boundary stay unresolved. */
export function reconcileWindows(chunks: readonly Observation[]) {
  const suppressed = new Set<TimedToken>();
  const included = new Set<TimedToken>();
  const unresolved: string[] = [];
  for (let i = 1; i < chunks.length; i++) {
    const left = chunks[i - 1], right = chunks[i];
    const a = right.send[0], b = left.send[1];
    if (a >= b) continue;
    const earlier = left.words.filter(w => w.endSample > a);
    const later = right.words.filter(w => w.startSample < b);
    let last = -1;
    for (let l = 0; l < earlier.length; l++) {
      const word = earlier[l];
      const text = normalizeWord(word.original);
      const candidates = later.map((other, r) => {
        const overlap = overlaps(word, other);
        if (r <= last || !overlap || !text || normalizeWord(other.original) !== text) return { r, score: 0 };
        const neighbors = [-1, 1].filter(d => earlier[l+d] && later[r+d] &&
          normalizeWord(earlier[l+d].original) === normalizeWord(later[r+d].original)).length;
        const length = Math.max(1, Math.min(word.endSample - word.startSample, other.endSample - other.startSample));
        return { r, score: overlap / length + neighbors * .5 };
      }).filter(m => m.score >= .25).sort((x, y) => y.score - x.score);
      if (candidates.length && candidates[0].score > (candidates[1]?.score ?? 0)) {
        last = candidates[0].r;
        const alt = later[last];
        const chooseLeft = b - middle(word) >= middle(alt) - a;
        suppressed.add(chooseLeft ? alt : word);
        included.add(chooseLeft ? word : alt);
      }
    }
    const seam = left.own[1];
    for (const word of [...earlier, ...later]) {
      if (included.has(word) || suppressed.has(word)) continue;
      if (word.startSample < seam + HZ * .08 && word.endSample > seam - HZ * .08) {
        suppressed.add(word);
        unresolved.push(word.original);
      }
    }
  }
  const tokens = chunks.flatMap(chunk => chunk.words.filter(w =>
    !suppressed.has(w) && (included.has(w) || (middle(w) >= chunk.own[0] && middle(w) < chunk.own[1]))));
  return { tokens, unresolved };
}

export async function remoteSpeech(req: PrepareAudioRequest, copy: Copy) {
  const windows = speechWindows(copy.voice, req.start, req.end);
  const observations: Observation[] = [];
  const receipts = [];
  let language = req.language;
  for (const window of windows) {
    req.signal?.throwIfAborted();
    const receipt = await submit(req, copy, window);
    language ??= receipt.response.language;
    const [a, b] = window.send;
    const words = receipt.response.words.map(w => ({
      original: w.word.trim(), startSample: Math.max(a, a + Math.round(w.start * HZ)),
      endSample: Math.min(b, a + Math.round(w.end * HZ)),
    })).filter(w => normalizeWord(w.original));
    observations.push({ ...window, words });
    receipts.push({ ...receipt, ...window });
  }
  return { ...reconcileWindows(observations), metadata: {
    language: language === "english" ? "en" : language, model: MODEL, receipts,
  } };
}
