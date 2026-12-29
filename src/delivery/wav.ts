import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { rat } from "../clock.js";
import { checkAbort, CueError, fail } from "../errors.js";
import { mediaCommand } from "./process.js";

const HZ = 48_000, FRAME_BYTES = 8, LARGE = 0xffffffff;

function invalid(message: string, observed?: unknown, required?: unknown): never {
  fail("delivery_invalid", message, {
    observed, required, repair: "Render the WAV again from the pinned mix before publication.",
  }, 4);
}

/** The demuxer accepts stale fact counts and can estimate a duration from
 * truncated payloads. Inspect chunk bounds independently, skipping PCM. */
async function container(file: string, samples: number, signal?: AbortSignal) {
  const fd = await open(file, "r");
  try {
    const { size } = await fd.stat();
    const read = async (at: number, n: number) => {
      const bytes = Buffer.alloc(n);
      if ((await fd.read(bytes, 0, n, at)).bytesRead !== n) invalid("Incomplete WAV header.", { at, n });
      return bytes;
    };
    const head = await read(0, 12);
    const name = head.toString("latin1", 0, 4), rf64 = name === "RF64";
    if ((!rf64 && name !== "RIFF") || head.toString("latin1", 8) !== "WAVE" ||
        head.readUInt32LE(4) !== (rf64 ? LARGE : size - 8)) invalid("Invalid WAV container or file length.");
    let fmt = false, fact = false, data = false, ds64 = false;
    for (let at = 12; at < size;) {
      checkAbort(signal);
      const chunk = await read(at, 8);
      const tag = chunk.toString("latin1", 0, 4);
      let n = chunk.readUInt32LE(4);
      at += 8;
      if (tag === "ds64") {
        if (!rf64 || ds64 || n < 28) invalid("Invalid RF64 size chunk.");
        const table = await read(at, 28);
        if (n !== 28 + 12 * table.readUInt32LE(24)) invalid("Incorrect RF64 size table length.");
        if (table.readBigUInt64LE(0) !== BigInt(size - 8) ||
            table.readBigUInt64LE(8) !== BigInt(samples * FRAME_BYTES) ||
            table.readBigUInt64LE(16) !== BigInt(samples)) invalid("Incorrect RF64 length or sample count.");
        ds64 = true;
      } else if (tag === "fmt ") {
        if (fmt || n < 16 || n === 17) invalid("Invalid WAV format chunk.");
        const header = await read(at, Math.min(n, 18));
        if (n >= 18 && n !== 18 + header.readUInt16LE(16)) invalid("Incorrect WAV format extension length.");
        if (header.readUInt32LE(8) !== HZ * FRAME_BYTES || header.readUInt16LE(12) !== FRAME_BYTES) {
          invalid("WAV byte rate or sample alignment differs from stereo float PCM.");
        }
        fmt = true;
      } else if (tag === "fact") {
        if (fact || n < 4) invalid("Invalid WAV fact chunk.");
        const frames = (await read(at, 4)).readUInt32LE();
        if (frames !== samples && !(rf64 && ds64 && frames === LARGE)) invalid("Stale WAV fact count.", frames, samples);
        fact = true;
      } else if (tag === "data") {
        if (!fmt || data || rf64 && (!ds64 || n !== LARGE)) invalid("Invalid WAV audio chunk.");
        if (rf64) n = samples * FRAME_BYTES;
        if (n !== samples * FRAME_BYTES) invalid("Incorrect WAV payload length.", n, samples * FRAME_BYTES);
        data = true;
      }
      at += n + n % 2;
      if (at > size) invalid("A WAV chunk extends beyond the file.");
    }
    if (!data) invalid("WAV has no audio payload.");
    return { container: name, bytes: size };
  } finally { await fd.close(); }
}

const fields = "format=format_name,size,duration:stream=codec_type,codec_name,sample_fmt,channels,sample_rate," +
  "bits_per_sample,time_base,start_pts,duration_ts,initial_padding";
const stats = "astats=measure_perchannel=none:measure_overall=Peak_level+RMS_level+Number_of_samples+" +
  "Number_of_NaNs+Number_of_Infs+Number_of_denormals+DC_offset";

/** Count individual channel excursions without clamping the float recording.
 * A block of 65536 samples keeps six decimal places of FFmpeg's mean exact
 * enough to recover the integer sum by rounding. */
async function excursions(file: string, samples: number, signal?: AbortSignal) {
  let frames = 0, clipped = 0, mean = NaN;
  const graph = "aeval='gt(abs(val(0)),1)+gt(abs(val(1)),1)',asetnsamples=n=65536:p=0," +
    "astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=DC_offset+Number_of_samples,ametadata=mode=print";
  await mediaCommand(["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-xerror", "-i", file,
    "-map", "0:a:0", "-af", graph, "-f", "null", "-"], { signal, line: line => {
    const m = /lavfi\.astats\.Overall\.(DC_offset|Number_of_samples)=(\S+)/.exec(line);
    if (!m) return;
    if (m[1] === "DC_offset") { mean = Number(m[2]); return; }
    const count = Number(m[2]);
    if (!(mean >= 0 && mean <= 2 && count > 0 && count <= 65536)) invalid("Incomplete WAV clipping measurement.");
    clipped += Math.round(mean * count);
    frames += count;
    mean = NaN;
  } });
  if (frames !== samples) invalid("Clipping analysis stopped early.", frames, samples);
  return clipped;
}

