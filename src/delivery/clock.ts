import { rat, tick, type Rat } from "../clock.js";
import { fail } from "../errors.js";

export interface VideoSpec {
  size: readonly [number, number];
  fps: readonly [number, number];
  frames: number;
  signal?: AbortSignal;
}

export interface ChunkRequest extends VideoSpec {
  /** One raw RGBA8 picture per presentation, already mapped to BT.709. */
  pictures: AsyncIterable<Buffer>;
  out: string;
}

export interface MovieSpec extends VideoSpec {
  /** Exact visible duration, including a possible partial last frame. */
  duration: Rat;
  /** Difference of *absolute* sample ceilings. May differ from ceil(duration × Hz). */
  samples: number;
  /** Omit for a genuinely silent job. Otherwise this is the reference PCM WAV. */
  audio?: string;
}

export interface MuxRequest extends MovieSpec {
  lossless?:boolean;
  verify?:boolean;
  /** One independent, limited-range BT.709 YUV420p frame per presentation. */
  chunks: readonly {path:string;digest?:string;produce?:()=>Promise<Buffer>}[];
  out: string;
}

const MAX_CLOCK = 0x7fffffff;

export function dimensions(spec: VideoSpec) {
  const [w, h] = spec.size;
  if (![w, h].every(n => Number.isSafeInteger(n) && n > 0 && n % 2 === 0)) {
    fail("output_size", "4:2:0 delivery requires even positive width and height.", {
      observed: spec.size, repair: "Choose even output dimensions.",
    });
  }
  if (spec.fps.some(n => !Number.isSafeInteger(n) || n <= 0 || n > MAX_CLOCK)) {
    fail("frame_rate", "Use a positive frame rate with 32-bit numerator and denominator.");
  }
  if (!Number.isSafeInteger(spec.frames) || spec.frames < 1 || !Number.isSafeInteger(spec.frames * w * h * 4)) {
    fail("frame_range", "Choose a nonempty finite output frame interval.");
  }
  return { width: w, height: h, rate: rat(...spec.fps) as [number, number] };
}

function common(a: number, b: number) {
  let x = a, y = b;
  while (y) [x, y] = [y, x % y];
  return a / x * b;
}

export function deliveryClock(spec: MovieSpec) {
  const { width, height, rate } = dimensions(spec);
  const duration = rat(...spec.duration);
  if (tick(duration, rate) !== spec.frames) {
    fail("frame_range", "Frame count does not cover this exact movie duration.", {
      observed: { duration, frames: spec.frames }, required: tick(duration, rate),
    });
  }
  if (spec.audio && (!Number.isSafeInteger(spec.samples) || spec.samples < 1 ||
      !(spec.samples === tick(duration) || spec.samples === -tick(rat(-BigInt(duration[0]), duration[1]))))) {
    fail("sample_range", "PCM duration must cover the same half-open interval as picture.",
      { observed: spec.samples, required: duration });
  }
  // Match the track time base to every presentation tick, and the movie time
  // base to both final edit-list boundaries. No accumulated microsecond rounding.
  const d = Number(duration[1]);
  const videoScale = common(rate[0], d);
  let movieScale = spec.audio ? common(videoScale, 48_000) : videoScale;
  if (movieScale > MAX_CLOCK && spec.audio) movieScale = common(d, Number(rat(spec.samples, 48000)[1]));
  if (videoScale > MAX_CLOCK || movieScale > MAX_CLOCK) {
    fail("clock_unsupported", "These edit endpoints cannot be represented exactly on MP4 time bases.",
      { observed: duration, repair: "Choose a source sample or output frame boundary." }, 3);
  }
  const stride = videoScale / rate[0] * rate[1];
  const end = tick(duration, [videoScale, 1]);
  const final = end - stride * (spec.frames - 1);
  if (stride > MAX_CLOCK || final < 1 || final > stride) {
    fail("clock_unsupported", "Frame durations exceed the MP4 sample table precision.", {}, 3);
  }
  return { width, height, rate, duration, videoScale, movieScale, stride, final, end };
}
export type DeliveryClock = ReturnType<typeof deliveryClock>;
