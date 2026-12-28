/** All source and project boundaries are absolute, half-open, on the 48 kHz grid.
 * The evaluator rounds each boundary once. Intervals never accumulate rounded deltas. */
export const HZ = 48_000;
export type Window = readonly [start: number, end: number];
export type Control = number | ((absoluteSample: number) => number);

export interface AudioSource {
  path: string;
  /** Global input stream index. Omit for the first audio stream. */
  stream?: number;
  channels: number;
  /** First presentable sample on the common source clock, after skip metadata. */
  origin?: number;
  /** Immutable asset digest. If omitted, the decoder hashes the bytes. */
  digest?: string;
}

export interface AudioSpan extends AudioSource {
  id: string;
  outStart: number;
  outEnd: number;
  sourceStart: number;
  sourceEnd: number;
  /** Exact source/project slope before each boundary is rounded to samples. */
  rate?: readonly [numerator: number | string, denominator: number | string];
  /** A source discontinuity before this knot can be smaller than one sample. */
  sourceJump?: boolean;
  gain?: Control;
  pan?: Control;
  /** Occurrence id of the mapped, pre-fader sidechain. */
  duck?: string;
  reduction?: Control;
  /** In/out in samples, applied over the entire occurrence, not each knot. */
  fade?: readonly [number, number];
}

export interface MixRequest {
  start: number;
  end: number;
  out: string;
  cacheDir?: string;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}
export interface MixResult {
  path: string;
  digest: string;
  samples: number;
  /** Linear peak and count of channel samples exceeding full scale. No limiter. */
  peak: number;
  clipped: number;
}

export interface TimedToken {
  original: string;
  startSample: number;
  endSample: number;
  id?: string;
  speaker?: string;
  score?: number;
}

export interface AudioToken extends TimedToken {
  id: string;
  normalized: string;
  sampleRate: typeof HZ;
  peakSample?: number;
  /** PTS in the canonical audio time base [1,48000], including stream origin. */
  sourcePTS: number;
  provider: string;
  evidenceDigest: string;
}

export interface PrepareAudioRequest extends AudioSource {
  digest: string;
  start: number;
  end: number;
  kind: "speech" | "transient" | "activity";
  language?: string;
  transcript?: string;
  /** Local inference by default. Only set groq after explicit upstream authorization. */
  provider?: "local" | "groq";
  /** Per-request permission to submit previously unobserved speech windows. */
  allowRemote?: boolean;
  timed?: TimedToken[];
  /** Optional source evidence for preserving uniquely matched correction IDs. */
  prior?: AudioEvidence;
  cacheDir?: string;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export interface AudioEvidence {
  digest: string;
  provider: string;
  sampleRate: typeof HZ;
  start: number;
  end: number;
  state: "ready" | "silent" | "unvoiced" | "partial";
  tokens: AudioToken[];
  voice: Window[];
  pauses: Window[];
  transients: { sample: number; strength: number; channel: number }[];
  unresolved: string[];
  /** Provider spans and model provenance, kept in project evidence, never logged. */
  metadata: Record<string, unknown>;
}

export class SoundError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly node?: string,
    readonly repair?: string,
  ) {
    super(message);
    this.name = "SoundError";
  }
}
