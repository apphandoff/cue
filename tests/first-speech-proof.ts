import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { prepareAudio, HZ, type Window } from "../src/sound/index.js";
import { fileHash } from "../src/sound/io.js";

const root = resolve(process.argv[2] ?? ".");
const path = join(root, "_test", "sample video to edit (3).mp4");
const dir = join(root, "_test", "runs", "first-speech");
const cacheDir = join(dir, "cache");
await mkdir(dir, { recursive: true });
const digest = await fileHash(path);
const allowRemote = process.argv.includes("--submit");
const profile = { path, digest, origin: 0, stream: 1, channels: 2, cacheDir, language: "en" };
const logs = [];
for (const [name, start, end] of [["desk", 144000, 480000], ["film", 139200, 715200]] as const) {
  const request = { ...profile, start, end, kind: "speech" as const, provider: "groq" as const };
  const data = await prepareAudio({ ...request, allowRemote });
  const replay = await prepareAudio({ ...request, allowRemote: false, prior: data });
  assert.deepEqual(replay, data, "Offline reopening changed observed evidence");
  const receipts = data.metadata.receipts as { key: string; send: Window; own: Window }[];
  assert.equal(receipts.length, 1);
  const receipt = receipts[0];
  assert.deepEqual(receipt.send, [start, end]);
  assert.deepEqual(receipt.own, receipt.send);
  const saved = JSON.parse(await readFile(join(cacheDir, "receipts", "groq", receipt.key + ".json"), "utf8"));
  assert.equal(saved.response.words.length, data.tokens.length);
  assert.equal(saved.response.duration * HZ, end - start);
  assert(data.tokens.length > 0);
  for (const [i, observed] of data.tokens.entries()) {
    const word = saved.response.words[i];
    assert.equal(observed.original, word.word.trim());
    assert.equal(observed.startSample, start + Math.round(word.start * HZ));
    assert.equal(observed.endSample, Math.min(end, start + Math.round(word.end * HZ)));
    assert.equal(observed.sourcePTS, observed.startSample);
    assert(observed.peakSample == null || (observed.peakSample >= observed.startSample && observed.peakSample < observed.endSample));
    assert.equal(observed.evidenceDigest, data.digest);
  }
  const transients = await prepareAudio({ ...profile, start, end, kind: "transient" });
  assert(transients.transients.every(event => start <= event.sample && event.sample < end));
  const stats = execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-i", path, "-vn", "-af",
    "atrim=start_sample=" + start + ":end_sample=" + end +
    ",asetnsamples=n=" + (end - start) + ":p=0,astats=metadata=1:reset=1:measure_perchannel=none:" +
    "measure_overall=Peak_level+RMS_level+Number_of_samples,ametadata=mode=print:file=-", "-f", "null", "-"],
    { encoding: "utf8", windowsHide: true });
  assert(stats.includes("Number_of_samples=" + (end - start) + "."));
  assert(stats.includes("pts:" + start + " "));
  const peak = Number(/Peak_level=([-0-9.]+)/.exec(stats)?.[1]);
  assert(Math.abs(peak - 20 * Math.log10(Number(data.metadata.peak))) < .00001);
  const save = (suffix: string, value: unknown) =>
    writeFile(join(dir, name + "-" + suffix + ".json"), JSON.stringify(value, null, 2) + "\n");
  await save("speech", data);
  await save("onsets", transients);
  await writeFile(join(dir, name + "-interval.txt"), stats);
  logs.push({ name, start, end, evidence: data.digest, receipt: receipt.key, words: data.tokens.length,
    transients: transients.transients.length, pauses: data.pauses, peak, offline: replay.digest === data.digest });
}
await writeFile(join(dir, "verified.json"), JSON.stringify({ digest, logs }, null, 2) + "\n");
console.log(logs);
