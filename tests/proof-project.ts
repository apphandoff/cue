// Builds the v0.1 proof project: 4 shots, every element type, lanes + camera + transitions + ducked music.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../src/media/ffprobe.js";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Legacy projects need a local assets tree. A hard link would change the
 * source's ctime both on creation and on teardown, invalidating every open
 * project that uses the same media. Prefer a symlink, then a private clone. */
export function linkAsset(src: string, dst: string): void {
  if (fs.existsSync(dst)) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try { fs.symlinkSync(src, dst); }
  catch { fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL); }
}
export const TALK = "assets/test-onto/IBl0wFSfAHpIyb7P.mp4"; // 1920×1080 25fps talking head, AAC
export const CAFE = "assets/test-onto/Man_working_in_coffee_shop_c2b7a449.mp4"; // 1280×720 24fps, audio
export const STUDIO = "assets/test-onto/clip (2).mp4"; // 1280×720 30fps, no audio
export const PODCAST = "assets/test-onto/clip (1).mp4"; // 1080×1920 30fps, no audio
export const TALK_TRIM = 5000;
export const TALK_DUR = 5350;

/** Links the repo's footage into a fresh project dir and generates the music bed + a still image with FFmpeg. */
export async function prepareAssets(root: string): Promise<void> {
  const a = path.join(root, "assets");
  fs.mkdirSync(path.join(a, "test-onto"), { recursive: true });
  for (const f of [TALK, CAFE, STUDIO, PODCAST]) {
    const dst = path.join(root, f);
    linkAsset(path.join(REPO, f), dst);
  }
  const music = path.join(a, "music_bed.m4a");
  if (!fs.existsSync(music)) {
    // 120 bpm synth bed: pitched-down kick every 500 ms + an A-major pad, 16 s, generated (no music asset in repo).
    const expr = "0.55*sin(2*PI*(48+90*exp(-mod(t\\,0.5)*28))*t)*exp(-mod(t\\,0.5)*10)+0.07*(sin(2*PI*220*t)+sin(2*PI*277.18*t)+sin(2*PI*329.63*t))*(0.8+0.2*sin(2*PI*0.25*t))";
    await run("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `aevalsrc=${expr}|${expr}:s=48000:d=16`, "-c:a", "aac", "-b:a", "192k", music]);
  }
  const still = path.join(a, "podcast_still.jpg");
  if (!fs.existsSync(still)) {
    await run("ffmpeg", ["-y", "-v", "error", "-ss", "12", "-i", path.join(REPO, PODCAST), "-frames:v", "1", "-q:v", "2", still]);
  }
}

/** Caption words authored to fit the detected voiced spans (no ASR available). */
export function captionWords(voiced: Array<{ start_ms: number; end_ms: number }>, shotDur: number) {
  const phrases = [["Timed", "to", "real", "speech"], ["voiced", "spans", "from", "media_hear"], ["no", "ASR", "key", "here"], ["so", "no", "transcript"]];
  const spans = voiced
    .map((v) => ({ s: Math.max(0, v.start_ms - TALK_TRIM), e: Math.min(shotDur - 100, v.end_ms - TALK_TRIM) }))
    .filter((v) => v.e - v.s > 400)
    .slice(0, phrases.length);
  const words: Array<{ text: string; start_ms: number; end_ms: number }> = [];
  spans.forEach((sp, i) => {
    const ph = phrases[i];
    const step = (sp.e - sp.s) / ph.length;
    ph.forEach((w, j) => words.push({ text: w, start_ms: Math.round(sp.s + j * step), end_ms: Math.round(sp.s + (j + 1) * step) }));
  });
  return words;
}

export function proofOps(words: Array<{ text: string; start_ms: number; end_ms: number }>): Record<string, unknown>[] {
  const W = 1080;
  return [
    // ── shot 1: hook card ──
    { op: "add_shot", ref: "hook", shot: { id: "hook", duration_ms: 2400, background: "#0B0D12",
      camera: { rest: { x: 0, y: 0, zoom: 1, rotation_deg: 0 }, moves: [{ id: "hook_cam", start_ms: 0, end_ms: 2400, to_zoom: 1.06, ease: "ease-in-out" }] } } },
    { op: "add_item", ref: "glow", shot_id: "$hook", item: { id: "hook_glow", type: "shape", kind: "circle", start_ms: 0, end_ms: 2400, x: 240, y: 560, w: 600, h: 600,
      fill: "#2B4BFF", opacity: 0.35, filters: { blur: 90 } } },
    { op: "add_item", ref: "eyebrow", shot_id: "$hook", item: { id: "hook_eyebrow", type: "text", start_ms: 0, end_ms: 2400, x: 150, y: 620,
      content: "CUE · V0.1 PROOF", size: 34, weight: 700, letter_spacing: 6, color: "#7F8BA3" } },
    { op: "add_item", ref: "title", shot_id: "$hook", item: { id: "hook_title", type: "text", start_ms: 150, end_ms: 2400, x: 150, y: 720, w: 800,
      content: "Cut the\ndead air.", size: 150, weight: 800, line_height: 1.02, color: "#FFFFFF", align: "left",
      animate_by: { unit: "word", stagger_ms: 120, effect: "slide_up", duration_ms: 420, ease: "snap" } } },
    { op: "add_item", ref: "ring", shot_id: "$hook", item: { id: "hook_ring", type: "shape", kind: "ring", start_ms: 700, end_ms: 2400, x: 528, y: 836, w: 292, h: 204,
      stroke_color: "#FFD166", stroke_width: 10, draw_progress: 0 } },
    { op: "add_move", item_id: "$ring", move: { id: "ring_draw", prop: "draw_progress", start_ms: 700, end_ms: 1400, pin: true, to: 1, ease: "snap-out" } },
    { op: "add_item", ref: "pill", shot_id: "$hook", item: { id: "hook_pill", type: "box", start_ms: 900, end_ms: 2400, x: 150, y: 1120, w: 640, h: 88, radius: 44,
      fill: "#1B2030", border_width: 2, border_color: "#36405A", opacity: 0,
      layout: { direction: "row", gap: 14, padding: 24, align: "center", justify: "start" },
      children: [
        { id: "pill_dot", type: "shape", kind: "circle", start_ms: 900, end_ms: 2400, x: 0, y: 0, w: 18, h: 18, fill: "#3DDC97" },
        { id: "pill_text", type: "text", start_ms: 900, end_ms: 2400, x: 0, y: 0, content: "cue v0.1 · deterministic edits", size: 34, weight: 600, color: "#C9D2E3" },
      ] } },
    { op: "add_move", item_id: "$pill", move: { id: "pill_in", prop: "opacity", start_ms: 900, end_ms: 1200, pin: true, to: 1, ease: "ease-out" } },
    { op: "add_move", item_id: "$pill", move: { id: "pill_rise", prop: "y", start_ms: 900, end_ms: 1300, from_delta: 40, to_delta: 0, ease: "overshoot" } },

    // ── shot 2: talking head in a rounded clip box, camera push, captions over ducked music ──
    { op: "add_shot", ref: "talk", shot: { id: "talk", duration_ms: 5350, background: "#0B0D12", transition_in: { type: "crossfade", duration_ms: 400 },
      camera: { rest: { x: 0, y: 0, zoom: 1, rotation_deg: 0 }, moves: [
        { id: "talk_push", start_ms: 0, end_ms: 3500, to_zoom: 1.04, ease: "ease-in-out" },
        { id: "talk_settle", start_ms: 3500, end_ms: 5350, to_zoom: 1.06, ease: "ease-out" } ] } } },
    { op: "add_item", ref: "frame", shot_id: "$talk", item: { id: "talk_frame", type: "box", start_ms: 0, end_ms: 5350, x: 90, y: 360, w: 900, h: 1090, radius: 48, clip_inside: true,
      fill: "#000000", shadow: { x: 0, y: 30, blur: 80, color: "rgba(0,0,0,0.6)" },
      children: [
        { id: "talk_video", type: "video", src: "assets/test-onto/IBl0wFSfAHpIyb7P.mp4", start_ms: 0, end_ms: 5350, x: 0, y: 0, w: 900, h: 1090,
          trim_start_ms: TALK_TRIM, fit: "cover", volume: 1 },
      ] } },
    { op: "add_move", item_id: "$frame", move: { id: "frame_in", prop: "scale", start_ms: 0, end_ms: 500, from_delta: -0.06, to_delta: 0, ease: "snap-out" } },
    { op: "add_item", ref: "kicker", shot_id: "$talk", item: { id: "talk_kicker", type: "text", start_ms: 0, end_ms: 5350, x: 140, y: 255, w: 800,
      spans: [{ text: "Real speech, " }, { text: "real audio.", color: "#FFD166" }], size: 58, weight: 800, color: "#FFFFFF", align: "center",
      animate_by: { unit: "word", stagger_ms: 90, effect: "slide_up", duration_ms: 380 } } },
    { op: "add_item", ref: "caps", shot_id: "$talk", item: { id: "talk_caps", type: "captions", start_ms: 0, end_ms: 5350, x: 170, y: 1490, w: 740, h: 200,
      words, size: 64, weight: 800, color: "#FFFFFF", active_color: "#0B0D12", active_bg: "#FFD166", active_scale: 1.08, max_words_per_line: 3, max_lines: 2 } },

    // ── shot 3: split screen + self-drawing arrow ──
    { op: "add_shot", ref: "split", shot: { id: "split", duration_ms: 2800, background: "#101218", transition_in: { type: "slide_left", duration_ms: 350 } } },
    { op: "add_item", ref: "top", shot_id: "$split", item: { id: "split_top", type: "box", start_ms: 0, end_ms: 2800, x: 60, y: 210, w: 960, h: 670, radius: 36, clip_inside: true, fill: "#000",
      children: [{ id: "cafe_video", type: "video", src: "assets/test-onto/Man_working_in_coffee_shop_c2b7a449.mp4", start_ms: 0, end_ms: 2800, x: 0, y: 0, w: 960, h: 670,
        trim_start_ms: 1500, fit: "cover", volume: 0.35 }] } },
    { op: "add_item", ref: "bottom", shot_id: "$split", item: { id: "split_bottom", type: "box", start_ms: 0, end_ms: 2800, x: 60, y: 910, w: 960, h: 670, radius: 36, clip_inside: true, fill: "#000",
      children: [{ id: "studio_video", type: "video", src: "assets/test-onto/clip (2).mp4", start_ms: 0, end_ms: 2800, x: 0, y: 0, w: 960, h: 670,
        trim_start_ms: 4000, speed: 1.25, fit: "cover", crop: { top: 0.07, bottom: 0.07 }, muted: true, filters: { saturation: 1.15, contrast: 1.05 } }] } },
    { op: "add_move", item_id: "$bottom", move: { id: "bottom_in", prop: "x", start_ms: 0, end_ms: 600, from_delta: 1100, to_delta: 0, ease: "snap-out" } },
    { op: "add_item", ref: "label", shot_id: "$split", item: { id: "split_label", type: "text", start_ms: 500, end_ms: 2800, x: 260, y: 1640, w: 480,
      content: "two clips, one frame", size: 40, weight: 700, color: "#0B0D12", align: "center", pill_bg: { color: "#FFFFFF", padding_x: 28, padding_y: 14, radius: 40 } } },
    { op: "add_move", item_id: "$label", move: { id: "label_pop", prop: "scale", start_ms: 500, end_ms: 900, from_delta: -0.4, to_delta: 0, ease: "overshoot" } },
    { op: "add_item", ref: "arrow", shot_id: "$split", item: { id: "split_arrow", type: "shape", kind: "arrow", start_ms: 900, end_ms: 2800, x: 0, y: 0,
      points: [[790, 1675], [900, 1660], [940, 1540]], stroke_color: "#FFD166", stroke_width: 12, draw_progress: 0 } },
    { op: "add_move", item_id: "$arrow", move: { id: "arrow_draw", prop: "draw_progress", start_ms: 900, end_ms: 1600, pin: true, to: 1, ease: "ease-out" } },

    // ── shot 4: still image + grouped outro card ──
    { op: "add_shot", ref: "outro", shot: { id: "outro", duration_ms: 1500, background: "#000000", transition_in: { type: "wipe_up", duration_ms: 300 } } },
    { op: "add_item", ref: "bg", shot_id: "$outro", item: { id: "outro_bg", type: "image", src: "assets/podcast_still.jpg", start_ms: 0, end_ms: 1500, x: 0, y: 0, w: W, h: 1920, fit: "cover",
      filters: { blur: 18, brightness: 0.45 } } },
    { op: "add_move", item_id: "$bg", move: { id: "bg_drift", prop: "scale", start_ms: 0, end_ms: 1500, from_delta: 0, to_delta: 0.08, ease: "linear" } },
    { op: "add_item", ref: "card", shot_id: "$outro", item: { id: "outro_card", type: "box", start_ms: 0, end_ms: 1500, x: 110, y: 700, w: 860, h: 460, radius: 40,
      fill: "rgba(16,18,24,0.72)", backdrop_blur: 20, border_width: 2, border_color: "rgba(255,255,255,0.12)" } },
    { op: "add_item", ref: "h1", shot_id: "$outro", item: { id: "outro_h1", type: "text", start_ms: 0, end_ms: 1500, x: 170, y: 780, w: 740, content: "Export.\nVerified.", size: 112, weight: 800, line_height: 1.05, color: "#FFFFFF" } },
    { op: "add_item", ref: "h2", shot_id: "$outro", item: { id: "outro_h2", type: "text", start_ms: 0, end_ms: 1500, x: 170, y: 1040, w: 740, content: "1080×1920 · 30 fps · AAC", size: 40, weight: 600, color: "#9FB3C8" } },
    { op: "group_items", ref: "outro_grp", shot_id: "$outro", item_ids: ["$card", "$h1", "$h2"], group: { id: "outro_group", start_ms: 0, end_ms: 1500 } },
    { op: "add_move", item_id: "$outro_grp", move: { id: "grp_in", prop: "y", start_ms: 150, end_ms: 600, from_delta: 120, to_delta: 0, ease: "snap-out" } },
    { op: "add_move", item_id: "$outro_grp", move: { id: "grp_fade", prop: "opacity", start_ms: 150, end_ms: 450, from_delta: -1, to_delta: 0, ease: "ease-out" } },
    { op: "add_move", item_id: "$outro_grp", move: { id: "grp_hold", prop: "opacity", start_ms: 1200, end_ms: 1200, pin: true, to: 1, ease: "hold" } },

    // ── music bed: looped, faded, ducked under speech, volume lane at the end ──
    { op: "add_sound", ref: "music", sound: { id: "music", src: "assets/music_bed.m4a", start_ms: 0, volume: 0.55, loop: true, fade_in_ms: 300, fade_out_ms: 900,
      duck_under_speech: { target_volume: 0.12, attack_ms: 120, release_ms: 350 } } },
    { op: "add_move", sound_id: "$music", move: { id: "music_swell", prop: "volume", start_ms: 9000, end_ms: 9800, from_delta: 0, to_delta: 0.25, ease: "ease-in-out" } },
  ];
}
