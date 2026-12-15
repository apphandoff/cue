// v0.2 end-to-end proof (Plan Part V): build the 15 s reel through cue tools only, lint every 300 ms (+ last frames),
// render the filmstrip, export 1080×1920@30 on the GPU workers, and verify the file independently with ffprobe.
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { callTool, shutdown } from "../src/tools.js";
import { run } from "../src/media/ffprobe.js";
import { measureLoudness } from "../src/media/audio.js";
import { REPO } from "./proof-project.js";
import { PROOF_TOTAL_MS, buildProof } from "./proof-v02.js";

const ROOT = path.join(REPO, "out", "proof-project");
const MP4 = path.join(REPO, "out", "v0.2-proof.mp4");
const STRIP = path.join(REPO, "out", "v0.2-proof-filmstrip.png");

/* eslint-disable @typescript-eslint/no-explicit-any */
describe("v0.2 end-to-end proof", () => {
  afterAll(async () => { await shutdown(); });

  it("builds, lints, exports ≥15 fps and verifies out/v0.2-proof.mp4 + filmstrip", async () => {
    const built = await buildProof(ROOT);
    expect(built.words).toBeGreaterThan(50); // real (offline) ASR transcript drives the captions
    const read = (await callTool("project_read", { project: ROOT, skip_assets: true })) as any;
    expect(read.total_duration_ms).toBe(PROOF_TOTAL_MS);
    expect(read.problems).toEqual([]);

    // layout lint: every 300 ms of every shot plus its final frame
    const warnings: unknown[] = [];
    for (const s of read.project.shots) {
      const times = [];
      for (let t = 0; t < s.duration_ms; t += 300) times.push(t);
      times.push(s.duration_ms - 1);
      for (const t of times) warnings.push(...((await callTool("measure_frame", { project: ROOT, shot_id: s.id, time_ms: t })) as any).warnings);
    }
    expect(warnings).toEqual([]);

    const strip = (await callTool("render_filmstrip", { project: ROOT, count: 9, output_path: STRIP })) as any;
    expect(strip.warnings).toEqual([]);

    const out = (await callTool("export_video", { project: ROOT, output_path: MP4, quality: "final", codec: "mp4" })) as any;
    console.log(`[proof] render_fps=${out.render_fps} end_to_end_fps=${out.end_to_end_fps} workers=${out.workers} loudness=${JSON.stringify(out.verify.loudness)}`);
    expect(out.render_fps).toBeGreaterThanOrEqual(15);
    expect(out.verify.ok).toBe(true);

    const probe = JSON.parse((await run("ffprobe", ["-v", "error", "-count_packets", "-show_streams", "-show_format", "-of", "json", MP4])).stdout.toString());
    const v = probe.streams.find((s: any) => s.codec_type === "video");
    const a = probe.streams.find((s: any) => s.codec_type === "audio");
    expect([v.width, v.height, v.codec_name, v.pix_fmt, v.r_frame_rate, v.color_range, v.color_primaries]).toEqual([1080, 1920, "h264", "yuv420p", "30/1", "tv", "bt709"]);
    expect(Number(v.nb_read_packets)).toBe(450);
    expect(a.codec_name).toBe("aac");
    expect(Math.abs(Number(probe.format.duration) * 1000 - PROOF_TOTAL_MS)).toBeLessThanOrEqual(34);
    const l = await measureLoudness(MP4);
    expect(Math.abs(l.lufs + 14)).toBeLessThanOrEqual(1);
    expect(l.true_peak_db).toBeLessThanOrEqual(-1);
    fs.writeFileSync(path.join(REPO, "out", "v0.2-proof.json"), JSON.stringify({ render_fps: out.render_fps, end_to_end_fps: out.end_to_end_fps, workers: out.workers,
      lint_frames: warnings.length, video: { codec: v.codec_name, w: v.width, h: v.height, pix_fmt: v.pix_fmt, fps: v.r_frame_rate, range: v.color_range, frames: Number(v.nb_read_packets) },
      audio: { codec: a.codec_name, rate: a.sample_rate, channels: a.channels }, duration_s: Number(probe.format.duration), size_bytes: Number(probe.format.size), loudness: l }, null, 2));
    expect(fs.statSync(STRIP).size).toBeGreaterThan(100_000);
  }, 30 * 60_000);
});
