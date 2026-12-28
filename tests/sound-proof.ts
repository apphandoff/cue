import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileHash } from "../src/sound/io.js";
import { prepareAudio, mixAudio, type AudioSpan, type PrepareAudioRequest } from "../src/sound/index.js";

// Acoustic regression run, no API keys or network access. Every verification
// value below is an FFmpeg or ffprobe text metric, including range equality.
const root = resolve(process.argv[2] ?? "_test");
const dir = join(root, "runs", "C-audio");
const cacheDir = join(dir, "cache");
await mkdir(dir, { recursive: true });
const fixture = (suffix: string) => join(root, "sample video to edit " + suffix);
const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args], {
  encoding: "utf8", windowsHide: true,
});
function pcmHash(path: string, start = 0, end?: number) {
  const select = "atrim=start_sample=" + start + (end != null ? ":end_sample=" + end : "");
  return ffmpeg("-i", path, "-vn", "-af", select, "-c:a", "pcm_f32le", "-f", "hash", "-").trim();
}

async function speech(alias: string, suffix: string, end: number, origin = 0) {
  const path = fixture(suffix);
  const request: PrepareAudioRequest = {
    path, digest: await fileHash(path), stream: 1, channels: 2, start: 0, end, origin, kind: "speech", cacheDir,
  };
  const result = await prepareAudio(request);
  assert.equal((await prepareAudio(request)).digest, result.digest);
  assert.equal((await prepareAudio({ ...request, prior: result })).digest, result.digest);
  await writeFile(join(dir, alias + ".json"), JSON.stringify(result, null, 2));
  console.log(alias, { state: result.state, count: result.tokens.length, unresolved: result.unresolved.length });
  return { result, request };
}

const desk = await speech("desk", "(3).mp4", 1609600);
const kitchen = await speech("kitchen", "(2).MOV", 317280);
const park = await speech("park", "(4).mp4", 318718);
const studio = await speech("studio", "(1).mov", 662400, 500);
const roof = await speech("roof", "(1).mp4", 1090560);
assert.equal(roof.result.state, "silent");
assert.equal(roof.result.tokens.length, 0);
assert.equal(studio.result.state, "unvoiced");
assert.equal(studio.result.tokens.length, 0);
assert(kitchen.result.pauses.some(([a,b]) => a <= 5.07 * 48000 && b >= 5.35 * 48000));
await assert.rejects(prepareAudio({ ...kitchen.request, path: fixture("(2).mp4"), channels: 0 }), { code: "stream_missing" });
await assert.rejects(prepareAudio({ ...kitchen.request, provider: "groq", allowRemote: false }), { code: "remote_not_allowed" });
const repeat = desk.result.tokens.filter(t => t.normalized === "head");
assert.equal(repeat.length, 2);
assert.notEqual(repeat[0].id, repeat[1].id);
assert(repeat.every(t => t.peakSample != null && t.peakSample >= t.startSample && t.peakSample < t.endSample));

const markerFile = join(dir, "impulse.wav");
const sample = 12345;
ffmpeg("-f", "lavfi", "-i", "aevalsrc=if(eq(n\\," + sample + ")\\,0.5\\,0):s=48000:d=2", "-c:a", "pcm_f32le", markerFile);
const transient = await prepareAudio({
  path: markerFile, digest: await fileHash(markerFile), channels: 1, start: 0, end: 96000, kind: "transient", cacheDir,
});
assert.equal(transient.transients.length, 1);
assert.equal(transient.transients[0].sample, sample);
const markerAt = 56017;
const marker: AudioSpan = {
  id: "accent", path: markerFile, channels: 1, gain: -3, pan: -.24,
  sourceStart: 0, sourceEnd: 96000, outStart: markerAt - sample, outEnd: markerAt - sample + 96000,
};
const diagnostic = await mixAudio([marker], { start: 0, end: 144000, out: join(dir, "diagnostic.wav"), cacheDir });
const aac = join(dir, "diagnostic.m4a");
ffmpeg("-i", diagnostic.path, "-c:a", "aac", "-b:a", "320k", "-movie_timescale", "48000", aac);
function onset(path: string) {
  const graph = "atrim=start_sample=" + (markerAt - 128) + ":end_sample=" + (markerAt + 128) +
    ",asetnsamples=n=1:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level," +
    "ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file=-";
  const report = ffmpeg("-i", path, "-vn", "-af", graph, "-f", "null", "-");
  const windows = [...report.matchAll(/pts:\s*(\d+)[^\n]*\nlavfi\.astats\.[^=\r\n]+=([^\r\n]+)/g)];
  const levels = windows.map(m => ({ sample: Number(m[1]), peak: m[2] === "-inf" ? -Infinity : Number(m[2]) }));
  const hit = levels.sort((a, b) => b.peak - a.peak)[0];
  assert.equal(hit.sample, markerAt);
  return hit;
}

