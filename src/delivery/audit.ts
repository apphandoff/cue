import { closeSync, openSync } from "node:fs";
import { fail } from "../errors.js";
import { tick } from "../clock.js";
import { bitstreamSps, type ColorTag } from "../media/integrity.js";
import { movieEdits, packetFields, visualEntry, type Packet, type PacketReport } from "../media/iso.js";
import { deliveryClock, type DeliveryClock, type MovieSpec } from "./clock.js";
import { mediaCommand } from "./process.js";

const PROBE = "index,codec_name,codec_type,time_base,start_pts,duration_ts,width,height,has_b_frames," +
  "pix_fmt,color_range,color_transfer,color_space,color_primaries,channels,sample_rate";

function invalid(message: string, observed?: unknown, required?: unknown): never {
  fail("delivery_invalid", message, {
    observed, required, repair: "Re-render the affected range from verified sources before publishing.",
  }, 4);
}
async function inspect(path: string, signal?: AbortSignal, packets = true) {
  const fields = (packets ? packetFields + ":packet_side_data=skip_samples,discard_padding:" : "") + "stream=" + PROBE;
  const result = await mediaCommand([
    "ffprobe", "-v", "error", "-show_entries", fields, "-of", "json", path,
  ], { signal });
  if (result.log.trim()) invalid("Invalid media packet structure.", result.log.slice(-400));
  return JSON.parse(result.text) as PacketReport;
}

export async function checkAudioInput(path: string, samples: number, signal?: AbortSignal) {
  const { streams } = await inspect(path, signal, false);
  const a = streams[0];
  if (streams.length !== 1 || a?.codec_type !== "audio" || !a.codec_name.startsWith("pcm_") ||
      a.channels !== 2 || Number(a.sample_rate) !== 48_000 || a.time_base !== "1/48000" ||
      (a.start_pts ?? 0) !== 0 || a.duration_ts !== samples) {
    fail("soundtrack_mismatch", "Expected one zero-origin stereo 48 kHz PCM soundtrack.", {
      observed: streams, required: { samples },
      repair: "Render the WAV over exactly the movie range without resampling.",
    });
  }
}

function color(path: string, video: Packet[]) {
  const fd = openSync(path, "r");
  try {
    const { description, colr } = visualEntry(fd);
    if (!colr || colr.length < 11 || colr.toString("ascii", 0, 4) !== "nclx") {
      invalid("Video sample entry needs an explicit nclx color description.");
    }
    const tag: ColorTag = {
      primaries: colr.readUInt16BE(4), transfer: colr.readUInt16BE(6),
      matrix: colr.readUInt16BE(8), full_range: !!(colr[10] & 128),
    };
    const sps = bitstreamSps(fd, description, video);
    const bad = [tag, ...sps].find(c => c.primaries !== 1 || c.transfer !== 1 || c.matrix !== 1 || c.full_range);
    if (bad) invalid("Container or H.264 SPS differs from limited BT.709.", bad);
    return { container: tag, vui: sps[0], spsCount: sps.length };
  } finally {
    closeSync(fd);
  }
}

type AudioPacket = Packet & { side_data_list?: { skip_samples?: number; discard_padding?: number }[] };
function checkAudioPackets(packets: AudioPacket[], samples: number) {
  const initial = packets[0];
  const skip = initial?.side_data_list?.find(s => s.skip_samples)?.skip_samples ?? 0;
  const padding = packets.at(-1)?.side_data_list?.find(s => s.discard_padding)?.discard_padding ?? 0;
  let next = -skip;
  for (const [i, p] of packets.entries()) {
    if (p.pts !== next || p.dts !== next || !p.duration || p.duration <= 0 || !(Number(p.size) > 0) ||
        (next >= 0 && p.flags.includes("D"))) {
      invalid("AAC packets must form one continuous zero-based presentation.", { packet: i, data: p }, { pts: next });
    }
    next += p.duration;
  }
  if (next !== samples) invalid("AAC packet durations do not match the PCM range.", next, samples);
  return { packets: packets.length, skip, padding, firstPTS: initial.pts, endSample: next };
}

/** Inspect native MP4 edits and the actual SPS in each independent key packet.
 * The exact rational clock owns final exposure length, not a derived average FPS. */
