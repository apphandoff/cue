import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AudioSession, asBytes, checkRange, child, fileHash, fingerprint, validateSource } from "./io.js";
import { HZ, SoundError, type AudioEvidence, type AudioToken, type PrepareAudioRequest, type TimedToken, type Window } from "./types.js";

import { remoteSpeech } from "./remote.js";
import { normalizeWord, survivingTokenIds } from "./words.js";

const worker = fileURLToPath(new URL("./evidence.py", import.meta.url));

/** A timed correction is never spread, reordered or moved to fit the speaker. */
function checkTokens(tokens: readonly TimedToken[]) {
  const ids = new Set<string>();
  for (const token of tokens) {
    checkRange(token.startSample, token.endSample, token.id);
    if (typeof token.original !== "string" || !normalizeWord(token.original)) {
      throw new SoundError("token_text", "A timed token must contain visible word text.", token.id);
    }
    if (token.id != null && (!token.id || ids.has(token.id))) {
      throw new SoundError("token_identity", "Timed tokens require unique nonempty IDs.", token.id);
    }
    if (token.id) ids.add(token.id);
    if (token.score != null && (!(token.score >= 0 && token.score <= 1))) {
      throw new SoundError("token_score", "Expected a token probability between 0 and 1.", token.id);
    }
  }
}

/** Gaps must have real, observed support on both sides. No leading or trailing
 * trim, missing audio, or silent stream can manufacture a pause. */
function observedGaps(voice: Window[], tokens: TimedToken[]) {
  const occupied: Window[] = [...voice, ...tokens.map(t => [t.startSample, t.endSample] as Window)];
  occupied.sort((a, b) => a[0] - b[0]);
  const gaps: Window[] = [];
  let last: number | undefined;
  for (const [a, b] of occupied) {
    if (last != null && a > last) gaps.push([last, a]);
    last = Math.max(last ?? b, b);
  }
  return gaps;
}

interface Analysis {
  state: AudioEvidence["state"];
  provider: string;
  tokens: (TimedToken & { peakSample?: number; provider?: string })[];
  transients: AudioEvidence["transients"];
  voice: Window[];
  unresolved: string[];
  metadata: Record<string, unknown>;
  error?: { code: string; message: string; repair: string };
}

function bindEvidence(data: Analysis, req: PrepareAudioRequest, key: string): AudioEvidence {
  const metadata = {
    ...data.metadata, request: key, source: req.digest, stream: req.stream ?? "a:0",
    origin: req.origin ?? 0, timeBase: [1, HZ],
  };
  checkTokens(data.tokens);
  // Reconciliation changes identity, never acoustic measurements or cache keys.
  const prior = req.prior;
  const old = prior && prior.metadata.source === req.digest && prior.metadata.stream === metadata.stream ? prior.tokens : [];
  const ids = survivingTokenIds(old, data.tokens);
  const defaults = data.tokens.map(t => t.id || "w" + fingerprint([
    req.digest, req.stream, t.speaker, normalizeWord(t.original), t.startSample, t.endSample,
  ]).slice(0, 24));
  const corrected = ids.some((id, i) => id != null && id !== defaults[i]);
  const digest = corrected ? fingerprint([key, data, ids]) : fingerprint([key, data]);
  const tokens: AudioToken[] = data.tokens.map((t, index) => {
    const normalized = normalizeWord(t.original);
    return {
      ...t, id: ids[index] || defaults[index], normalized,
      sampleRate: HZ, sourcePTS: t.startSample, provider: t.provider ?? data.provider, evidenceDigest: digest,
    };
  });
  checkTokens(tokens);
  const { state, provider, voice, transients, unresolved } = data;
  return {
    state, provider, digest, metadata, sampleRate: HZ,
    start: req.start, end: req.end, tokens, transients, voice,
    pauses: observedGaps(voice, tokens), unresolved,
  };
}

