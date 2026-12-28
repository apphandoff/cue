import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { execute } from "../../src/backend.js";

// This client imports the public function only. Its clocks below are an
// independent cross-check of the engine at an intentionally fractional rate.
const root = resolve(process.argv[2] ?? ".");
const base = join(root, "_test", "runs", "C-client");
await mkdir(base, { recursive: true });
const run = await mkdtemp(join(base, "take-"));
const project = join(run, "edit");
const requests = join(run, "requests"), replies = join(run, "replies");
await Promise.all([mkdir(requests), mkdir(replies)]);
const local = (path: string) => relative(root, path).replaceAll("\\", "/");
const save = (path: string, value: unknown) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
const signal = new AbortController();
process.once("SIGINT", () => signal.abort());
const notes = join(run, "observations.json");
const events: Record<string, unknown>[] = [];
const observations: Record<string, unknown> = { events };
await save(join(base, "latest.json"), { run: local(run), project: local(project) });
console.log("Client run", local(run));

type Pair = [number, number];
type Reply = Awaited<ReturnType<typeof execute>>;
type Request = Parameters<typeof execute>[1];
type Fields = Record<string, unknown>;
interface Token {
  id: string;
  original: string;
  normalized: string;
  evidenceDigest: string;
  startSample: number;
  endSample: number;
  peakSample: number;
  score: number;
  provider: string;
}
interface Measurement { value: Pair; units: string; sample: number }
let revision = -1;
async function send<T = Fields>(label: string, request: Fields, expected?: string, cli = false) {
  const serial = String(events.length + 1).padStart(2, "0") + "-" + label;
  const path = join(requests, serial + ".json");
  const payload = { root, ...request } as Request;
  await save(path, payload);
  if (typeof request.cue === "string") await writeFile(join(requests, serial + ".cue"), request.cue + "\n");
  const progress: unknown[] = [];
  let reply: Reply;
  if (cli) {
    const child = spawnSync(process.execPath,
      ["--import", "tsx", "src/cli.ts", "--project", project, "--request", path],
      { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    assert(!child.error, child.error?.message);
    assert.equal(child.status, 0, "Fresh CLI caller failed at " + serial);
    reply = JSON.parse(child.stdout);
  } else {
    reply = await execute(project, payload, { signal: signal.signal, onProgress: p => progress.push(p) });
  }
  await save(join(replies, serial + ".json"), reply);
  if (progress.length) await save(join(replies, serial + ".progress.json"), progress);
  const codes = reply.diagnostics.map(d => d.code);
  events.push({ serial, op: request.op, rev: reply.rev, state: reply.state, codes, cli });
  await save(notes, observations);
  console.log(serial, reply.rev, reply.state, codes.join(","));
  assert.equal(reply.op, request.op);
  if (expected) {
    assert.equal(reply.rev, revision, "A refused edit or unresolved read cannot advance HEAD");
    assert(!reply.ok && codes.includes(expected), "Expected " + expected + " at " + serial + ", got " + codes.join(","));
  } else {
    assert(reply.ok, "Backend rejected " + serial + " with " + codes.join(","));
    if (["create", "register", "apply", "prepare", "restore", "resume"].includes(String(request.op))) {
      assert.equal(typeof reply.rev, "number");
      revision = Number(reply.rev);
    }
  }
  return { reply, data: reply.result as T };
}
const apply = (label: string, cue: string, expected?: string) =>
  send(label, { op: "apply", base: revision, cue }, expected);
async function measure<T = Measurement>(expr: string, label: string, rev = revision, cli = false, at = "0s") {
  return (await send<T>(label, { op: "measure", rev, at, expr }, undefined, cli)).data;
}
async function wav(name: string, range?: [string | Pair, string | Pair], cache?: "off", rev = revision) {
  const path = join(run, name + ".wav");
  const { data } = await send<{ samples: number; grid: Pair; digest: string; peak: number; clipped: number }>(
    name, { op: "render", rev, kind: "wav", out: local(path), ...(range ? { range } : {}), ...(cache ? { cache } : {}) });
  assert.equal(data.samples, data.grid[1] - data.grid[0]);
  assert.equal(data.clipped, 0);
  return { ...data, path };
}

function time(value: Measurement, numerator: number, denominator: number) {
  assert.equal(value.units, "s");
  assert(Array.isArray(value.value) && value.value.length === 2);
  assert.equal(BigInt(value.value[0]) * BigInt(denominator), BigInt(numerator) * BigInt(value.value[1]),
    "time must be returned as an exact rational");
  assert.equal(value.sample, Math.ceil(numerator * 48000 / denominator), "sample index must round the absolute boundary once");
}
function ffmpeg(...args: string[]) {
  return execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args], {
    cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 4 * 1024 * 1024,
  });
}
function decodedHash(path: string, start = 0, end?: number) {
  const graph = "atrim=start_sample=" + start + (end == null ? "" : ":end_sample=" + end);
  return ffmpeg("-i", path, "-vn", "-af", graph, "-c:a", "pcm_f32le", "-f", "hash", "-").trim();
}
function observedMarker(path: string, expected: number) {
  const graph = "atrim=start_sample=" + (expected - 160) + ":end_sample=" + (expected + 160) +
    ",asetnsamples=n=1:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level," +
    "ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file=-";
  const text = ffmpeg("-i", path, "-vn", "-af", graph, "-f", "null", "-");
  const metrics = [...text.matchAll(/pts:\s*(\d+)[^\n]*\nlavfi\.astats\.[^=\r\n]+=([^\r\n]+)/g)]
    .map(m => ({ sample: Number(m[1]), peak: m[2] === "-inf" ? -Infinity : Number(m[2]) }));
  const hit = metrics.sort((a, b) => b.peak - a.peak)[0];
  assert(hit && hit.peak > -30, "A real impulse must reach the requested neighborhood");
  assert.equal(hit.sample, expected, "The transient shifted on delivery");
  return hit;
}
function metrics(path: string) {
  const result = spawnSync("ffmpeg", [
    "-nostdin", "-hide_banner", "-nostats", "-i", path, "-vn", "-af",
    "silencedetect=n=-48dB:d=0.1,astats=measure_perchannel=none:measure_overall=Peak_level+RMS_level+Number_of_samples,ebur128=peak=true:framelog=verbose",
    "-f", "null", "-",
  ], { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(result.status, 0);
  return result.stderr.split(/\r?\n/).filter(row => /Peak level|RMS level|Number of samples|LUFS|dBFS|silence_/.test(row));
}

const sample = (n: number) => n + "samples";
const fixture = (suffix: string) => "_test/sample video to edit " + suffix;
const marker = join(run, "marker.wav");
const sourceMarker = 12345;
ffmpeg("-f", "lavfi", "-i", "aevalsrc=if(eq(n\\," + sourceMarker + ")\\,0.5\\,0):s=48000:d=2",
  "-c:a", "pcm_f32le", marker);

await send("create", {
  op: "create",
  format: { size: [540, 960], fps: [30000, 1001], range: ["0s", "10s"], audioHz: 48000, seed: 73 },
  assets: {
    desk: { path: fixture("(3).mp4") }, kitchen: { path: fixture("(2).MOV") },
    roof: { path: fixture("(1).mp4") }, aerial: { path: fixture("(2).mp4") },
    marker: { path: local(marker) },
  },
});
assert.equal(revision, 0);
const setup = [
  'talk = footage("desk", src=[0s,10s])',
  'take2 = footage("kitchen", at=1s, audio=false, show=false)',
  'inset = compose.video(take2, at=1s, until=6s, width=120px, pos=[434px,173px], radius=10px)',
  'dialogue = speech_align(talk, language="en")',
  'room = speech_align(take2, language="en")',
  'beat = word("head", in=talk, nth=2)',
  'lead = event(beat.start - 2f, peak=4f, release=8f)',
  'lastWord = word("so", in=take2)',
  'breath = pause(after=lastWord, min=180ms)',
  'click = transient(in="marker", nth=1)',
].join("\n");
const initial = await apply("authored", setup);
assert.equal(initial.reply.state, "pending");
await send("unresolved", { op: "measure", expr: "lead.start", at: "0s" }, "evidence_pending");
const prepared = await send<{ job: string }>("prepare", {
  op: "prepare", base: revision, targets: ["lead", "breath", "click"], allowRemote: [],
});
assert.equal(typeof prepared.data.job, "string");
const preparedRev = revision;
const status = await send("status", { op: "status", job: prepared.data.job }, undefined, true);
assert.equal(status.reply.state, "ready");
await send("resume", { op: "resume", job: prepared.data.job, base: revision });
assert.equal(revision, preparedRev, "Reopening an attached job must be idempotent");
const { data: observed } = await send<{ tokens: Token[]; pauses: Pair[] }>("inspect-source", {
  op: "inspect", id: "dialogue", limit: 50,
});
const heads = observed.tokens.filter(w => w.normalized === "head");
assert.equal(heads.length, 2);
const [first, second] = heads;
assert(first.id !== second.id && first.endSample < second.startSample);
assert(second.peakSample >= second.startSample && second.peakSample < second.endSample);
const { data: room } = await send<{ tokens: Token[]; pauses: Pair[]; voice: Pair[] }>("inspect-room", {
  op: "inspect", id: "room", limit: 50,
});
const gap = room.pauses.find(([a,b]) => a <= 5.07 * 48000 && b >= 5.35 * 48000);
assert(gap && gap[1] - gap[0] >= 8640, "The measured speech gap must include the observed kitchen interval");
const [leftEdge, rightEdge] = [
  room.tokens.filter(t => t.endSample <= gap[0]).at(-1),
  room.tokens.find(t => t.startSample >= gap[1]),
];
assert(leftEdge && rightEdge, "Both sides of a pause need observed speech");
assert(leftEdge.normalized === "so" && leftEdge.score > .6 && rightEdge.score > .6);
assert(room.voice.some(([a,b]) => a < leftEdge.endSample && b === gap[0]));
assert(room.voice.some(([a,b]) => a >= gap[1] && a < rightEdge.endSample && b > rightEdge.startSample));
assert(room.voice.every(([a,b]) => a >= gap[1] || b <= gap[0]));
assert(room.tokens.every(t => t.startSample >= gap[1] || t.endSample <= gap[0]));
const source = await measure("beat.source", "source-sample");
const trigger = await measure("beat.start", "first-trigger");
const beforeLead = await measure("lead.start", "first-lead");
const token = await measure<{ value: string }>("beat.token", "first-identity", revision, true);
assert.equal(token.value, second.id);
time(source, second.startSample, 48000);
time(trigger, second.startSample, 48000);
time(beforeLead, second.startSample * 5 - 16016, 240000);
time(await measure("breath.start", "gap-start"), gap[0] + 48000, 48000);
time(await measure("breath.end", "gap-end"), gap[1] + 48000, 48000);
time(await measure("click.source", "source-marker"), sourceMarker, 48000);
const onlyVoice = await wav("single-voice");
assert.equal(onlyVoice.samples, 480000);
const reference = decodedHash(join(root, fixture("(3).mp4")), 0, 480000);
assert.equal(decodedHash(onlyVoice.path), reference, "A live picture insert cannot duplicate audio");
observations.original = {
  revision, job: prepared.data.job, token: second.id, evidence: second.evidenceDigest,
  source: [second.startSample, second.endSample], trigger, beforeLead, gap, reference,
  surroundingVoice: room.voice, pauseEdges: [leftEdge, rightEdge].map(t => [t.id, t.startSample, t.endSample, t.score]),
};
await save(notes, observations);

const joinAt = first.startSample - 480;
const resumeAt = Math.ceil((first.endSample + second.startSample) / 10) * 5;
const total = joinAt + (480000 - resumeAt) * 4 / 5;
assert(joinAt > 0 && resumeAt >= first.endSample && resumeAt < second.startSample && Number.isInteger(total));
const recut = (resume: number, until = total) =>
  "change: talk.map = {intro:[(0s,0s),(" + sample(joinAt) + "," + sample(joinAt) + ")], " +
  "answer:[(" + sample(joinAt) + "," + sample(resume) + "),(" + sample(until) + ",10s)]}";

const spotlight = [
  "change: talk.gain = -3",
  'warn = compose.shape("ellipse", size=[42px,42px], pos=[57px,76px], fill="#FF6C36", at=lead.start, until=beat.start)',
  'pulse = compose.shape("ellipse", size=[42px,42px], pos=[57px,76px], fill="#FFF6D2", at=beat.start, until=beat.start+6f)',
].join("\n");
const frames = (n: number): Pair => [n * 1001, 30000];
const movieRange: [Pair, Pair] = [frames(90), [307 * 1001, 60000]];
interface MovieReport {
  frames: number;
  samples: number;
  audit: {
    video: { decoded: number; stride: number; lastDuration: number; maxDriftTicks: number };
    audio: {
      decoded: number; endSample: number; firstPTS: number; skip: number; padding: number;
      sdrDb: Pair; correlation20ms: Pair; truePeakDbfs: number;
    };
  };
}
async function movie(name: string, rev = revision) {
  const path = join(run, name + ".mp4");
  const { data } = await send<MovieReport>(name, {
    op: "render", rev, kind: "mp4", out: local(path), range: movieRange,
  });
  const { video, audio } = data.audit;
  assert.equal(video.decoded, 64);
  assert.equal(video.stride, 2 * video.lastDuration);
  assert.equal(video.maxDriftTicks, 0);
  assert.equal(audio.skip + audio.firstPTS, 0);
  assert.equal(audio.decoded, Math.ceil(153.5 * 8008 / 5) - Math.ceil(90 * 8008 / 5));
  assert.equal(audio.endSample, audio.decoded);
  return { ...data, path };
}
function visualMarker(path: string, lead: Measurement) {
  const graph = "crop=16:16:48:68,signalstats,metadata=mode=print:file=-";
  const text = ffmpeg("-i", path, "-an", "-vf", graph, "-f", "null", "-");
  const windows = text.trim().split(/(?=frame:\d+\s+pts:)/).map(line => ({
    frame: Number(/frame:(\d+)/.exec(line)?.[1]),
    y: Number(/signalstats\.YAVG=([\d.]+)/.exec(line)?.[1]),
    v: Number(/signalstats\.VAVG=([\d.]+)/.exec(line)?.[1]),
  }));
  const on = Math.ceil(lead.value[0] * 30000 / (lead.value[1] * 1001)) - 90;
  assert.equal(windows.length, 64);
  const view = windows.slice(on - 1, on + 9);
  assert(view.length === 10 && view[0].v < 175, "unmarked frame expected before the lead");
  assert(view[1].v > 175 && view[2].v > 175, "exactly two orange lead frames expected");
  assert(view.slice(3, 9).every(row => row.y > 195 && row.v < 165), "the linked bright beat must last six frames");
  assert(view[9].y < 195 || view[9].v >= 165, "exclusive release boundary expected");
  return { firstLeadFrame: on + 90, firstBeatFrame: on + 92, window: view };
}
await apply("sight-line", spotlight);
const beforeFilm = await movie("before");
const beforeVisual = visualMarker(beforeFilm.path, beforeLead);
const markedBefore = revision;
const originalVoice = await wav("pre-cut", ["0s", sample(joinAt - 96)]);
const ambiguous = await apply("duplicated-branches",
  "change: talk.map = {intro:[(0s,0s),(5s,5s)], answer:[(5s,3s),(8s,6s)]}", "anchor_ambiguous");
const rejected = ambiguous.reply.diagnostics.find(d => d.code === "anchor_ambiguous");
const alternatives = rejected?.observed as { candidates: { segment: string }[] };
assert.deepEqual(alternatives.candidates.map(x => x.segment), ["intro", "answer"]);
await apply("cut-and-retime", recut(resumeAt));
const editedRev = revision;
const editedToken = await measure<{ value: string }>("beat.token", "same-identity", revision, true);
assert.equal(editedToken.value, second.id);
const mapped = (s: number) => 5 * joinAt + 4 * (s - resumeAt);
const afterSource = await measure("beat.source", "same-source");
time(afterSource, second.startSample, 48000);
const afterTrigger = await measure("beat.start", "mapped-start");
time(afterTrigger, mapped(second.startSample), 240000);
time(await measure("beat.mid", "mapped-mid"), mapped((second.startSample + second.endSample) / 2), 240000);
time(await measure("beat.peak", "mapped-peak"), mapped(second.peakSample), 240000);
time(await measure("beat.end", "mapped-end"), mapped(second.endSample), 240000);
const afterLead = await measure("lead.start", "mapped-lead");
time(afterLead, mapped(second.startSample) - 16016, 240000);
const { data: binding } = await send<{ binding: { anchor: string[] } }>("pin", { op: "inspect", id: "beat" });
assert.equal(binding.binding.anchor[1], "answer");
assert.equal(binding.binding.anchor[2], second.evidenceDigest);
assert.equal(binding.binding.anchor[3], second.id);
await send("explain", { op: "explain", path: "lead.at", at: afterLead.value });
const stillOriginal = await measure("lead.start", "pinned-original", markedBefore, true);
assert.deepEqual(stillOriginal.value, beforeLead.value);
const afterFilm = await movie("after");
const afterVisual = visualMarker(afterFilm.path, afterLead);
assert(afterVisual.firstBeatFrame < beforeVisual.firstBeatFrame);
const host = await wav("retimed-host", ["0s", sample(total)]);
assert.equal(decodedHash(host.path, 0, joinAt - 96), decodedHash(originalVoice.path),
  "An edit beyond this span must preserve the original production samples");
observations.revision = {
  before: markedBefore, after: editedRev, joinAt, resumeAt, end: total, token: editedToken.value,
  evidence: binding.binding.anchor[2], afterTrigger, afterLead, beforeVisual, afterVisual,
  beforeAudit: beforeFilm.audit, afterAudit: afterFilm.audit,
};
await save(notes, observations);

// No recovery by spelling. The deleted and cut-through observations are typed
// failures, irrespective of other appearances of the same spelling.
await apply("removed", recut(second.endSample + 1), "anchor_removed");
await apply("bisected", recut(second.startSample + 1), "anchor_cut");
await apply("reverse", "change: talk.map = {answer:[(0s,9s),(8s,1s)]}", "audio_reverse");
const endRoom = 312000;
const joinRoom = sample(gap[0]);
const missingGap = "change: take2.map = {intro:[(0s,0s),(" + joinRoom + "," + joinRoom + ")]," +
  "rest:[(" + joinRoom + "," + sample(gap[1]) + "),(" + sample(gap[0] + endRoom - gap[1]) + "," + sample(endRoom) + ")]}";
await apply("pause-cut", missingGap, "anchor_removed");
const { reply: unchanged } = await send("head-after-rejections", { op: "inspect" }, undefined, true);
assert.equal(unchanged.rev, editedRev);

// A dedicated diagnostic revision carries no production voice. The same visual
// lead is now an isolated impulse that can be measured after encoding.
await apply("isolated-marker", [
  "change: talk.audio = false",
  'accent = sound("marker", at=lead.start, sync=click.source, gain=-3, pan=-.24)',
].join("\n"));
const markerMix = await wav("marker-window", movieRange);
const markerFilm = await movie("marker-picture");
const expectedSample = afterLead.sample - Math.ceil(90 * 8008 / 5);
const measured = observedMarker(markerMix.path, expectedSample);
const decoded = observedMarker(markerFilm.path, expectedSample);
const marked = visualMarker(markerFilm.path, afterLead);
assert.equal(marked.firstLeadFrame, afterVisual.firstLeadFrame);
observations.marker = {
  revision, sourceMarker, projectSample: afterLead.sample, expectedSample, measured, decoded,
  visual: marked.firstLeadFrame, audio: markerFilm.audit.audio,
};
await send("return-production", { op: "restore", base: revision, fromRev: editedRev });
assert.equal((await wav("host-restored", ["0s", sample(total)])).digest, host.digest);

// An editorial split has no effect on the clock when both branches meet
// exactly at the same source and retain a slope of 5/4. Here the shared
// project time falls between samples. A second split moves the source back
// by 0.24 samples while both rounded source boundaries still agree.
const split = (jump: boolean) => {
  const local = sample(joinAt) + " + 341.344ms";
  const source = sample(resumeAt) + " + 426.68ms";
  const seek = jump ? sample(resumeAt) + " + 426.675ms" : source;
  const end = jump ? "10s - 0.005ms" : "10s";
  return "change: talk.map = {intro:[(0s,0s),(" + sample(joinAt) + "," + sample(joinAt) + ")]," +
    "answer:[(" + sample(joinAt) + "," + sample(resumeAt) + "),(" + local + "," + source + ")]," +
    "tail:[(" + local + "," + seek + "),(" + sample(total) + "," + end + ")]}";
};
function zeroJoin(path: string, at: number) {
  const peak = ffmpeg("-i", path, "-vn", "-af",
    "atrim=start_sample=" + (at - 1) + ":end_sample=" + (at + 1) +
    ",asetnsamples=n=2:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level," +
    "ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file=-", "-f", "null", "-");
  return peak.includes("Peak_level=-inf");
}
await apply("continuous-split", split(false));
const continuous = await wav("split-host", ["0s", sample(total)]);
assert.equal(continuous.digest, host.digest, "A redundant time knot must preserve all PCM");
const seam = joinAt + Math.ceil(341.344 * 48);
assert(!zeroJoin(continuous.path, seam), "The uncut passage must carry production audio through the split");
await apply("subsample-cut", split(true));
const jumped = await wav("split-jump", ["0s", sample(total)]);
assert.notEqual(jumped.digest, host.digest);
assert(zeroJoin(jumped.path, seam), "A sub-sample source jump still needs click protection");
observations.split = { seam, reference: host.digest, continuous: continuous.digest, jumped: jumped.digest, joinPeakDb: "-inf" };
await send("restore-clock", { op: "restore", base: revision, fromRev: editedRev });

await apply("mix", [
  'bed = sound("kitchen", src=[0s,6s], at=1s, gain=-24, duck=talk, reduction=12, fade=[120ms,180ms])',
  'sweep = motion(bed.pan, 1s, [(0s,-.6),(6s,.6)], ease="linear")',
].join("\n"));
const productionRev = revision;
for (const [i, t] of ["1s", "4s", "7s"].entries()) {
  const pan: { value: number } = await measure<{ value: number }>("bed.pan", "pan-" + i, revision, false, t);
  assert(Math.abs(pan.value - (i-1) * .6) < 1e-9, "pan must evaluate on the exact project clock");
}
const production = await wav("production", ["0s", sample(total)]);
const mixed = await movie("mixed");
const mixedVisual = visualMarker(mixed.path, afterLead);
assert.deepEqual(mixedVisual, afterVisual, "Sound design cannot alter the pinned picture");
assert(mixed.audit.audio.sdrDb.every(value => value > 35));
assert(mixed.audit.audio.correlation20ms.every(value => value > .97));
assert(mixed.audit.audio.truePeakDbfs < 0);
const independent = await wav("cold", ["0s", sample(total)], "off");
assert.equal(production.digest, independent.digest, "warm and independent renders must agree");
const intervals = [];
for (const [index, [start,end]] of [
  [48000, 53529], [110733,136593], [joinAt - 3511,joinAt + 13295], [245013,263511], [328001,336000],
].entries()) {
  const slice = await wav("range-" + index, [[start, 48000], [end, 48000]]);
  assert.equal(slice.samples, end - start);
  const hash = decodedHash(slice.path);
  assert.equal(hash, decodedHash(production.path, start, end), "range diverged at sample " + start);
  intervals.push({ start, end, hash });
}
await apply("cycle", "change: talk.duck = bed", "duck_cycle");
await apply("unducked", "change: bed.reduction = 0");
const unducked = await wav("control", ["0s", sample(total)]);
assert.notEqual(production.digest, unducked.digest, "ducking must alter the secondary track");

function residual(mix: string, start: number, end: number) {
  const trim = "atrim=start_sample=" + start + ":end_sample=" + end;
  const count = end - start;
  const graph = "[0:a]" + trim + "[mix];[1:a]" + trim + ",volume=-1[reference];" +
    "[mix][reference]amix=inputs=2:normalize=0,asetnsamples=n=" + count + ":p=0," +
    "astats=measure_perchannel=RMS_level:measure_overall=Peak_level:metadata=1:reset=1," +
    "ametadata=mode=print:file=-";
  const result = ffmpeg("-i", mix, "-i", host.path, "-filter_complex", graph, "-vn", "-f", "null", "-");
  const read = (key: string) => {
    const row = result.split(/\r?\n/).find(line => line.includes(key + "="));
    assert(row, "FFmpeg measurement missing " + key);
    const db = row.split("=")[1];
    return db === "-inf" ? -Infinity : Number(db);
  };
  return { left: read("1.RMS_level"), right: read("2.RMS_level"), peak: read("Overall.Peak_level") };
}
const a = residual(production.path, 120000, 160000);
const b = residual(unducked.path, 120000, 160000);
const reduction = [b.left - a.left, b.right - a.right];
assert(reduction.every(db => db > 8 && db <= 12.01), "mapped speech should attenuate the active bed close to 12 dB");
const left = residual(unducked.path, 61200, 80400), right = residual(unducked.path, 295200, 314400);
assert(left.left > left.right && right.left < right.right, "stereo pan automation must be audible on both sides");
const fadeIn = residual(production.path, 48000, 48001);
const fadeOut = residual(production.path, 336000 - 1, 336000);
assert.equal(fadeIn.peak, -Infinity, "half-sine fade must begin at zero");
assert.equal(fadeOut.peak, -Infinity, "half-sine fade must end at zero");
assert(zeroJoin(host.path, joinAt), "the discontinuous cut must meet at zero on both sides");
observations.sound = {
  revision: productionRev, digest: production.digest, independent: independent.digest, samples: production.samples,
  peak: production.peak, clipped: production.clipped, joinAt, joinPeakDb: "-inf",
  reduction, left, right, firstFadeSample: "-inf", lastFadeSample: "-inf", intervals,
  decoded: metrics(production.path), movie: mixed.audit,
};
await save(notes, observations);
await send("return-mix", { op: "restore", base: revision, fromRev: productionRev });

// Missing, quiet and unobserved words are three distinct states.
await apply("missing-stream", 'silentTake = footage("aerial", src=[0s,1s], audio=true)', "stream_missing");
await apply("quiet", [
  'empty = footage("roof", src=[0s,2s], show=false, audio=false)',
  'quiet = speech_align(empty, language="en")',
].join("\n"));
await send("prepare-silence", { op: "prepare", base: revision, targets: ["quiet"], allowRemote: [] });
const quiet = await send<{ state: string; tokens: Token[]; voice: Pair[]; pauses: Pair[] }>("inspect-silence",
  { op: "inspect", id: "quiet" });
assert.equal(quiet.data.state, "silent");
assert.equal(quiet.data.tokens.length + quiet.data.pauses.length + quiet.data.voice.length, 0);
await apply("no-hallucination", 'ghost = word("head", in=empty)', "speech_silent");
await apply("unknown-word", 'absent = word("unobtainium", in=talk)', "word_missing");
const restoredMix = await wav("restored-production", ["0s", sample(total)]);
assert.equal(restoredMix.digest, production.digest, "Restoring authoring intent must restore the original mix");
const recheck = await measure("lead.start", "final-reopen", revision, true);
assert.deepEqual(recheck.value, afterLead.value);
observations.final = { rev: revision, recheck: recheck.value, project: local(project) };
await save(notes, observations);
await save(join(base, "verified.json"), {
  project: local(project), observations: local(notes), revision, productionRev, markedBefore, editedRev,
});
console.log("Verified", local(notes));
