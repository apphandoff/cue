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

/** Every sample sent to the provider is already inside the requested
 * interval. Adjacent requests share a second of context, without gaps in
 * ownership or a tiny final request with no linguistic context. */
export function speechWindows(start: number, end: number, length = HZ * 480): SpeechWindow[] {
  if (![start, end, length].every(Number.isSafeInteger) || start >= end || length < 4 * HZ) {
    throw new SoundError("speech_window", "Expected an increasing interval and a valid request capacity.");
  }
  const count = Math.max(1, Math.ceil((end - start - HZ) / (length - HZ)));
  const windows: SpeechWindow[] = [];
  let a = start;
  for (let i = 1; i <= count; i++) {
    const lo = i === 1 ? a : a - HALF_SECOND;
    const remaining = end - lo + (count - i) * HZ;
    const hi = lo + Math.ceil(remaining / (count + 1 - i));
    const b = i === count ? hi : hi - HALF_SECOND;
    windows.push({ send: [lo, hi], own: [a, b] });
    a = b;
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
    && (obj.language == null || typeof obj.language === "string")
    && (obj.duration == null || (Number.isFinite(obj.duration) && obj.duration >= 0))
    && obj.words.every(w => w && typeof w.word === "string" && Number.isFinite(w.start) && Number.isFinite(w.end));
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
}

/** Downmix only after trimming the decoded stream. The first FLAC sample
 * corresponds to the absolute sample a, including the recording offset. */
export async function encodeSpeechWindow(req: PrepareAudioRequest, copy: Copy, [a,b]: Window) {
  const media = join(copy.dir, randomUUID() + ".flac");
  if (![a, b].every(Number.isSafeInteger) || a < copy.base || a < req.start || b > req.end || b <= a) {
    throw new SoundError("speech_window", "The speech window exceeds the authorized interval.");
  }
  await child("ffmpeg", [
    "-nostdin", "-v", "error", "-f", "f32le", "-ar", String(HZ), "-ac", String(req.channels),
    "-i", copy.pcm, "-af", "atrim=start_sample=" + (a - copy.base) + ":end_sample=" + (b - copy.base),
    "-map_metadata", "-1", "-ar", "16000", "-ac", "1", "-c:a", "flac", "-sample_fmt", "s16", "-y", media,
  ], req.signal);
  const probe = await child("ffprobe", [
    "-v", "error", "-show_entries", "stream=channels,sample_rate,duration_ts", "-of", "json", media,
  ], req.signal);
  const { streams: [format] } = JSON.parse(probe);
  if (!format || format.channels !== 1 || format.sample_rate !== "16000" || !Number.isInteger(format.duration_ts) ||
      Math.abs(format.duration_ts * 3 - (b - a)) > 2) {
    throw new SoundError("audio_duration", "The speech export disagrees with its selected source interval.");
  }
  return media;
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
    if (saved?.key === key && saved.digest === fingerprint([key, saved.response]) && providerResponse(saved.response)) {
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
      undefined, "Configure GROQ_API_KEY in the backend environment.");
  }
  const media = await encodeSpeechWindow(req, copy, window.send);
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
        undefined, "Review receipt " + key + ".");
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
        undefined, "Inspect receipt " + key + ".");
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
const midpoint = (w: TimedToken) => (w.startSample + w.endSample) / 2;

function sameObservation(a: TimedToken, b: TimedToken) {
  const overlap = Math.min(a.endSample, b.endSample) - Math.max(a.startSample, b.startSample);
  const shorter = Math.min(a.endSample - a.startSample, b.endSample - b.startSample);
  return overlap > 0 && 4 * overlap >= shorter && normalizeWord(a.original) === normalizeWord(b.original);
}

/** A maximum monotone correspondence can have several equally good paths
 * through repeated words. Only pairs common to all those paths are safe.
 * Dynamic programming is restricted to the overlap, never the entire take. */
function uniquePairs(left: TimedToken[], right: TimedToken[]) {
  const rows = left.length, cols = right.length;
  const table = () => Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1));
  const forward = table(), backward = table();
  const pairs = left.map(a => right.map(b => sameObservation(a, b)));
  for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
    forward[i+1][j+1] = pairs[i][j] ? 1 + forward[i][j] : Math.max(forward[i][j+1], forward[i+1][j]);
  }
  for (let i = rows - 1; i >= 0; i--) for (let j = cols - 1; j >= 0; j--) {
    backward[i][j] = pairs[i][j] ? 1 + backward[i+1][j+1] : Math.max(backward[i+1][j], backward[i][j+1]);
  }
  const count = forward[rows][cols];
  const ranks = Array.from({ length: count }, (): [TimedToken, TimedToken][] => []);
  for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
    const rank = forward[i][j];
    if (pairs[i][j] && rank + 1 + backward[i+1][j+1] === count) ranks[rank].push([left[i], right[j]]);
  }
  return ranks.flatMap(candidates => candidates.length === 1 ? candidates : []);
}