const joinAt = 103200, end = 261600;
const voice: AudioSpan = {
  id: "host", path: desk.request.path, stream: 1, channels: 2, gain: -3,
  sourceStart: 144000, sourceEnd: 144000 + joinAt, outStart: 0, outEnd: joinAt,
};
const answer = { ...voice, sourceStart: 300000, sourceEnd: 498000, outStart: joinAt, outEnd: end };
const bed: AudioSpan = {
  id: "second", path: kitchen.request.path, stream: 1, channels: 2,
  sourceStart: 0, sourceEnd: end, outStart: 0, outEnd: end, fade: [4800, 9600],
  gain: -24, pan: (sample: number) => -.65 + 1.3 * sample / end, duck: "host", reduction: 12,
};
const plan = [voice, answer, bed];
const full = await mixAudio(plan, { start: 0, end, cacheDir, out: join(dir, "production.wav") });
const cold = await mixAudio(plan, { start: 0, end, out: join(dir, "production-cold.wav") });
assert.equal(full.clipped, 0);
assert.equal(full.samples, end);
assert.equal(full.digest, cold.digest);
const ranges = [];
for (const [start, stop] of [[35013, 71220], [joinAt - 5295, joinAt + 14990], [137553, 224000], [end - 6500, end]]) {
  const rendered = await mixAudio(plan, { start, end: stop, cacheDir, out: join(dir, "range-" + start + ".wav") });
  const hash = pcmHash(rendered.path);
  assert.equal(hash, pcmHash(full.path, start, stop));
  ranges.push({ start, end: stop, hash });
}

// A unity copy must also preserve signed-zero samples in the first AAC packet.
const unity = await mixAudio([{ ...voice, gain: 0, sourceStart: 0, sourceEnd: joinAt }], {
  start: 0, end: joinAt, cacheDir, out: join(dir, "unity.wav"),
});
assert.equal(pcmHash(unity.path), pcmHash(voice.path, 0, joinAt));
const control = await mixAudio([voice], { start: 0, end: joinAt, cacheDir, out: join(dir, "voice.wav") });
const expected = ffmpeg("-i", voice.path, "-vn", "-af", "atrim=start_sample=144000:end_sample=" + voice.sourceEnd +
  ",volume=-3dB:precision=double", "-c:a", "pcm_f32le", "-f", "hash", "-").trim();
assert.equal(pcmHash(control.path), expected, "production voice must be mixed exactly once");
const summary = {
  evidence: [desk, kitchen, park, studio, roof].map(({ result, request }) => ({
    asset: request.digest, state: result.state, digest: result.digest,
    words: result.tokens.length, pauses: result.pauses, unresolved: result.unresolved.length,
  })),
  marker: { sample, target: markerAt, detected: transient.transients[0], measured: onset(diagnostic.path), aac: onset(aac) },
  production: { full, cold, ranges, voiceReference: expected, join: joinAt },
};
await writeFile(join(dir, "verified.json"), JSON.stringify(summary, null, 2));
console.log({ marker: summary.marker, production: full, ranges: ranges.length });
