// FFmpeg DSP rack: every audio effect + automation lane + sidechain renders through one filter graph and masters to -14 LUFS.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyOps } from "../src/ops.js";
import { ProjectSchema, type Project } from "../src/schema.js";
import { collectAudio, delayMs, measureLoudness, mixAudio, pwlExpr, reverbIr } from "../src/media/audio.js";
import { sfxLibrary } from "../src/media/sfx.js";
import { makeOracle } from "../src/oracle.js";
import { probe } from "../src/media/ffprobe.js";

let root = "";
let project: Project;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cue-audio-"));
  const lib = await sfxLibrary(root);
  const src = (n: string) => lib.find((s) => s.name === n)!.src;
  const p0 = ProjectSchema.parse({ version: "0.2", stage: { width: 1080, height: 1920, fps: 30, background: "#000" }, shots: [] });
  const r = await applyOps(p0, [
    { op: "add_shot", ref: "a", duration_ms: 3000 },
    { op: "add_shot", ref: "b", duration_ms: 3000 },
    { op: "add_sound", ref: "bed", src: src("bed_pulse_120"), start_ms: 0, volume: 0.8, loop: true, category: "music", fade_out_ms: 800 },
    { op: "add_sound", ref: "kick", src: src("impact_punch"), start_ms: 0, volume: 1, category: "impact" },
    { op: "add_sound", ref: "ws", src: src("whoosh_fast"), anchor_shot_id: "$b", anchor_offset_ms: 0, align: "peak", volume: 0.7 },
    { op: "add_sound", ref: "ui", src: src("ui_confirm"), start_ms: 1500, volume: 0.5, pan: 0.4 },
    { op: "set_audio_effects", sound_id: "$bed", eq: [{ type: "lowshelf", freq: 110, gain_db: 2 }, { type: "peak", freq: 2500, gain_db: -2, q: 1.2 }, { type: "highpass", freq: 30 }],
      compressor: { threshold_db: -24, ratio: 6, attack_ms: 5, release_ms: 180, sidechain_asset_id: "$kick" },
      reverb: { space: "plate", mix: 0.12, decay: 0.8 }, delay: { bpm: 120, note: "1/8.", feedback: 0.35, mix: 0.12, ping_pong: true }, distortion: { mode: "tape", drive: 0.2, mix: 0.5 } },
    { op: "automate_audio", sound_id: "$bed", lane: "filterLowpass", keys: [{ t: 3500, v: 20000 }, { t: 6000, v: 600, ease: "ease-in" }] },
    { op: "automate_audio", sound_id: "$bed", lane: "reverbMix", keys: [{ t: 4000, v: 0.1 }, { t: 6000, v: 0.5 }] },
    { op: "automate_audio", sound_id: "$ui", lane: "pan", keys: [{ t: 0, v: -0.6 }, { t: 1000, v: 0.6 }] },
    { op: "set_audio_effects", sound_id: "$ws", filter: 0.3, reverb: { space: "hall", mix: 0.2 } },
    { op: "set_audio_effects", sound_id: "$ui", voice: { preset: "broadcast", amount: 0.5 } },
  ], { oracle: makeOracle(root) });
  project = r.project;
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("audio engine", () => {
  it("helpers: tempo-synced delay, piecewise expressions, cached IRs", () => {
    expect(delayMs({ bpm: 120, note: "1/8.", feedback: 0.3, mix: 0.2 } as never)).toBeCloseTo(375, 6);
    expect(delayMs({ bpm: 90, note: "1/4t", feedback: 0.3, mix: 0.2 } as never)).toBeCloseTo(444.444, 2);
    expect(pwlExpr([[0, 1], [1, 0]])).toContain("lt(t,1.0000)");
    const ir = reverbIr(root, "hall", 1, 20);
    expect(reverbIr(root, "hall", 1, 20)).toBe(ir);
    expect(fs.statSync(ir).size).toBeGreaterThan(48000 * 4);
  });

  it("collects sounds on the global timeline (anchors resolved, peaks aligned)", async () => {
    const inputs = await collectAudio(root, project);
    expect(inputs).toHaveLength(4);
    const ws = inputs.find((i) => i.label.startsWith("sound:") && i.id === project.sounds[2].id)!;
    expect(ws.global_start_ms).toBeLessThan(3000); // peak-aligned: starts before the cut so its peak lands on it
    expect(inputs.find((i) => i.loop)!.out_duration_ms).toBe(6000);
  });

  it("renders the full rack (EQ, sidechain, tape, ping-pong delay, plate reverb, cutoff + mix automation, pan) and masters to -14 LUFS", async () => {
    const out = path.join(root, "mix.wav");
    const r = await mixAudio(root, project, { loudnorm: true, out, codec: "pcm" });
    expect(r).not.toBeNull();
    expect(r!.filter).toMatch(/sidechaincompress/);
    expect(r!.filter).toMatch(/asendcmd/);
    expect(r!.filter).toMatch(/afir/);
    expect(r!.filter).toMatch(/asoftclip=type=tanh/);
    expect(r!.filter).toMatch(/channelsplit/);
    const info = await probe(out);
    expect(info.duration_ms).toBeGreaterThan(5900);
    expect(info.duration_ms).toBeLessThan(6100);
    const l = await measureLoudness(out);
    expect(l.lufs).toBeGreaterThan(-15.5);
    expect(l.lufs).toBeLessThan(-12.5);
    expect(l.true_peak_db).toBeLessThan(-0.5);
  }, 60_000);
});