/** Keep the observation with more context, including its exact times. Never
 * average word boundaries or manufacture a pause across an unresolved seam. */
export function reconcileWindows(chunks: readonly Observation[]) {
  const dropped = new Set<TimedToken>();
  const conflicts = new Set<TimedToken>();
  const ordered = chunks.slice().sort((a, b) => a.send[0] - b.send[0] || b.send[1] - a.send[1]);
  const context = (w: TimedToken, [a, b]: Window) => Math.min(midpoint(w) - a, b - midpoint(w));
  for (const [i, left] of ordered.entries()) for (let j = i+1; j < ordered.length; j++) {
    const right = ordered[j];
    const start = right.send[0], end = Math.min(left.send[1], right.send[1]);
    if (start >= end) break;
    const intersects = (w: TimedToken) => w.endSample > start && w.startSample < end;
    const wordsA = left.words.filter(intersects);
    const wordsB = right.words.filter(intersects);
    const matched = new Set<TimedToken>();
    for (const [a, b] of uniquePairs(wordsA, wordsB)) {
      if (a !== b) dropped.add(context(a, left.send) >= context(b, right.send) ? b : a);
      matched.add(a); matched.add(b);
    }
    for (const word of [...wordsA, ...wordsB]) {
      if (matched.has(word)) continue;
      // A word cut by the edge of the *other* request still has one full
      // observation outside the overlap. Keep that source observation.
      if (word.startSample < start || word.endSample > end) continue;
      conflicts.add(word);
    }
  }
  const tokens = [...new Set(ordered.flatMap(chunk => chunk.words.filter(w => !dropped.has(w) && !conflicts.has(w))))]
    .sort((a, b) => a.startSample - b.startSample || a.endSample - b.endSample);
  return { tokens, unresolved: [...conflicts].map(w => w.original),
    gaps: [...conflicts].map(w => [w.startSample, w.endSample] as Window) };
}

/** Interpret only actual word records. The provider's segment text, summary,
 * and estimated segment confidence are not token timestamps. */
export function sourceWords(words: Word[], [a, b]: Window) {
  const tokens: TimedToken[] = [], unresolved: string[] = [], gaps: Window[] = [];
  let previous = a;
  for (const word of words) {
    const original = word.word.trim();
    if (!normalizeWord(original)) continue;
    const startSample = Math.max(a, a + Math.round(word.start * HZ));
    const endSample = Math.min(b, a + Math.round(word.end * HZ));
    if (endSample <= startSample || startSample < previous ||
        !Number.isSafeInteger(startSample) || !Number.isSafeInteger(endSample)) {
      unresolved.push(original);
      const lo = Math.max(a, Math.min(b - 1, startSample, endSample));
      const hi = Math.min(b, Math.max(lo + 1, startSample, endSample));
      gaps.push([lo, hi]);
      continue;
    }
    previous = startSample;
    tokens.push({ original, startSample, endSample });
  }
  return { tokens, unresolved, gaps };
}

export async function remoteSpeech(req: PrepareAudioRequest, copy: Copy) {
  const observations: Observation[] = [];
  const receipts = [], gaps: Window[] = [], unresolved: string[] = [];
  let language = req.language;
  for (const window of speechWindows(req.start, req.end)) {
    req.signal?.throwIfAborted();
    const receipt = await submit(req, copy, window);
    const response = receipt.response;
    language ??= response.language;
    if (response.duration != null && Math.abs(response.duration * HZ - (window.send[1] - window.send[0])) > HZ / 20) {
      throw new SoundError("receipt_invalid", "Groq duration disagrees with the authorized source interval.");
    }
    const parsed = sourceWords(response.words, window.send);
    if (!parsed.tokens.length && !parsed.unresolved.length) {
      throw new SoundError("speech_missing", "Groq reported no timed words in the requested interval.");
    }
    observations.push({ ...window, words: parsed.tokens });
    gaps.push(...parsed.gaps);
    unresolved.push(...parsed.unresolved);
    receipts.push({ ...window, key: receipt.key, digest: receipt.digest,
      language: response.language, duration: response.duration, segments: response.segments });
  }
  const joined = reconcileWindows(observations);
  unresolved.push(...joined.unresolved);
  gaps.push(...joined.gaps);
  if (!joined.tokens.length) {
    throw new SoundError("speech_ambiguous", "No word has unambiguous source support.");
  }
  return { tokens: joined.tokens, unresolved, gaps, metadata: {
    language: language?.toLowerCase() === "english" ? "en" : language, model: MODEL, receipts,
  } };
}
