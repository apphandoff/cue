import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, open, rm, stat, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyWav } from "../src/delivery/wav.js";
import { mixAudio } from "../src/sound/index.js";

async function temporary(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "cue wav delivery "));
  try { await fn(dir); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

function exportWav(dir: string, signal: string, frames: number, options: string[] = [], rate = 48000) {
  const file = join(dir, "candidate.temp");
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "aevalsrc=" + signal + ":s=" + rate,
    "-af", "atrim=end_sample=" + frames, "-c:a", "pcm_f32le", ...options, "-f", "wav", file], { windowsHide: true });
  return file;
}

const invalid = { code: "delivery_invalid", status: 4 };

test("verify actual float WAV delivery, including a partial last block and zero origin", () => temporary(async dir => {
  const source = exportWav(dir, ".5*sin(2*PI*200*t)|.25*sin(2*PI*400*t)", 48000);
  const file = join(dir, "working.tmp");
  const mix = await mixAudio([{ path: source, channels: 2, id: "talk", sourceStart: 0, sourceEnd: 48000,
    outStart: 0, outEnd: 48000 }], { start: 123, end: 45768, out: file });
  const report = await verifyWav(file, mix.samples);
  assert.equal(report.codec, "pcm_f32le");
  assert.equal(report.container, "RIFF");
  assert.equal(report.sampleRate, 48000);
  assert.equal(report.channels, 2);
  assert.equal(report.firstPTS, 0);
  assert.equal(report.decoded, 45645);
  assert.equal(report.endSample, 45645);
  assert(report.blocks > 1);
  assert.deepEqual(report.duration, [3043, 3200]);
  assert.equal(report.silent, false);
  assert(Math.abs(report.peakDbfs! - 20 * Math.log10(mix.peak)) < .00001);
  assert(report.truePeakDbfs != null && report.truePeakDbfs < 0);
  assert(report.integratedLufs != null && report.integratedLufs < 0);
  assert.equal(report.clipped, mix.clipped);
  assert.deepEqual(report.anomalies, { nan: 0, infinite: 0, denormals: 0, overFullScale: false });
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
  await assert.rejects(verifyWav(file, mix.samples - 1), invalid);
  await assert.rejects(verifyWav(file, mix.samples + 1), invalid);
  await assert.rejects(verifyWav(file, 0), { code: "sample_range" });
  await assert.rejects(verifyWav(file, mix.samples, AbortSignal.abort()), { code: "cancelled", status: 130 });
}));

test("one-sample RIFF and RF64 silence stays silent and JSON-safe", () => temporary(async dir => {
  for (const rf64 of ["always", "never"]) {
    const report = await verifyWav(exportWav(dir, "0|0", 1, ["-rf64", rf64]), 1);
    assert.equal(report.container, rf64 === "always" ? "RF64" : "RIFF");
    assert.equal(report.silent, true);
    assert.equal(report.peakDbfs, null);
    assert.equal(report.rmsDbfs, null);
    assert.equal(report.integratedLufs, null);
    assert.deepEqual(report.duration, [1, 48000]);
    assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
  }
}));

test("decoded anomalies reject nonfinite PCM and count over-full-scale channel samples", () => temporary(async dir => {
  const tiny = await verifyWav(exportWav(dir, "1e-40|1e-40", 1001), 1001);
  assert.equal(tiny.anomalies.denormals, 2002);
  assert.equal(tiny.silent, false);
  const hot = await verifyWav(exportWav(dir, "1.0000001192|if(eq(n\\,1234)\\,-1.001\\,0)", 65539), 65539);
  assert(hot.peakDbfs! > 0);
  assert.equal(hot.clipped, 65540);
  assert.equal(hot.anomalies.overFullScale, true);
  for (const expression of ["0/0", "1/0"]) {
    const path = exportWav(dir, "if(eq(n\\,123)\\," + expression + "\\,0.1)|0.1", 65539);
    await assert.rejects(verifyWav(path, 65539), { ...invalid, message: /nonfinite/ });
  }
}));

test("wrong format, stale fact, truncated payload and false RIFF size fail before publication", () => temporary(async dir => {
  const n = 1601;
  await assert.rejects(verifyWav(exportWav(dir, "0", n), n), invalid);
  await assert.rejects(verifyWav(exportWav(dir, "0|0", n, [], 44100), n), invalid);
  await assert.rejects(verifyWav(exportWav(dir, "0|0", n, ["-c:a", "pcm_s16le"]), n), invalid);
  const file = exportWav(dir, "0|0", n);
  const bad = join(dir, "damaged.wav");
  await copyFile(file, bad);
  const bytes = (await stat(bad)).size;
  await truncate(bad, bytes - 1);
  await assert.rejects(verifyWav(bad, n), invalid);
  for (const field of ["size", "fact", "data"]) {
    await copyFile(file, bad);
    const fd = await open(bad, "r+");
    try {
      // Locate metadata without reading any PCM.
      let offset = 4;
      if (field !== "size") {
        for (let at = 12; at < bytes;) {
          const chunk = Buffer.alloc(8);
          await fd.read(chunk, 0, 8, at);
          if (chunk.toString("latin1", 0, 4) === field) { offset = at + (field === "fact" ? 8 : 4); break; }
          at += 8 + chunk.readUInt32LE(4) + chunk.readUInt32LE(4) % 2;
        }
        assert(offset > 4);
      }
      const wrong = Buffer.alloc(4);
      wrong.writeUInt32LE(field === "size" ? bytes : field === "fact" ? n + 1 : 8 * n + 1);
      await fd.write(wrong, 0, wrong.length, offset);
    } finally { await fd.close(); }
    await assert.rejects(verifyWav(bad, n), invalid);
  }
}));