async function cached(path: string, key: string) {
  try {
    const { data, digest } = JSON.parse(await readFile(path, "utf8"));
    if (fingerprint([key, data]) === digest) return data as Analysis;
  } catch (e) {
    if (!(e instanceof SyntaxError) && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/** Runs only during explicit preparation. Decoding is common with the production
 * mixer. Recognition takes place on a local 16 kHz copy and never during rendering. */
export async function prepareAudio(req: PrepareAudioRequest): Promise<AudioEvidence> {
  req.signal?.throwIfAborted();
  validateSource(req);
  checkRange(req.start, req.end);
  if (req.timed) checkTokens(req.timed);
  if (req.transcript != null && !req.transcript.trim()) {
    throw new SoundError("token_text", "The supplied transcript is empty.");
  }
  const asset = req.digest || await fileHash(req.path, req.signal);
  req = { ...req, digest: asset };
  const key = fingerprint([
    "audio-analysis-v1", await fileHash(worker, req.signal), asset, req.stream, req.channels, req.origin ?? 0,
    req.kind, req.start, req.end, req.language, req.transcript, req.timed, req.provider ?? "local",
  ]);
  const path = req.cacheDir && join(req.cacheDir, "events", key + ".json");
  if (path) {
    const hit = await cached(path, key);
    if (hit) {
      req.onProgress?.(3, 3);
      return bindEvidence(hit, req, key);
    }
    await mkdir(join(req.cacheDir!, "events"), { recursive: true });
  }
  const session = await AudioSession.open(req.cacheDir, req.signal);
  try {
    const source = await session.decode(req);
    const guard = req.kind === "transient" ? 12_000 : 24_000;
    // Anchor to global source time so analysis windows retain phase for subranges.
    const first = Math.max(source.origin, Math.floor((req.start - guard) / 240) * 240);
    const last = Math.min(source.origin + source.samples, req.end + guard);
    if (first >= last) throw new SoundError("audio_empty", "No audio in this source interval.");
    const pcm = join(session.dir, "copy.f32");
    const spec = join(session.dir, "job.json"), out = join(session.dir, "result.json");
    for (let at = first; at < last; at += HZ * 10) {
      req.signal?.throwIfAborted();
      const block = source.read(at, Math.min(HZ * 10, last - at));
      await writeFile(pcm, asBytes(block), { flag: at === first ? "wx" : "a" });
    }
    req.onProgress?.(1, 3);
    const python = process.env.CUE_PYTHON || (process.platform === "win32" ? "py" : "python3");
    const args = python === "py" ? ["-3.11", "-B"] : ["-B"];
    const env = {
      ...process.env, HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1",
      OPENBLAS_NUM_THREADS: "1", GROQ_API_KEY: undefined,
    };
    const analyze = async (kind: string, remote?: Awaited<ReturnType<typeof remoteSpeech>>) => {
      req.signal?.throwIfAborted();
      await writeFile(spec, JSON.stringify({
        pcm, out, base: first, channels: req.channels, start: req.start, end: req.end,
        kind, language: req.language, timed: req.timed, transcript: req.transcript, remote,
      }));
      await child(python, [...args, worker, spec], req.signal, env);
      const data = JSON.parse(await readFile(out, "utf8")) as Analysis;
      if (data.error) throw new SoundError(data.error.code, data.error.message, undefined, data.error.repair);
      return data;
    };
    const upload = req.provider === "groq" && req.kind === "speech" && !req.timed && !req.transcript;
    let result = await analyze(upload ? "activity" : req.kind);
    if (upload && result.voice.length) {
      const remote = await remoteSpeech(req, { pcm, base: first, voice: result.voice, dir: session.dir });
      result = await analyze("speech", remote);
    }
    req.onProgress?.(2, 3);
    const evidence = bindEvidence(result, req, key);
    if (path) {
      const work = join(session.dir, randomUUID() + ".json");
      await writeFile(work, JSON.stringify({ data: result, digest: fingerprint([key, result]) }));
      req.signal?.throwIfAborted();
      await rename(work, path);
    }
    req.onProgress?.(3, 3);
    return evidence;
  } finally { await session.close(); }
}
