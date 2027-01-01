import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mixAudio, validateAudio, prepareAudio, mergeAudioEvidence, HZ, type AudioSpan, type TimedToken } from "../src/sound/index.js";
import { observedPauses } from "../src/sound/prepare.js";
import { encodeSpeechWindow, reconcileWindows, sourceWords, speechWindows } from "../src/sound/remote.js";
import { survivingTokenIds } from "../src/sound/words.js";
import { newProject, register } from "../src/project.js";
import { applyDirect } from "../src/direct.js";
import { sourceAt, sourceRanges, invert } from "../src/editorial.js";
import { Session } from "../src/evaluation.js";
import { AudioSession, fileHash } from "../src/sound/io.js";

function ffmpeg(...args: string[]) {
  return execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args], { encoding: "utf8", windowsHide: true });
}

function measure(path: string, filter: string, key: string) {
  const astats = "astats=metadata=1:reset=1,ametadata=mode=print:key=lavfi.astats." + key + ":file=-";
  const text = ffmpeg("-i", path, "-af", filter + "," + astats, "-f", "null", "-");
  const measurements = [...text.matchAll(/pts:\s*(\d+)[^\n]*\nlavfi\.astats\.[^=\r\n]+=([^\r\n]+)/g)];
  assert(measurements.length > 0, "FFmpeg returned no astats metrics");
  return measurements.map(m => ({ sample: Number(m[1]), level: m[2] === "-inf" ? -Infinity : Number(m[2]) }));
}
function decodedHash(path: string, start = 0, end?: number) {
  const trim = "atrim=start_sample=" + start + (end == null ? "" : ":end_sample=" + end);
  return ffmpeg("-i", path, "-vn", "-af", trim, "-c:a", "pcm_f32le", "-f", "hash", "-").trim();
}
function peakSample(path: string, at: number) {
  const trim = "atrim=start_sample=" + (at - 64) + ":end_sample=" + (at + 64) + ",asetnsamples=n=1:p=0";
  return measure(path, trim, "Overall.Peak_level").sort((a, b) => b.level - a.level)[0].sample;
}
async function temporary(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "cue-sound-test-"));
  try { await fn(dir); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
function fixture(dir: string, name: string, filter: string, length = 2) {
  const path = join(dir, name + ".wav");
  ffmpeg("-f", "lavfi", "-i", "aevalsrc=" + filter + ":s=48000:d=" + length, "-c:a", "pcm_f32le", "-y", path);
  return path;
}
function span(path: string, id: string, duration: number): AudioSpan {
  return { path, id, channels: 1, sourceStart: 0, sourceEnd: duration, outStart: 0, outEnd: duration };
}

test("synchronous split and range replay, automated gain, pan, duck and retime", () => temporary(async dir => {
  const voice = fixture(dir, "voice", "0.2*sin(2*PI*440*t)|0.3*sin(2*PI*220*t)");
  const bed = fixture(dir, "bed", "0.16");
  const out = join(dir, "split.wav");
  const options = { start: 0, end: 2 * HZ, out, cacheDir: dir };
  const a = { ...span(voice, "host", HZ), channels: 2 };
  const b = { ...a, outStart: HZ, outEnd: HZ * 2, sourceStart: HZ, sourceEnd: HZ * 2 };
  const rendered = await mixAudio([a, b], options);
  assert.equal(rendered.samples, HZ * 2);
  assert.equal(rendered.clipped, 0);
  assert.equal(decodedHash(out), decodedHash(voice), "a contiguous cut must not touch production PCM");
  await mixAudio([a, { ...b, id: "continuation" }], options);
  assert.equal(decodedHash(out), decodedHash(voice), "splitting an occurrence identity must not add a dip");
  const spans: AudioSpan[] = [
    a, { ...b, sourceStart: HZ + 12000 },
    { ...span(bed, "bed", HZ * 2), gain: t => -5 + t / HZ, pan: t => t / HZ - 1, fade: [480, 2000],
      duck: "host", reduction: 9 },
  ];
  const full = join(dir, "full.wav");
  await mixAudio(spans, { ...options, out: full });
  for (const [start, end] of [[15133, 22734], [46667, 74112], [87000, 96000]]) {
    const out = join(dir, "partial.wav");
    await mixAudio(spans, { ...options, start, end, out });
    assert.equal(decodedHash(out), decodedHash(full, start, end));
  }
  const cold = join(dir, "independent.wav");
  await mixAudio(spans, { ...options, out: cold, cacheDir: undefined });
  assert.equal(decodedHash(cold), decodedHash(full));
}));

test("compiled controls follow the project clock across fractional keys, steps and seeks", () => temporary(async dir => {
  const p = newProject({ range: ["0s", "1s"] });
  await register(dir, p, { source: { path: fixture(dir, "source", "0.1", 1) } }, dir);
  const { project } = applyDirect(p, { add: [
    { id: "voice", type: "audio", asset: "source" },
    { id: "volume", target: "voice.gain", ease: { bezier: [.3, .4, .75, .9] }, keys: [
      { at: "10samples", value: -3 }, { at: "500.5ms", value: 0 }, { at: "47000samples", value: -7 }
    ] },
    { id: "position", target: "voice.pan", ease: "step", keys: [
      { at: "0s", value: -.5 }, { at: "24000.5samples", value: .25 }, { at: "45678samples", value: 1 }
    ] }
  ] });
  const layers=applyDirect(project,{add:[
    {id:"boost",target:"voice.gain",mode:"add",keys:[{at:"0s",value:2},{at:"1s",value:4}]},
    {id:"width",target:"voice.pan",mode:"multiply",keys:[{at:"0s",value:.5},{at:"1s",value:.5}]}
  ]}).project;
  const layered=new Session(dir,layers);
  const [mixed]=layered.spans();
  assert(typeof mixed.gain==="function"&&typeof mixed.pan==="function");
  assert.equal(mixed.gain,layered.spans()[0].gain);
  const session = new Session(dir, project);
  const [{ gain, pan }] = session.spans();
  assert(typeof gain === "function" && typeof pan === "function");
  assert.equal(session.spans()[0].gain, gain);
  for (const i of [100, 24000, 24001, 24024, 24025, 45678, 17, 47999, 0, 45677]) {
    const node = session.at([i, HZ]).node("voice");
    assert(node.type === "audio");
    assert.equal(pan(i), node.pan);
    assert.equal(gain(i), node.gain);
    const updated=layered.at([i,HZ]).node("voice");
    assert(updated.type==="audio");
    assert.equal(mixed.pan(i),pan(i)*.5);
    assert(Math.abs(mixed.gain(i)-updated.gain!)<1e-12);
  }
}));

test("duck follows mapped pre-fader RMS, preserves silence and decays in dB", () => temporary(async dir => {
  const voice = fixture(dir, "trigger", "if(between(t\\,0.4\\,1.2)\\,0.4\\,0)");
  const bed = fixture(dir, "bed", "0.16");
  const out = join(dir, "duck.wav");
  const p = newProject({ range: ["0s", "2s"] });
  await register(dir, p, { voice: { path: voice }, music: { path: bed } }, dir);
  const { project } = applyDirect(p, { add: [
    { id: "host", type: "audio", asset: "voice", gain: -200 },
    { id: "bed", type: "audio", asset: "music", pan: -1, duck: "host", reduction: 9 }
  ] });
  const spans = new Session(dir, project).spans();
  await mixAudio(spans, { start: 0, end: 2 * HZ, out });
  const db = measure(out, "asetnsamples=n=480:p=0", "1.Peak_level");
  assert(Math.abs(db[15].level - 20 * Math.log10(0.16)) < .001);
  assert(Math.abs(db[15].level - db[105].level - 9) < .001);
  assert(db[130].level > db[108].level && db[130].level < db[175].level && db[175].level < db[15].level);
}));

test("positive retime holds pitch and closes on the target sample", () => temporary(async dir => {
  const path = fixture(dir, "calibration", "0.1*sin(2*PI*440*t)");
  for (const rate of [0.5, 1.25, 2.5]) {
    const end = 2 * HZ / rate;
    const out = join(dir, "stretch.wav");
    const r = await mixAudio([{ ...span(path, "sound", HZ*2), outEnd:end }], { start: 0, end, out });
    assert.equal(r.samples, end);
    const crossings = measure(out, "asetnsamples=n=" + end + ":p=0", "1.Zero_crossings");
    assert(Math.abs(crossings[0].level * HZ / (2 * end) - 440) < 1.5, "pitch changed at " + rate);
  }
}));

test("mapped knots align pitch, source attacks, branch edits and absolute sample boundaries", () => temporary(async dir => {
  const path=fixture(dir,"source","if(eq(n\\,12000)\\,0.8\\,0.1*sin(2*PI*440*t))");
  const base=newProject({range:["0s","1s"]});
  await register(dir,base,{take:{path}},dir);
  const initial=applyDirect(base,{add:[{id:"cut",type:"audio",asset:"take",src:["0s","1s"],rate:1}]}).project;
  const replace=(map:unknown,audio=true)=>new Session(dir,applyDirect(initial,{set:[
    {path:"cut.map",value:map},{path:"cut.audio",value:audio}
  ]}).project);
  const s=replace([["0s","0s"],["15f","250ms"],["1s","1s"]]);
  assert.deepEqual(s.spans().map(p=>[p.outStart,p.outEnd,p.sourceStart,p.sourceEnd,p.rate]),
    [[0,24000,0,12000,[1,2]],[24000,48000,12000,48000,[3,2]]]);
  const word=invert(s.occurrence("cut"),{start:9600,end:14400});
  assert.deepEqual([word.start,word.mid,word.end],[[2,5],[1,2],[8,15]]);
  const out=join(dir,"mapped.wav");
  assert.equal((await mixAudio(s.spans(),{start:0,end:48000,out})).samples,48000);
  assert.equal(peakSample(out,24000),24000);
  for(const {level} of measure(out,"asetnsamples=n=24000:p=0","1.Zero_crossings"))
    assert(Math.abs(level-440)<4,"pitch changed across a map knot");

  const segments={answer:[[".5s","1s"],["1s","1.5s"]],intro:[["0s","0s"],[".5s",".5s"]]};
  const edit=replace(segments),o=edit.occurrence("cut");
  assert.deepEqual(sourceAt(o,[1,2]),{source:[1,1],segment:"answer"});
  assert.deepEqual(sourceRanges(o,base.format.range),[[[0,1],[1,2]],[[1,1],[3,2]]]);
  assert(edit.spans()[1].sourceJump);
  assert.throws(()=>invert(o,{start:22500,end:26000}),{code:"anchor_cut"});
  assert.deepEqual(edit.time("cut.end"),[1,1]);
  assert.throws(()=>replace({...segments,answer:[[".6s","1s"],["1s","1.5s"]]}).spans(),{code:"map_invalid"});
  assert.throws(()=>replace([["0s","0s"],["0s","1s"]]).spans(),{code:"map_invalid"});
  const reverse=[["0s","1s"],[".25s","1s"],["1s",".25s"]];
  for(const map of [reverse,[["0s","1s"],["1s","0s"]]])
    assert.throws(()=>replace(map).spans(),{code:"audio_reverse"});
  const silent=replace(reverse,false);
  assert.deepEqual(silent.spans(),[]);
  assert.deepEqual(sourceAt(silent.occurrence("cut"),[1,2]).source,[3,4]);
  const hold=replace({...segments,answer:{audio:false,knots:[[".5s","1s"],["1s","1s"]]}});
  assert.deepEqual(hold.spans().map(x=>x.outEnd),[24000]);
  const sub=replace([["0s","0s"],[[1,7],"0.5s"],["1s","1s"]]);
  assert.deepEqual(sub.spans().map(x=>[x.outStart,x.outEnd]),[[0,6858],[6858,48000]]);
}));

test("lagging stream origin, aligned impulse and AAC priming", () => temporary(async dir => {
  const path = fixture(dir, "marker", "if(eq(n\\,12345)\\,0.5\\,0)");
  const origin = 500, marker = origin + 12345;
  const out = join(dir, "diagnostic.wav");
  const input = { ...span(path, "accent", HZ * 2), origin, pan: -1 };
  const at = HZ + 211;
  await mixAudio([{ ...input, outStart: at - marker, outEnd: at - marker + HZ*2 }], {
    start: 0, end: HZ * 2, out,
  });
  const encoded = join(dir, "diagnostic.m4a");
  ffmpeg("-i", out, "-c:a", "aac", "-b:a", "192k", "-y", encoded);
  assert.equal(peakSample(out, at), at);
  assert.equal(peakSample(encoded, at), at);
}));

test("onset selection is sample-local and excludes the decoder window boundary", () => temporary(async dir => {
  const path = fixture(dir, "impulse", "if(eq(n\\,12345)\\,0.5\\,0)");
  const evidence = await prepareAudio({ path, digest: await fileHash(path), start: 0, end: 2 * HZ,
    origin: 500, channels: 1, kind: "transient", cacheDir: dir });
  assert.equal(evidence.transients.length, 1);
  assert.equal(evidence.transients[0].sample, 12845);
}));

test("invalid maps, sidechains, clipping and cancellation are explicit", () => temporary(async dir => {
  const path = fixture(dir, "signal", "0.9");
  const input = span(path, "voice", HZ);
  assert.throws(() => validateAudio([{ ...input, sourceEnd: 0 }]), { code: "audio_reverse" });
  assert.throws(() => validateAudio([{ ...input, channels: 0 }]), { code: "stream_missing" });
  assert.throws(() => validateAudio([input, input]), { code: "audio_overlap" });
  assert.throws(() => validateAudio([{ ...input, duck: "effect" }, { ...input, id: "effect", duck: "voice" }]),
    { code: "duck_cycle" });
  const out = join(dir, "mix.wav");
  const r = await mixAudio([{ ...input, gain: 6 }], { start: 0, end: HZ, out });
  assert.equal(r.clipped, 2 * HZ);
  assert(r.peak > 1);
  const control = new AbortController();
  await writeFile(out, "last good");
  await assert.rejects(mixAudio([input], { start: 0, end: HZ, out, signal: control.signal,
    onProgress: () => control.abort() }), { name: "AbortError" });
  assert.equal(await readFile(out, "utf8"), "last good");
}));


test("every Groq request stays inside the mapped interval, including overlap", () => {
  for (const duration of [1, HZ, 4*HZ, 4*HZ+1, 6*HZ, 10*HZ, 111*HZ+333]) {
    const start = 48113, end = start + duration;
    const windows = speechWindows(start, end, 4*HZ);
    assert.equal(windows[0].send[0], start);
    assert.equal(windows.at(-1)!.send[1], end);
    assert.equal(windows[0].own[0], start);
    assert.equal(windows.at(-1)!.own[1], end);
    for (const [i, { send: [a,b], own: [x,y] }] of windows.entries()) {
      assert(start <= a && a <= x && x < y && y <= b && b <= end);
      assert(b - a <= 4*HZ);
      if (i) {
        assert.equal(windows[i-1].own[1], x);
        assert.equal(windows[i-1].send[1] - a, HZ);
      }
    }
  }
  assert.throws(() => speechWindows(1001, 1000), { code: "speech_window" });
});

test("reconcile by lexical identity and time without guessing through conflicts", () => {
  const windows = speechWindows(0, 6 * HZ, 4 * HZ);
  assert.deepEqual(windows, [
    { send: [0, 168000], own: [0, 144000] },
    { send: [120000, 288000], own: [144000, 288000] },
  ]);
  const word = (original: string, startSample: number, length = 7200) =>
    ({ original, startSample, endSample: startSample + length });
  const merge = (a: TimedToken[], b: TimedToken[]) =>
    reconcileWindows([{ ...windows[0], words: a }, { ...windows[1], words: b }]);
  const left = word("Head", 130000), right = word("head", 145000);
  const aligned = merge([left, right], [word("head.", 130120), word("head!", 145120)]);
  assert.deepEqual(aligned.tokens.map(t => t.startSample), [130000, 145120]);
  assert.deepEqual(aligned.unresolved, []);
  const uncertain = merge([word("form", 141000)], [word("from", 141100)]);
  assert.deepEqual(uncertain.tokens, []);
  assert.deepEqual(uncertain.unresolved, ["form", "from"]);
  const ambiguous = merge([left, right], [word("head", 131000, 19000)]);
  assert.deepEqual(ambiguous.tokens, []);
  assert.equal(ambiguous.unresolved.length, 3);
  const sequence = merge([left, right], [word("head", 131000, 19000), word("head", 146000)]);
  assert.deepEqual(sequence.tokens.map(t => t.startSample), [130000, 146000]);
  assert.deepEqual(merge([word("a", 130000)], [word("a", 149000)]).tokens, []);
});

test("clip timestamps once, exclude unsupported spans and preserve provider punctuation", () => {
  const result = sourceWords([
    { word: "  It's", start: -.02, end: .04 },
    { word: "early.", start: .04, end: .07 },
    { word: "lost", start: .07, end: .07 },
    { word: "reversed", start: .04, end: .03 },
    { word: "now.", start: .08, end: .15 },
    { word: "outside", start: .31, end: .41 },
  ], [552, 5352]);
  assert.deepEqual(result.tokens, [
    { original: "It's", startSample: 552, endSample: 2472 },
    { original: "early.", startSample: 2472, endSample: 3912 },
    { original: "now.", startSample: 4392, endSample: 5352 },
  ]);
  assert.deepEqual(result.unresolved, ["lost", "reversed", "outside"]);
  assert(result.gaps.every(([a,b]) => a >= 552 && b <= 5352 && a < b));
});

test("pauses need quiet support between measured words and cannot bridge unresolved speech", () => {
  const words = [
    { original: "wait", startSample: 480, endSample: 4800 },
    { original: "here", startSample: 24000, endSample: 28320 },
  ];
  const power = new Float64Array(140);
  assert.deepEqual(observedPauses(words, [], { base: 0, power }).pauses, [[4800,24000]]);
  assert.deepEqual(observedPauses(words, [[8000,8500]], { base: 0, power }).pauses, []);
  power.fill(.02, 60, 90);
  assert.deepEqual(observedPauses(words, [], { base: 0, power }).pauses, [[4800,14400],[21600,24000]]);
  power.fill(.02);
  assert.deepEqual(observedPauses(words, [], { base: 0, power }).pauses, []);
});

test("silent intervals, missing speech, stale media and unauthorized transfers are explicit", () => temporary(async dir => {
  const path = fixture(dir, "silence", "0");
  const req = { path, digest: await fileHash(path), start: 0, end: 100000,
    origin: 500, channels: 1, cacheDir: dir, kind: "speech" as const };
  const result = await prepareAudio(req);
  assert.equal(result.state, "silent");
  assert.deepEqual([result.start, result.end], [500, 96500]);
  assert.equal(result.tokens.length + result.pauses.length + result.voice.length, 0);
  await assert.rejects(prepareAudio({ ...req, end: 500 }), { code: "audio_empty" });
  await assert.rejects(prepareAudio({ ...req, digest: "old" }), { code: "source_changed" });
  await assert.rejects(prepareAudio({ ...req, channels: 0 }), { code: "stream_missing" });
  await assert.rejects(prepareAudio(Object.assign({}, req, { transcript: "invented" })), { code: "speech_input" });
  const tone = fixture(dir, "tone", "0.2*sin(2*PI*190*t)");
  const audible = { ...req, path: tone, digest: await fileHash(tone) };
  await assert.rejects(prepareAudio(audible), { code: "remote_not_allowed" });
  await assert.rejects(prepareAudio({ ...audible, cacheDir: undefined }), { code: "receipt_required" });
  const inverted = fixture(dir, "cancelled", ".12|-.12");
  await assert.rejects(prepareAudio({ ...req, channels: 2, path: inverted, digest: await fileHash(inverted) }),
    { code: "speech_missing" });
}));

test("abrupt isolated attacks survive positive speed changes exactly once", () => temporary(async dir => {
  const path = fixture(dir, "accent", "if(eq(n\\,12345)\\,0.5\\,0)");
  for (const rate of [0.5, 1.25, 2.5]) {
    const end = Math.ceil(96000 / rate);
    const marker = Math.ceil(12345 * end / 96000);
    const out = join(dir, "retimed.wav");
    const result = await mixAudio([{ ...span(path, "accent", 96000), outEnd: end, pan: -1 }], { start: 0, end, out });
    assert.equal(peakSample(out, marker), marker);
    assert.equal(result.peak, .5);
    const [rms] = measure(out, "asetnsamples=n=" + end + ":p=0", "1.RMS_level");
    assert(Math.abs(rms.level - 10 * Math.log10(.25 / end)) < .00001, "one impulse must not become several");
  }
}));

test("overlapping observations retain identities only for unique, monotone source overlap", () => {
  const word = (text: string, startSample: number, endSample: number, id?: string) =>
    ({ original: text, startSample, endSample, id });
  const old = [word("Turn", 0, 100, "a"), word("left", 100, 200, "b"), word("left", 200, 300, "c")];
  assert.deepEqual(survivingTokenIds(old, [word("turn.", 3, 110), word("left", 210, 282)]), ["a", "c"]);
  assert.deepEqual(survivingTokenIds(old, [word("left", 125, 245)]), [undefined]);
  assert.deepEqual(survivingTokenIds(old, [word("left", 125, 155), word("left", 160, 200)]), [undefined, undefined]);
  assert.deepEqual(survivingTokenIds(old, [word("left", 110, 180, "pinned")]), ["pinned"]);
  assert.deepEqual(survivingTokenIds(old, [word("left", 50, 120), word("turn", 51, 99)]), [undefined, undefined]);
});

test("a redundant knot cannot restart the time stretch or alter surrounding PCM", () => temporary(async dir => {
  const path = fixture(dir, "voice", "0.15*sin(2*PI*(200+37*t)*t)|0.12*cos(2*PI*(320+19*t)*t)");
  const full = { ...span(path, "talk", 96000), channels: 2, outEnd: 76800, fade: [512, 512] as const };
  const original = join(dir, "continuous.wav"), split = join(dir, "split.wav");
  const options = { start: 0, end: 76800, cacheDir: dir };
  await mixAudio([full], { ...options, out: original });
  for (const [out, source, rate] of [
    [20500, 25625, undefined],
    // Exact split at source sample 25626 maps to project sample 20500.8.
    // Rounding each boundary independently makes the integer slopes differ.
    [20501, 25626, [5,4]],
  ] as const) {
    const pieces = [
      { ...full, rate, outEnd: out, sourceEnd: source },
      { ...full, rate, outStart: out, sourceStart: source },
    ];
    await mixAudio(pieces, { ...options, out: split });
    assert.equal(decodedHash(split), decodedHash(original));
    const start = out - 291, end = out + 10020;
    await mixAudio(pieces, { start, end, out: split });
    assert.equal(decodedHash(split), decodedHash(original, start, end));
    await mixAudio([{ ...pieces[0] }, { ...pieces[1], gain: -10 }], { ...options, out: split });
    assert.equal(decodedHash(split, 0, out), decodedHash(original, 0, out));
    assert.notEqual(decodedHash(split, out), decodedHash(original, out));
    // A source edit smaller than one sample still terminates the stretch.
    await mixAudio([pieces[0], { ...pieces[1], sourceJump: true }], { ...options, out: split });
    const trim = "atrim=start_sample=" + (out-1) + ":end_sample=" + (out+1) + ",asetnsamples=n=2:p=0";
    assert.equal(measure(split, trim, "Overall.Peak_level")[0].level, -Infinity);
  }
}));


test("merging measured support preserves unobserved gaps and does not duplicate a transient", () => temporary(async dir => {
  const path = fixture(dir, "marker", "if(eq(n\\,12345)\\,0.5\\,0)");
  const request = { path, digest: await fileHash(path), channels: 1, origin: 500, cacheDir: dir, kind: "transient" as const };
  const a = await prepareAudio({ ...request, start: 0, end: 19000 });
  const b = await prepareAudio({ ...request, start: 8011, end: 24000 });
  const c = await prepareAudio({ ...request, start: 48000, end: 145000 });
  const merged = mergeAudioEvidence([b, c, a, c]);
  assert.deepEqual(merged.validIntervals, [[500, 24000], [48000, 96500]]);
  assert.deepEqual(merged.transients.map(t => t.sample), [12845]);
  assert.deepEqual(mergeAudioEvidence([c,b,a]), merged);
  assert.deepEqual(mergeAudioEvidence([a,a]), a);
  assert.deepEqual(mergeAudioEvidence([merged, a, c]), merged);
  const pair = mergeAudioEvidence([a,b]), extended = mergeAudioEvidence([pair,c]);
  assert.deepEqual(mergeAudioEvidence([extended, pair, b, c]), extended);
  assert.deepEqual(merged.pauses, []);
  assert.throws(() => mergeAudioEvidence([]), { code: "audio_empty" });
  const speech = await prepareAudio({ ...request, kind: "speech", start: 48000, end: 96500 });
  assert.throws(() => mergeAudioEvidence([a, speech]), { code: "evidence_incompatible" });
}));

test("AAC priming, stream lag and range cuts never displace or duplicate an onset", () => temporary(async dir => {
  const path = join(dir, "primed.m4a");
  ffmpeg("-f", "lavfi", "-i", "aevalsrc=if(eq(n\\,12345)\\,0.5\\,0):s=48000:d=2", "-c:a", "aac", "-b:a", "192k", path);
  const probe = execFileSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-read_intervals",
    "%+#1", "-show_packets", "-of", "json", path], { encoding: "utf8", windowsHide: true });
  const packet = JSON.parse(probe).packets[0];
  assert(packet.pts < 0 && packet.side_data_list[0].skip_samples === -packet.pts);
  const request = { path, digest: await fileHash(path), channels: 1, origin: 500, cacheDir: dir, kind: "transient" as const };
  const actual = peakSample(path, 12345) + request.origin;
  const full = await prepareAudio({ ...request, start: 0, end: 100000 });
  const partial = await prepareAudio({ ...request, start: 10001, end: 16001 });
  const exact = await prepareAudio({ ...request, start: actual, end: actual + 1 });
  const before = await prepareAudio({ ...request, start: 0, end: actual });
  const after = await prepareAudio({ ...request, start: actual + 1, end: 16001 });
  assert.deepEqual(full.validIntervals, [[500, 96500]]);
  assert.deepEqual(full.transients.map(t => t.sample), [actual]);
  assert.deepEqual(partial.transients, full.transients);
  assert.deepEqual(exact.transients, full.transients);
  assert.deepEqual(before.transients, [], "An isolated codec precursor must not be accepted as the attack");
  assert.deepEqual(after.transients, [], "An isolated decay must not be accepted as the attack");

  // The exact copy submitted for transcription must carry the same offset.
  const session = await AudioSession.open(dir);
  try {
    const decoded = await session.decode(request);
    const start = actual - 3000, end = actual + 4500;
    const speech = { ...request, start, end, kind: "speech" as const };
    const copy = { pcm: decoded.path, base: decoded.origin, dir: session.dir };
    const mono = await encodeSpeechWindow(speech, copy, [start,end]);
    const count = measure(mono, "asetnsamples=n=2500:p=0", "Overall.Number_of_samples");
    assert.deepEqual(count, [{ sample: 0, level: 2500 }]);
    assert.equal(start + peakSample(mono, 1000) * 3, actual);
    await assert.rejects(encodeSpeechWindow(speech, copy, [start - 1,end]), { code: "speech_window" });
    await assert.rejects(encodeSpeechWindow(speech, copy, [start,end + 1]), { code: "speech_window" });
  } finally { await session.close(); }
}));