export async function auditPackets(path: string, spec: MovieSpec, clock = deliveryClock(spec)) {
  const report = await inspect(path, spec.signal);
  const v = report.streams.find(s => s.codec_type === "video");
  const a = report.streams.find(s => s.codec_type === "audio");
  if (report.streams.length !== (spec.audio ? 2 : 1) || !!a !== !!spec.audio || !v) {
    invalid("Unexpected streams in movie.", report.streams.map(s => s.codec_type));
  }
  if (v.codec_name !== "h264" || v.pix_fmt !== "yuv420p" || v.has_b_frames !== 0 ||
      v.width !== clock.width || v.height !== clock.height || v.time_base !== "1/" + clock.videoScale ||
      v.start_pts !== 0 || v.duration_ts !== clock.end) invalid("Unexpected picture profile or duration.", v, clock);
  if (v.color_range !== "tv" || v.color_primaries !== "bt709" || v.color_transfer !== "bt709" || v.color_space !== "bt709") {
    invalid("Demuxer does not report limited BT.709.", v);
  }
  const video = report.packets.filter(p => p.stream_index === v.index);
  if (video.length !== spec.frames || !video[0]?.flags.includes("K")) {
    invalid("Expected an independent keyframe and a complete video packet list.", video.length, spec.frames);
  }
  let maxDriftTicks = 0;
  for (const [i, packet] of video.entries()) {
    const pts = i * clock.stride;
    const duration = i === spec.frames - 1 ? clock.final : clock.stride;
    maxDriftTicks = Math.max(maxDriftTicks, Math.abs(packet.pts - pts), Math.abs(packet.dts - pts));
    if (packet.pts !== pts || packet.dts !== pts || packet.duration !== duration ||
        packet.flags.includes("D") || !(Number(packet.size) > 0)) {
      invalid("Incorrect presented video packet.", { index: i, packet }, { pts, dts: pts, duration });
    }
  }
  const tags = color(path, video);
  if (a && (a.codec_name !== "aac" || a.channels !== 2 || Number(a.sample_rate) !== 48_000 ||
            a.time_base !== "1/48000" || a.start_pts !== 0 || a.duration_ts !== spec.samples)) {
    invalid("AAC stream is misaligned or incomplete.", a, { samples: spec.samples });
  }
  const audio = a && checkAudioPackets(report.packets.filter(p => p.stream_index === a.index), spec.samples);
  const edits = movieEdits(path);
  const expected = [tick(clock.duration, [clock.movieScale, 1])];
  if (audio) expected.push(tick([spec.samples, 48_000], [clock.movieScale, 1]));
  if (edits.length !== expected.length) invalid("Every track needs an explicit presentation edit.", edits);
  for (const [index, target] of expected.entries()) {
    const edit = edits[index], row = edit.entries[0];
    const lead = index === 0 ? 0 : audio?.skip;
    if (edit.movieScale !== clock.movieScale || edit.mediaScale !== (index === 0 ? clock.videoScale : 48_000) ||
        edit.entries.length !== 1 || Number(row.mediaTime) !== lead || Number(row.duration) !== target || row.rate !== 1) {
      invalid("Track edit list disagrees with the requested half-open interval.", edit, { mediaTime: lead, duration: target });
    }
  }
  const keyframes = video.reduce((n, p) => n + Number(p.flags.includes("K")), 0);
  return {
    video: {
      codec: v.codec_name, pixelFormat: v.pix_fmt, size: spec.size, fps: clock.rate,
      frames: video.length, keyframes, timeBase: [1, clock.videoScale], endPTS: clock.end,
      stride: clock.stride, lastDuration: clock.final, maxDriftTicks,
      color: { ...tags, primaries: "bt709", matrix: "bt709", transfer: "bt709", range: "tv" },
    },
    audio, edits,
  };
}

