// End-to-end proof: the full agent workflow on real footage → out/v0.1-proof.mp4 + out/v0.1-proof-filmstrip.png.
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { callTool, shutdown } from "../src/tools.js";
import { run } from "../src/media/ffprobe.js";
import { REPO, TALK, TALK_DUR, captionWords, prepareAssets, proofOps } from "./proof-project.js";

const ROOT = path.join(REPO, "out", "proof-project");
const MP4 = path.join(REPO, "out", "v0.1-proof.mp4");
const STRIP = path.join(REPO, "out", "v0.1-proof-filmstrip.png");
const WAVE = path.join(REPO, "out", "v0.1-proof-waveform.png");
const LONG = 15 * 60_000;

/* eslint-disable @typescript-eslint/no-explicit-any */
describe("v0.1 end-to-end proof", () => {
  afterAll(async () => { await shutdown(); });

  it("runs project_init → media_hear → edit_apply → measure_frame → render_filmstrip → render_waveform → export_mp4", async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    const init = (await callTool("project_init", { path: ROOT })) as any;
    expect(init.project.stage).toEqual({ width: 1080, height: 1920, fps: 30, background: "#0B0D12" });
    expect(fs.existsSync(path.join(ROOT, ".cue", "history"))).toBe(true);
    await prepareAssets(ROOT);

    // hear the talking-head clip: pauses + beats always; words only when an ASR backend exists
    const heard = (await callTool("media_hear", { file: TALK, project: ROOT })) as any;
    expect(heard.has_audio).toBe(true);
    expect(heard.pauses.length).toBeGreaterThan(3);
    expect(heard.beats_ms.length).toBeGreaterThan(10);
    const words = captionWords(heard.voiced, TALK_DUR);
    expect(words.length).toBeGreaterThanOrEqual(12);

    const edit = (await callTool("edit_apply", { ops: proofOps(words), project: ROOT })) as any;
    expect(edit.applied).toBe(proofOps(words).length);
    expect(edit.modified_shots).toEqual(["hook", "talk", "split", "outro"]);
    expect(edit.warnings).toEqual([]);

    const read = (await callTool("project_read", { project: ROOT })) as any;
    expect(read.total_duration_ms).toBe(11000);
    expect(read.shot_offsets).toEqual([
      { id: "hook", start_ms: 0, end_ms: 2400 },
      { id: "talk", start_ms: 2000, end_ms: 7350 },
      { id: "split", start_ms: 7000, end_ms: 9800 },
      { id: "outro", start_ms: 9500, end_ms: 11000 },
    ]);
    expect(read.problems).toEqual([]);

    // layout lint across each shot (start, every 400 ms, end): must be clean
    const warnings: unknown[] = [];
    for (const s of read.project.shots) {
      for (let t = 0; t < s.duration_ms; t += 400) {
        const m = (await callTool("measure_frame", { shot_id: s.id, time_ms: t, project: ROOT })) as any;
        warnings.push(...m.warnings);
      }
      const last = (await callTool("measure_frame", { shot_id: s.id, time_ms: s.duration_ms - 1, project: ROOT })) as any;
      warnings.push(...last.warnings);
    }
    expect(warnings).toEqual([]);

    // pure-math readouts used by agents
    const pose = (await callTool("explain_pose", { shot_id: "split", item_id: "split_arrow", time_ms: 1250, project: ROOT })) as any;
    expect(pose.lanes.draw_progress.blocks[0]).toMatchObject({ id: "arrow_draw", status: "active" });
    const sync = (await callTool("check_sync", { shot_id: "talk", project: ROOT })) as any;
    expect(sync.visual_beats.length).toBeGreaterThan(3);
    expect(sync.word_onsets_ms.length).toBeGreaterThan(0);

    const strip = (await callTool("render_filmstrip", { count: 9, output_path: STRIP, project: ROOT })) as any;
    expect(strip.times_ms.length).toBe(9);
    expect(strip.warnings).toEqual([]);
    const wave = (await callTool("render_waveform", { output_path: WAVE, project: ROOT })) as any;
    expect(wave.has_audio).toBe(true);
    expect(wave.markers.filter((m: any) => m.label.startsWith("cut")).length).toBe(4);

    const out = (await callTool("export_mp4", { output_path: MP4, quality: "final", project: ROOT })) as any;
    expect(out).toMatchObject({ width: 1080, height: 1920, fps: 30, has_audio: true });
    expect(Math.abs(out.duration_ms - 11000)).toBeLessThanOrEqual(34);

    // independent ffprobe check of the file on disk
    const probe = JSON.parse((await run("ffprobe", ["-v", "error", "-count_packets", "-show_streams", "-show_format", "-of", "json", MP4])).stdout.toString());
    const v = probe.streams.find((s: any) => s.codec_type === "video");
    const a = probe.streams.find((s: any) => s.codec_type === "audio");
    expect([v.width, v.height, v.codec_name, v.pix_fmt, v.r_frame_rate]).toEqual([1080, 1920, "h264", "yuv420p", "30/1"]);
    expect(Number(v.nb_read_packets)).toBe(330);
    expect(a?.codec_name).toBe("aac");
    expect(Math.abs(Number(probe.format.duration) * 1000 - 11000)).toBeLessThanOrEqual(34);
    // audio is not silent
    const vol = (await run("ffmpeg", ["-v", "info", "-i", MP4, "-map", "0:a", "-af", "volumedetect", "-f", "null", "-"], { allowFail: true })).stderr;
    const mean = Number(/mean_volume: (-?[\d.]+) dB/.exec(vol)?.[1]);
    expect(mean).toBeGreaterThan(-40);
  }, LONG);
});
