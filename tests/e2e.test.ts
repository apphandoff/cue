// v0.2 end-to-end proof (Plan Part V): build the 15 s reel through cue tools only, lint every frame (+ last frames),
// render the filmstrip, export 1080×1920@30 on the GPU workers, and verify the file independently with ffprobe.
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { callTool, shutdown } from "../src/tools.js";
import { run } from "../src/media/ffprobe.js";
import { measureLoudness } from "../src/media/audio.js";
import { REPO } from "./proof-project.js";
import type { Item } from "../src/schema.js";
import { DEPTH_SLUG, PROOF_TOTAL_MS, buildProof } from "./proof-v02.js";

const ROOT = path.join(REPO, "out", "proof-project");
const MP4 = path.join(REPO, "out", "v0.2-proof.mp4");
const STRIP = path.join(REPO, "out", "v0.2-proof-filmstrip.png");

const PEAKS = [
  { name: "hero", shot_id: "hook", time_ms: 1967 },
  { name: "impulse", shot_id: "hit", time_ms: 2867 },
  { name: "fan", shot_id: "fan", time_ms: 1667 },
  { name: "closer", shot_id: "close", time_ms: 3200 },
];

async function verifyBlueprint() {
  const blueprint = JSON.parse(fs.readFileSync(path.join(ROOT, "blueprints", DEPTH_SLUG + ".json"), "utf8"));
  expect(blueprint.slots.map((s: { name: string; type: string }) => [s.name, s.type])).toEqual([
    ["footage", "footage"], ["matte", "footage"], ["headline", "text"], ["accent_text", "text"], ["accent_color", "color"],
  ]);
  // Instantiate via the public editor in a transaction. The additional shot must never enter the master.
  const draft = await callTool("run_script", {
    project: ROOT, dry_run: true, args: { slug: DEPTH_SLUG, slots: { headline: "IDEAS", accent_text: "stay", accent_color: "#6ee5b9" } },
    code: `async api => {
      const { refs } = await api.apply([{ op: "apply_blueprint", ref: "copy", ...api.args }]);
      return api.shot(refs.copy).items[0].children;
    }`,
  }) as { committed: boolean; value: Item[] };
  expect(draft.committed).toBe(false);
  const subject = draft.value.find((item) => item.matte);
  const matte = draft.value.find((item) => item.id === subject?.matte?.source_id);
  expect(subject).toMatchObject({ type: "video", audio: { muted: true }, matte: { mode: "luma" }, pieces: [{ src_in_ms: 1560, src_out_ms: 4440, speed: 0.96 }] });
  expect(matte).toMatchObject({ type: "video", audio: { muted: true }, src: blueprint.slots[1].default, pieces: [{ src_in_ms: 0, src_out_ms: 3000 }] });
  expect(draft.value).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "text", content: "IDEAS" }),
    expect.objectContaining({ type: "text", content: "stay", color: "#6ee5b9" }),
    expect.objectContaining({ type: "path", stroke: expect.objectContaining({ color: "#6ee5b9" }) }),
  ]));
}