/** Verify the candidate itself, with its original timestamps, before rename.
 * PCM stays inside FFmpeg. Only timing and aggregate text metrics leave it. */
export async function verifyWav(file: string, samples: number, signal?: AbortSignal) {
  checkAbort(signal);
  if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(samples * FRAME_BYTES)) {
    fail("sample_range", "WAV delivery requires a positive exact sample count.", { observed: samples });
  }
  file = resolve(file);
  try {
    const header = await container(file, samples, signal);
    const probe = await mediaCommand(["ffprobe", "-v", "error", "-show_entries", fields, "-of", "json", file], { signal });
    const { format, streams } = JSON.parse(probe.text);
    const a = streams?.[0];
    if (probe.log.trim() || format?.format_name !== "wav" || Number(format.size) !== header.bytes ||
        !(Math.abs(Number(format.duration) - samples / HZ) <= 1e-6) || streams?.length !== 1 ||
        a?.codec_type !== "audio" || a.codec_name !== "pcm_f32le" || a.sample_fmt !== "flt" ||
        a.channels !== 2 || Number(a.sample_rate) !== HZ || a.bits_per_sample !== 32 ||
        a.time_base !== "1/48000" || (a.start_pts ?? 0) !== 0 || (a.initial_padding ?? 0) !== 0 ||
        a.duration_ts !== samples) invalid("Expected one zero-origin 48 kHz stereo float WAV stream.", a, { samples });

    let decoded = 0, blocks = 0, firstPTS = NaN;
    const { log } = await mediaCommand(["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-xerror",
      "-err_detect", "explode", "-copyts", "-i", file, "-map", "0:a:0", "-vn", "-af",
      "ashowinfo," + stats + ",ebur128=peak=true:framelog=verbose", "-f", "null", "-"], {
      signal, line: line => {
        if (!line.includes("Parsed_ashowinfo") || !line.includes("pts_time:")) return;
        const m = /\bn:\s*(\d+)\s+pts:\s*(-?\d+).*?\bfmt:flt\s+channels:2\s+chlayout:stereo\s+rate:48000\s+nb_samples:(\d+)/.exec(line);
        if (!m || Number(m[1]) !== blocks || Number(m[2]) !== decoded || Number(m[3]) < 1) {
          invalid("WAV has a sample gap, a nonzero origin or a changed format.", { blocks, decoded });
        }
        if (!blocks) firstPTS = Number(m[2]);
        decoded += Number(m[3]);
        blocks++;
      },
    });
    const metric = (pattern: RegExp, silent = false) => {
      const raw = pattern.exec(log)?.[1];
      if (silent && raw === "-inf") return null;
      if (!raw || !Number.isFinite(Number(raw))) invalid("WAV measurement missing or nonfinite.", pattern.source);
      return Number(raw);
    };
    if (decoded !== samples || metric(/Number of samples:\s*(\S+)/) !== samples) {
      invalid("WAV did not decode to the requested sample count.", decoded, samples);
    }
    const nan = metric(/Number of NaNs:\s*(\S+)/)! * 2, infinite = metric(/Number of Infs:\s*(\S+)/)! * 2;
    if (nan || infinite) invalid("WAV contains nonfinite PCM.", { nan, infinite });
    const denormals = metric(/Number of denormals:\s*(\S+)/)! * 2;
    const peakDbfs = metric(/Peak level dB:\s*(\S+)/, true);
    const rmsDbfs = metric(/RMS level dB:\s*(\S+)/, true);
    const truePeakDbfs = metric(/\bPeak:\s*(\S+)\s+dBFS/, true);
    const loudness = metric(/\bI:\s*(\S+)\s+LUFS/, true);
    const silent = peakDbfs === null;
    if (silent !== (rmsDbfs === null)) invalid("WAV peak and RMS disagree about silence.");
    const clipped = peakDbfs != null && peakDbfs > 0 ? await excursions(file, samples, signal) : 0;
    checkAbort(signal);
    return {
      ...header, format: "wav", codec: "pcm_f32le", channels: 2, sampleRate: HZ, timeBase: [1, HZ],
      firstPTS, decoded, endSample: firstPTS + decoded, blocks, duration: rat(decoded, HZ),
      peakDbfs, rmsDbfs, truePeakDbfs, silent, dcOffset: metric(/DC offset:\s*(\S+)/),
      integratedLufs: silent || decoded < HZ * .4 ? null : loudness, clipped,
      anomalies: { nan, infinite, denormals, overFullScale: clipped > 0 },
    };
  } catch (e) {
    checkAbort(signal);
    if (e instanceof CueError) throw e;
    invalid("Cannot inspect the candidate WAV.", { error: (e as NodeJS.ErrnoException).code });
  }
}
