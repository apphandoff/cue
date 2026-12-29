/** Independent soundtrack check. Only text ever crosses the decoder boundary. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

function run(tool: "ffmpeg" | "ffprobe", args: string[]) {
  const result = spawnSync(tool, args, { encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function probe(file: string, stream: string, entries: string) {
  const { stdout, stderr } = run("ffprobe", ["-v", "error", "-select_streams", stream,
    "-show_entries", entries, "-of", "json", file]);
  assert.equal(stderr.trim(), "", file);
  const report = JSON.parse(stdout);
  assert.equal(report.streams.length, 1, file);
  return report;
}

const decode = (...args: string[]) => run("ffmpeg",
  ["-hide_banner", "-nostdin", "-nostats", "-xerror", "-err_detect", "explode", ...args]);

function inspect(file: string, samples: number) {
  const movie = file.endsWith(".mp4");
  if (movie) {
    const [video] = probe(file, "v", "stream=start_pts,time_base,duration_ts,avg_frame_rate,nb_frames").streams;
    const [num, den] = video.time_base.split("/").map(Number);
    assert.equal(video.start_pts, 0, file);
    const [count, seconds] = video.avg_frame_rate.split("/").map(Number);
    assert.equal(count * samples, Number(video.nb_frames) * 48000 * seconds, file);
    assert.equal(video.duration_ts * num * 48000, samples * den, file);
  }
  const { frames, streams: [audio] } = probe(file, "a",
    "stream=codec_name,sample_rate,channels,time_base,start_pts,duration_ts:frame=pts,duration,nb_samples");
  assert.equal(audio.codec_name, movie ? "aac" : "pcm_f32le", file);
  assert.equal(audio.channels, 2, file);
  assert.equal(audio.sample_rate, "48000", file);
  assert.equal(audio.time_base, "1/48000", file);
  if (movie) assert.equal(audio.start_pts, 0, file);
  assert.equal(audio.duration_ts, samples, file);
  let endPTS = 0;
  for (const frame of frames) {
    assert.equal(frame.pts, endPTS, file);
    assert.ok(frame.nb_samples > 0, file);
    assert.equal(frame.duration, frame.nb_samples, file);
    endPTS += frame.nb_samples;
  }
  assert.equal(endPTS, samples, file);

  // Branch before loudness analysis so the hash includes the unmodified float decode.
  const { stdout, stderr } = decode("-i", file, "-vn", "-filter_complex",
    "[0:a:0]asplit[pcm][levels];[levels]astats=measure_perchannel=none:measure_overall=RMS_level+Peak_level+Number_of_samples," +
    "ebur128=peak=true:framelog=verbose,anullsink", "-map", "[pcm]", "-c:a", "pcm_f32le", "-f", "hash", "-hash", "SHA256", "-");
  const hash = stdout.trim();
  assert.match(hash, /^SHA256=[a-f0-9]{64}$/);
  assert.equal(Number(/Number of samples:\s*(\d+)/.exec(stderr)?.[1]), samples, file);
  const peakDbfs = Number(/Peak level dB:\s*(\S+)/.exec(stderr)?.[1]);
  const rmsDbfs = Number(/RMS level dB:\s*(\S+)/.exec(stderr)?.[1]);
  const truePeakDbfs = Number(/Peak:\s*(\S+)\s*dBFS/.exec(stderr)?.[1]);
  const integratedLufs = Number(/\bI:\s*(\S+)\s*LUFS/.exec(stderr)?.[1]);
  const levels = { peakDbfs, rmsDbfs, truePeakDbfs, integratedLufs };
  assert.ok(Object.values(levels).every(Number.isFinite) && peakDbfs < 0 && truePeakDbfs < 0,
    file + " " + JSON.stringify(levels));
  return { hash, frames, firstPTS: frames[0].pts, endPTS, ...levels };
}

export function auditSound(dir: string, source: string, startSample: number, gainDb: number, samples: number, reopens: string[] = []) {
  // atrim counts from the first decoded sample. Check the clock and origin
  // before using this sample offset as an absolute source timestamp.
  const [audio] = probe(source, "a", "stream=sample_rate,time_base,start_pts,channels").streams;
  assert.equal(audio.time_base, "1/48000", source);
  assert.equal(audio.start_pts, 0, source);
  assert.equal(audio.sample_rate, "48000", source);
  assert.equal(audio.channels, 2, source);

  // Exclude up to 24 ms of editorial fades at each end. Shifting the interior
  // allows us to test -1 even when the take starts at source zero.
  const guard = 1152, length = samples - 2 * guard;
  assert.ok(Number.isSafeInteger(startSample) && startSample >= 0 && Number.isFinite(gainDb));
  assert.ok(Number.isSafeInteger(samples) && length > 0);
  const trim = (start: number) =>
    `atrim=start_sample=${start}:end_sample=${start + length},asetpts=PTS-STARTPTS`;
  function residual(file: string, offset: number) {
    const graph = `[0:a:0]${trim(startSample + guard + offset)},volume=${-(10 ** (gainDb / 20))}[ref];` +
      `[1:a:0]${trim(guard)}[cut];[cut][ref]amix=inputs=2:duration=shortest:normalize=0,` +
      "astats=measure_perchannel=none:measure_overall=RMS_level+Number_of_samples";
    const { stderr } = decode("-i", source, "-i", file, "-vn", "-filter_complex", graph, "-f", "null", "-");
    assert.equal(Number(/Number of samples:\s*(\d+)/.exec(stderr)?.[1]), length, file);
    const value = /RMS level dB:\s*(\S+)/.exec(stderr)?.[1];
    return value === "-inf" ? -Infinity : Number(value);
  }

  function pair(original: string, revised: string, repeats: string[] = []) {
    const file = join(dir, original);
    const { frames, hash, ...stats } = inspect(file, samples);
    const decodedFloat32: Record<string, string> = { [original]: hash };
    for (const name of [revised, ...repeats]) {
      const check = inspect(join(dir, name), samples);
      assert.equal(check.hash, hash, name + " changed decoded sound");
      assert.deepEqual(check.frames, frames, name + " changed presentation timestamps");
      decodedFloat32[name] = check.hash;
    }

    // Equal hashes and timestamps make this source comparison valid for both pins.
    const [early, aligned, late] = [-1, 0, 1].map(offset => residual(file, offset));
    assert.ok(aligned < (original.endsWith(".wav") ? -100 : -50) && aligned + 20 < Math.min(early, late),
      file + " residual dBFS at -1/0/+1 samples " + [early, aligned, late].join("/"));
    return { decodedFloat32, ...stats,
      identicalTimestampCount: frames.length,
      residualDbfs: { minusOneSample: early, aligned: aligned === -Infinity ? "-inf" : aligned, plusOneSample: late } };
  }
  return { source, startSample, gainDb, samples, sampleRate: 48000, channels: 2, comparedRange: [guard, samples - guard],
    mp4: pair("original.mp4", "revised.mp4", reopens), wav: pair("mix.wav", "revised.wav") };
}
