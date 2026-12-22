// FFmpeg DSP rack: every audio effect + automation lane + sidechain renders through one filter graph and masters to -14 LUFS.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyOps } from "../src/ops.js";
import { ProjectSchema, type Project } from "../src/schema.js";
import { collectAudio, delayMs, measureLoudness, mixAudio, pwlExpr, reverbIr } from "../src/media/audio.js";
import { resampleRamp } from "../src/media/varispeed.js";
import {studioSfx,studioHit,sfxLibrary} from "../src/media/sfx.js";
import { makeOracle } from "../src/oracle.js";
import { probe, run } from "../src/media/ffprobe.js";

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
  it("renders seeded hits, trims, fader/pan lanes, fades, dialogue ducking and a custom true peak ceiling",async()=>{
    const op="audio_and_sfx";
    const src=project.sounds[0].src;
    const {project:p}=await applyOps({...project,sounds:[]},[
      {op,action:"add_track",src,id:"pulse",trim:[125,2125],volume_db:[{t:0,v:-6},{t:6000,v:-2}],
        ducking:{duck_db:-10,attack_ms:60,release_ms:200},pan:[{t:0,v:-.4},{t:3000,v:.4}],
        loop_bed:true,fade_in_out:{in_ms:150,out_ms:400,curve:"exp"}},
      {op,action:"edit",sound_id:"pulse",hard_mute_drop:{at_ms:1200,resume_ms:1540,ramp_ms:22}},
      {op,action:"add_track",src,category:"dialogue",start_ms:2000,trim:[0,1600],pitch_shift:2,
        audio_filter:"telephone_bandpass",compressor:{threshold_db:-22,ratio:3}},
      ...studioSfx.map((sfx,i)=>({op,action:"sfx_place",sfx,variation_seed:i+41,peak_align_ms:540+i*530,
        volume_db:-9,audio_filter:["low_pass","high_pass","reverb_room"][i%3]})),
      {op,action:"sfx_place",src:project.sounds[1].src,volume_db:-12,start_ms:4200},
      {op,action:"loudness_master",target_lufs:-16,true_peak_dbtp:-2},
    ],{root,oracle:makeOracle(root)});
    const mix=await mixAudio(root,p,{codec:"aac",loudnorm:true});
    expect(mix!.inputs.length).toBe(12);
    const l=await measureLoudness(mix!.path);
    expect(Math.abs(l.lufs+16)).toBeLessThanOrEqual(1);
    expect(l.true_peak_db).toBeLessThanOrEqual(-2);
    const a=studioHit(root,"camera_shutter",41);
    expect(a).toBe(p.sounds[2].src);
    const file=path.join(root,a);
    const {stdout}=await run("ffprobe",["-v","error","-show_entries","stream=codec_name,sample_rate,duration","-of","json",file]);
    const [stream]=JSON.parse(stdout.toString()).streams;
    expect(await probe(file)).toMatchObject({audio_sample_rate:Number(stream.sample_rate),audio_codec:stream.codec_name,
      duration_ms:Math.round(Number(stream.duration)*1000)});
    expect(fs.readFileSync(path.join(root,a)).equals(fs.readFileSync(path.join(root,studioHit(root,"camera_shutter",42))))).toBe(false);
  },60_000);

  it("drops the bed to -70 dB on the requested sample and releases without a click",async()=>{
    const {project:p}=await applyOps({...project,sounds:[]},[
      {op:"audio_and_sfx",action:"add_track",src:project.sounds[0].src,loop_bed:true,hard_mute_drop:{at_ms:733,resume_ms:1400,ramp_ms:20}},
    ],{root,oracle:makeOracle(root)});
    const rms=async()=>{
      const mix=(await mixAudio(root,p,{codec:"pcm"}))!;
      const {stdout}=await run("ffmpeg",["-v","error","-i",mix.path,"-ac","1","-f","f32le","-"]);
      const pcm=new Float32Array(stdout.buffer.slice(stdout.byteOffset,stdout.byteOffset+stdout.byteLength));
      return (t:number)=>Math.sqrt(pcm.slice(t*48,(t+1)*48).reduce((sum,x)=>sum+x*x,0)/48);
    };
    const wet=await rms();delete p.sounds[0].hard_mute_drop;
    const dry=await rms();
    expect(wet(730)/dry(730)).toBeCloseTo(1,2);
    expect(wet(743)/dry(743)).toBeCloseTo(.48,1);
    expect(wet(753)/dry(753)).toBeLessThan(.001);
    expect(wet(1420)/dry(1420)).toBeCloseTo(1,2);
  },30_000);
  it("preserves sample continuity through rate changes and reversals",()=>{
    const data=new Float32Array(2*48000).fill(.35);
    const out=resampleRamp(data,0,[{duration:500,from:0,to:250},{duration:375,from:250,to:1000},{duration:125,from:1000,to:875}]);
    expect(out.length).toBe(96000);
    expect(out.every(v=>Math.abs(v-.35)<.0001)).toBe(true);
  });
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
