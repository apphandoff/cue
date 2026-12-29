import { checkRange, fingerprint } from "./io.js";
import { reconcileWindows } from "./remote.js";
import { HZ, SoundError, type AudioEvidence, type AudioToken, type Window } from "./types.js";

/** Union of half-open observed spans. A cut gap remains a gap. */
function union(windows: Window[]) {
  const intervals: Window[] = [];
  for (const [a,b] of windows.sort((a,b) => a[0] - b[0] || a[1] - b[1])) {
    checkRange(a, b);
    const i = intervals.length - 1;
    if (i < 0 || intervals[i][1] < a) intervals.push([a,b]);
    else intervals[i] = [intervals[i][0], Math.max(b, intervals[i][1])];
  }
  return intervals;
}

function consolidate(events: AudioEvidence["transients"]) {
  const accepted = new Map<number, number>();
  const selected = events.sort((a,b) => b.strength - a.strength || a.sample - b.sample || a.channel - b.channel)
    .filter(event => {
      const grid = Math.floor(event.sample / 2400);
      for (let i = grid - 1; i <= grid + 1; i++) {
        const at = accepted.get(i);
        if (at != null && Math.abs(event.sample - at) < 2400) return false;
      }
      accepted.set(grid, event.sample);
      return true;
    });
  return selected.sort((a,b) => a.sample - b.sample);
}

/** Reopen compatible artifacts without new inference. Pass the previous
 * artifact as prepareAudio.prior to preserve existing token identities on
 * an extension. Only independently observed pauses survive the merge. */
export function mergeAudioEvidence(windows: readonly AudioEvidence[]): AudioEvidence {
  const unique = new Map(windows.map(input => [input.digest, input]));
  // A reopened project may supply its last aggregate together with the same
  // child observations. Never count a child a second time or duplicate a gap.
  const included = new Set<string>();
  for (const data of unique.values()) {
    for (const child of (data.metadata.artifacts ?? []) as string[]) included.add(child);
  }
  const inputs = [...unique.values()].filter(input => !included.has(input.digest)).sort((a,b) =>
    a.start - b.start || b.end - a.end || a.digest.localeCompare(b.digest));
  if (!inputs.length) throw new SoundError("audio_empty", "No prepared sound intervals to merge.");
  const original = inputs[0].metadata;
  const { kind, source, stream, origin, channels } = original;
  const receipts = new Map<string, { key: string; digest: string }>();
  const gaps: Window[] = [];
  const unresolved: string[] = [];
  const chunks = [];
  for (const input of inputs) {
    const m = input.metadata;
    if (m.kind !== kind || m.source !== source || m.stream !== stream || m.origin !== origin ||
        m.channels !== channels || input.sampleRate !== HZ) {
      throw new SoundError("evidence_incompatible", "Audio observations require the same recording, stream, clock and kind.");
    }
    for (const receipt of (m.receipts ?? []) as { key: string; digest: string }[]) {
      const prior = receipts.get(receipt.key);
      if (prior && prior.digest !== receipt.digest) {
        throw new SoundError("receipt_invalid", "Two observations disagree about the same Groq response.");
      }
      receipts.set(receipt.key, receipt);
    }
    gaps.push(...(m.gaps ?? []) as Window[]);
    unresolved.push(...input.unresolved);
    for (const span of input.validIntervals) {
      const words = input.tokens.filter(w => w.startSample >= span[0] && w.endSample <= span[1]);
      if (words.length) chunks.push({ send: span, own: span, words });
    }
  }
  if (inputs.length === 1) return inputs[0];
  const validIntervals = union(inputs.flatMap(input => input.validIntervals));
  const merged = reconcileWindows(chunks);
  unresolved.push(...merged.unresolved);
  gaps.push(...merged.gaps);
  const uncertain = union(gaps);
  const words = merged.tokens as AudioToken[];
  if (new Set(words.map(w => w.id)).size !== words.length) {
    throw new SoundError("speech_ambiguous", "One token ID is attached to multiple source observations.");
  }
  const voice = union(words.map(w => [w.startSample, w.endSample]));
  const excluded = [...uncertain, ...voice];
  const pauses = union(inputs.flatMap(input => input.pauses))
    .filter(([a,b]) => !excluded.some(([x,y]) => a < y && b > x));
  const transients = consolidate(inputs.flatMap(input => input.transients));
  const provider = receipts.size ? "groq" : "pcm";
  const silent = inputs.every(input => input.state === "silent");
  const partial = unresolved.length || inputs.some(input => input.state === "partial");
  const metadata = {
    kind, source, stream, origin, channels, timeBase: [1, HZ], support: validIntervals,
    peak: Math.max(...inputs.map(input => Number(input.metadata.peak))),
    artifacts: [...new Set([...included, ...inputs.map(input => input.digest)])].sort(),
    gaps: uncertain, receipts: [...receipts.values()],
    ...(receipts.size && { model: "whisper-large-v3", voiceBasis: "timed_words", pauseMaxDb: -36 }),
  };
  const digest = fingerprint([metadata, words, pauses, transients, unresolved]);
  const tokens = words.map(word => ({ ...word, evidenceDigest: digest }));
  return { provider, digest, metadata, sampleRate: HZ, validIntervals,
    start: validIntervals[0][0], end: validIntervals.at(-1)![1],
    state: silent ? "silent" : partial ? "partial" : "ready", tokens, voice, pauses, transients, unresolved };
}