/* eslint-disable @typescript-eslint/no-explicit-any */
describe("v0.2 end-to-end proof", () => {
  afterAll(async () => { await shutdown(); });

  it("builds, lints, exports ≥15 fps and verifies out/v0.2-proof.mp4 + filmstrip", async () => {
    const built = await buildProof(ROOT);
    console.log(`[proof] matte_preparation=${JSON.stringify(built.mattePrep)}`);
    expect(built.words).toBeGreaterThan(50); // real (offline) ASR transcript drives the captions
    expect(built.asr).toBe("local");
    expect(built.model).toBe("whisper-tiny.en-q4_0-24s");
    await verifyBlueprint();
    const read = (await callTool("project_read", { project: ROOT, skip_assets: true })) as any;
    expect(read.total_duration_ms).toBe(PROOF_TOTAL_MS);
    expect(read.problems).toEqual([]);

    // Every output frame, plus the original final-millisecond checks on every shot.
    const warnings: unknown[] = [];
    let measured = 0;
    for (const s of read.project.shots) {
      const times = Array.from({ length: Math.round(s.duration_ms * 30 / 1000) }, (_, i) => Math.round(i * 1000 / 30));
      times.push(s.duration_ms - 1);
      for (const t of times) {
        warnings.push(...((await callTool("measure_frame", { project: ROOT, shot_id: s.id, time_ms: t })) as any).warnings);
        measured++;
      }
    }
    expect(measured).toBe(450 + read.project.shots.length);
    expect(warnings).toEqual([]);

    for (const { name, shot_id, time_ms } of PEAKS) {
      const output_path = path.join(REPO, "out", "v0.2-proof-" + name + ".png");
      const still = await callTool("render_stills", { project: ROOT, shot_id, time_ms, output_path }) as any;
      expect(still.warnings).toEqual([]);
      expect([still.width, still.height]).toEqual([1080, 1920]);
      expect(fs.statSync(output_path).size).toBeGreaterThan(100_000);
    }

    const strip = (await callTool("render_filmstrip", { project: ROOT, count: 9, output_path: STRIP })) as any;
    expect(strip.count).toBe(9);
    expect(strip.warnings).toEqual([]);
    console.log(`[proof] ${measured} measurements, ${warnings.length} warnings, exporting ${MP4}`);

    const out = (await callTool("export_video", { project: ROOT, output_path: MP4, quality: "final", codec: "mp4", refresh_cache: true })) as any;
    console.log(`[proof] render_fps=${out.render_fps} end_to_end_fps=${out.end_to_end_fps} workers=${out.workers} encoder=${out.encoder} loudness=${JSON.stringify(out.verify.loudness)}`);
    expect(out.render_fps).toBeGreaterThanOrEqual(15);
    expect(out.verify.ok).toBe(true);

    const probe = JSON.parse((await run("ffprobe", ["-v", "error", "-count_packets", "-count_frames", "-show_streams", "-show_format", "-of", "json", MP4])).stdout.toString());
    const v = probe.streams.find((s: any) => s.codec_type === "video");
    const a = probe.streams.find((s: any) => s.codec_type === "audio");
    expect([v.width, v.height, v.codec_name, v.pix_fmt, v.r_frame_rate, v.color_range, v.color_primaries]).toEqual([1080, 1920, "h264", "yuv420p", "30/1", "tv", "bt709"]);
    expect(Number(v.nb_read_packets)).toBe(450);
    expect(Number(v.nb_read_frames)).toBe(450);
    expect([v.avg_frame_rate, v.color_space, v.color_transfer]).toEqual(["30/1", "bt709", "bt709"]);
    expect(a.codec_name).toBe("aac");
    expect(Number(v.duration) * 1000).toBe(PROOF_TOTAL_MS);
    expect(Number(probe.format.duration) * 1000).toBe(PROOF_TOTAL_MS);
    const l = await measureLoudness(MP4);
    expect(Math.abs(l.lufs + 14)).toBeLessThanOrEqual(1);
    expect(l.true_peak_db).toBeLessThanOrEqual(-1);
    fs.writeFileSync(path.join(REPO, "out", "v0.2-proof.json"), JSON.stringify({ render_fps: out.render_fps, end_to_end_fps: out.end_to_end_fps, workers: out.workers,
      encoder: out.encoder, asr: { provider: built.asr, model: built.model, words: built.words },
      matte_preparation: built.mattePrep, lint_frames: measured, measure_frame_warnings: warnings.length, stills: PEAKS,
      video: { codec: v.codec_name, w: v.width, h: v.height, pix_fmt: v.pix_fmt, fps: v.r_frame_rate, range: v.color_range, color_space: v.color_space, frames: Number(v.nb_read_frames) },
      audio: { codec: a.codec_name, rate: a.sample_rate, channels: a.channels }, duration_s: Number(probe.format.duration), size_bytes: Number(probe.format.size), loudness: l }, null, 2));
    expect(fs.statSync(STRIP).size).toBeGreaterThan(100_000);
  }, 30 * 60_000);
});