async function decodePicture(path: string, spec: MovieSpec, clock: DeliveryClock) {
  let decoded = 0, minLuma = Infinity, maxLuma = -Infinity;
  let firstChecksum = "", lastChecksum = "", changedFrames = 0;
  const result = await mediaCommand([
    "ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-xerror", "-err_detect", "explode", "-i", path,
    "-map", "0:v:0", "-an", "-vf", "showinfo=checksum=1", "-fps_mode", "passthrough", "-f", "null", "-",
  ], {
    signal: spec.signal,
    line: line => {
      if (!line.includes("Parsed_showinfo") || !line.includes("pts_time:")) return;
      const m = /\bn:\s*(\d+)\s+pts:\s*(-?\d+).*?\bfmt:(\S+).*?\bs:(\d+)x(\d+).*?\bchecksum:([0-9a-f]+).*?\bmean:\[\s*(\d+)/i.exec(line);
      if (!m || Number(m[1]) !== decoded || Number(m[2]) !== decoded * clock.stride ||
          m[3] !== "yuv420p" || Number(m[4]) !== clock.width || Number(m[5]) !== clock.height) {
        invalid("Decoded frame has the wrong timestamp, dimensions or format.", line.slice(0, 256), { index: decoded });
      }
      if (decoded === 0) firstChecksum = m[6];
      else if (lastChecksum !== m[6]) changedFrames++;
      lastChecksum = m[6];
      const average = Number(m[7]);
      minLuma = Math.min(minLuma, average);
      maxLuma = Math.max(maxLuma, average);
      decoded++;
    },
  });
  if (decoded !== spec.frames) {
    invalid("Movie did not decode every presented frame.", { decoded, tail: result.log.slice(-256) }, spec.frames);
  }
  return { decoded, firstChecksum, lastChecksum, changedFrames, lumaAverageRange: [minLuma, maxLuma] };
}

function metric(raw: string | undefined) {
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

/** All decoded audio stays inside FFmpeg. Report aggregate text measurements,
 * including the zero-lag correlation averaged over sliding 20 ms windows. */
async function decodeAudio(path: string, spec: MovieSpec) {
  const filters = [
    "[0:a:0]asplit=3[check][sig][compare]",
    "[check]astats=measure_perchannel=none:measure_overall=Peak_level+RMS_level+Number_of_samples," +
      "ebur128=peak=true:framelog=verbose[stats]",
    "[1:a:0]asplit=2[ref][base]",
    "[ref][sig]asdr[sdr]",
    // Supply the sliding window its tail context on both inputs. With different
    // source packet lengths, an early EOF otherwise truncates framesync. Keep
    // the separate, unpadded decoded count above and assert both exact counts.
    "[base]apad,asetnsamples=n=960:p=1[left]",
    "[compare]apad,asetnsamples=n=960:p=1[right]",
    "[left][right]axcorrelate=size=960:algo=best,atrim=end_sample=" + spec.samples + "," +
      "astats=measure_perchannel=DC_offset:measure_overall=Number_of_samples[corr]",
  ].join(";");
  const { log } = await mediaCommand([
    "ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-xerror", "-err_detect", "explode",
    "-i", path, "-i", spec.audio!, "-filter_complex", filters,
    "-map", "[stats]", "-map", "[sdr]", "-map", "[corr]", "-vn", "-f", "null", "-",
  ], { signal: spec.signal });
  const counts = [...log.matchAll(/Number of samples:\s*(\d+)/g)].map(m => Number(m[1]));
  if (counts.length !== 2 || counts.some(n => n !== spec.samples)) {
    invalid("Decoded AAC or correlation duration differs from reference PCM.", counts, spec.samples);
  }
  const decoded = counts[0];
  const peak = /Peak level dB:\s*(\S+)/.exec(log)?.[1];
  const rms = /RMS level dB:\s*(\S+)/.exec(log)?.[1];
  const correlation = [...log.matchAll(/DC offset:\s*(\S+)/g)].map(m => metric(m[1]));
  const sdr = [...log.matchAll(/SDR ch\d+:\s*(\S+)/g)].map(m => metric(m[1]));
  if (!peak || !rms || correlation.length !== 2 || sdr.length !== 2) invalid("Audio verification metrics are incomplete.");
  return {
    codec: "aac", channels: 2, sampleRate: 48_000, decoded, peakDbfs: metric(peak), rmsDbfs: metric(rms),
    silent: peak === "-inf", integratedLufs: metric(/\bI:\s*(\S+)\s*LUFS/.exec(log)?.[1]),
    truePeakDbfs: metric(/Peak:\s*(\S+)\s*dBFS/.exec(log)?.[1]), sdrDb: sdr, correlation20ms: correlation,
  };
}

export async function auditMovie(path: string, spec: MovieSpec) {
  const clock = deliveryClock(spec);
  const packets = await auditPackets(path, spec, clock);
  // Wait for both decoders to release the temporary file, including on failure.
  const [picture,sound]=await Promise.allSettled([decodePicture(path,spec,clock),
    spec.audio && packets.audio ? decodeAudio(path,spec) : undefined]);
  if(picture.status==="rejected")throw picture.reason;
  if(sound.status==="rejected")throw sound.reason;
  const audio=sound.value&&packets.audio?{...packets.audio,...sound.value}:undefined;
  return { ...packets, video: { ...packets.video, ...picture.value }, audio };
}
