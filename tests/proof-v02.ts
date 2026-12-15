// The v0.2 naked-pixel showcase (Plan Part V §4): a 15 s 1080×1920 reel built ONLY through cue tools.
// Story: "Be the purple cow" — the talking head's own line ("…you see a purple cow… you've never seen that before")
// is the spine; every shot visualizes it (one purple card in a herd of grey ones, the outro's call to action).
import fs from "node:fs";
import path from "node:path";
import { callTool } from "../src/tools.js";
import { REPO, TALK, linkAsset } from "./proof-project.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
export const PROOF_TOTAL_MS = 15000;
const VIOLET = "#8B5CF6", VIOLET_HI = "#C4B5FD", INK = "#0B0A10", PAPER = "#F4F1EA";

export async function buildProof(root: string, log: (s: string) => void = () => undefined): Promise<{ words: number; talk_ms: number }> {
  const P = (a: Record<string, unknown>) => ({ project: root, ...a });
  const edit = async (label: string, ops: unknown[]) => {
    let r: any;
    try { r = (await callTool("apply_edits", P({ ops, measure: false }))) as any; } catch (e) { throw new Error(`${label}: ${(e as Error).message}`); }
    log(`${label}: ${r.applied} ops`);
    return r;
  };
  fs.rmSync(root, { recursive: true, force: true });
  await callTool("project_init", { path: root });
  linkAsset(path.join(REPO, TALK), path.join(root, TALK));

  // ── audio sources: local procedural library (no sine beeps) + the speaker's real voice
  const sound = async (query: string, category: string) => {
    const r = (await callTool("search_sounds", P({ query, category, limit: 1 }))) as any;
    const s = r.result?.sounds?.[0];
    if (!s) throw new Error(`no ${category} sound for "${query}"`);
    return s as { src: string; name: string };
  };
  const bed = await sound("120bpm beat", "music");
  const whoosh = await sound("whoosh", "whoosh");
  const pop = await sound("pop", "pop");
  const riser = await sound("riser", "riser");
  const heard = (await callTool("media_hear", P({ file: TALK }))) as any;

  // ── custom GLSL: selective color — everything desaturates except purple hues (the herd goes grey, the cow stays)
  await callTool("create_custom_effect", P({
    id: "cx_purple_only", name: "Purple only",
    glsl: `vec4 effect(vec4 color, vec2 uv) {
  vec3 c = color.rgb / max(color.a, 1e-4);
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b));
  float d = mx - mn + 1e-5;
  float h = mx == c.r ? mod((c.g - c.b) / d, 6.0) : mx == c.g ? (c.b - c.r) / d + 2.0 : (c.r - c.g) / d + 4.0;
  h /= 6.0;
  float keep = smoothstep(u_width, 0.0, abs(h - u_hue)) * smoothstep(0.05, 0.2, d);
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  vec3 o = mix(vec3(y), c, mix(1.0 - u_amount, 1.0, keep));
  return vec4(o * color.a, color.a);
}`,
    controls: [{ name: "amount", type: "float", default: 1, min: 0, max: 1 }, { name: "hue", type: "float", default: 0.75, min: 0, max: 1 }, { name: "width", type: "float", default: 0.09, min: 0.01, max: 0.5 }],
  }));

  // ════════ SHOT 1 — hook: silk shader, kinetic variable-font title, beat-reactive bloom ════════
  await edit("shot1", [
    { op: "add_shot", ref: "s1", id: "hook", duration_ms: 3500 },
    { op: "set_background", shot_id: "hook", background: { mode: "shader", preset: "silk", colors: ["#120a24", "#3b1d7a", VIOLET, "#1b0f38"], speed: 0.7, waves: 1.3, glow: 0.9, shine: 0.8, angle: -20 } },
    { op: "add_text", shot_id: "hook", id: "kicker", content: "A RULE FOR MOTION", x: 160, y: 596, w: 800, size: 34, weight: 600, letter_spacing: 9, color: VIOLET_HI, font: "Space Grotesk" },
    { op: "add_text", shot_id: "hook", id: "title", content: "Be the\npurple cow.", x: 160, y: 700, w: 800, size: 168, weight: 380, line_height: 0.98, letter_spacing: -4, color: PAPER, font: "Fraunces", font_axes: { opsz: 144, SOFT: 50 } },
    { op: "set_text_style", item_id: "title", match: "purple cow.", style: { color: VIOLET_HI, italic: true, weight: 640, variation_axes: { WONK: 1, SOFT: 100 } } },
    { op: "set_text_entrance", item_id: "title", entrance: { duration_ms: 900, delay_ms: 120, stagger_mode: "word", stagger_delay_ms: 110, mask_sweep: true, mask_direction: "up", slide_y: 120, blur_from: 6, easing: { spring: { stiffness: 170, damping: 16, mass: 1 } } } },
        { op: "add_animation", item_id: "title", prop: "fontAxis:wght", start_ms: 600, end_ms: 2400, from: 380, to: 560, ease: "ease-in-out" },
    { op: "add_text", shot_id: "hook", id: "sub", content: "Nobody remembers the ordinary.", start_ms: 1500, x: 160, y: 1120, w: 800, size: 44, weight: 450, color: "#E9E3FF", font: "Inter" },
    { op: "set_text_entrance", item_id: "sub", entrance: { duration_ms: 700, stagger_mode: "word", stagger_delay_ms: 60, fade: true, blur_from: 10, slide_y: 24, easing: "expo-out" } },
    { op: "add_camera_move", shot_id: "hook", start_ms: 0, end_ms: 3500, mode: "dolly", to_dolly: 0.22, ease: "ease-in-out" },
    { op: "add_camera_move", shot_id: "hook", start_ms: 0, end_ms: 3500, shake: 0.35, shake_variant: "handheld", shake_speed: 0.8, ease: "linear" },
    { op: "set_effects", shot_id: "hook", effects: [
      { id: "h_bloom", type: "bloom", params: { intensity: 0.5, threshold: 0.62, radius: 0.6, tone_map: "filmic" } },
      { id: "h_grain", type: "filmGrain", params: { stock: "daylight", intensity: 0.22, size: 1.3 } },
      { id: "h_vig", type: "vignette", params: { intensity: 0.38, size: 0.6 } },
    ] },
  ]);

  // ════════ SHOT 2 — the line: full-bleed talking head, cut silences, graded, captions, glass callout ════════
  const SRC_IN = 11545, SRC_OUT = 16140;
  await edit("shot2", [
    { op: "add_shot", ref: "s2", id: "talk", duration_ms: SRC_OUT - SRC_IN },
    // 1920×1080 source scaled to fill 1920 px of height; face (x≈0.46) centered in the portrait frame
    { op: "add_video", shot_id: "talk", id: "talk_v", src: TALK, src_in_ms: SRC_IN, src_out_ms: SRC_OUT, x: -1030, y: 0, w: 3413, h: 1920, fit: "fill", volume: 1 },
    { op: "set_transition", shot_id: "talk", side: "in", type: "zoom_cut", duration_ms: 260 },
  ]);
  const cut = (await callTool("cut_silences", P({ item_id: "talk_v", min_pause_ms: 300, padding_ms: 70 }))) as any;
  log(`cut_silences removed ${cut.removed_ms} ms`);
  const talkMs = cut.new_shot_duration_ms;
  await edit("shot2-look", [
    { op: "apply_look", shot_id: "talk", look: "cinema", intensity: 0.9 },
    { op: "add_captions", shot_id: "talk", id: "caps", source_item_id: "talk_v", style: "bold-pop", highlight: "fill", x: 160, y: 1440, w: 760, size: 66, weight: 800, font: "Inter", color: "#FFFFFF", active_color: "#FFFFFF", active_bg: VIOLET, max_words_per_line: 3, lines: 2, text_case: "upper", stroke: { color: "#000000", width: 0 } },
    // frosted squircle callout gliding on a curved path
    { op: "add_frame", shot_id: "talk", id: "callout", x: 140, y: 276, w: 680, h: 132, radius: 46, corner_smoothing: 0.8, fill: "#1a12307a", border_width: 1.5, border_color: "#ffffff40", start_ms: 300 },
    { op: "set_frame_layout", frame_id: "callout", enabled: true, direction: "row", align: "center", gap: 22, padding: [0, 34, 0, 34] },
    { op: "add_shape", shot_id: "talk", parent_id: "callout", id: "callout_dot", kind: "ellipse", w: 34, h: 34, fill: VIOLET },
    { op: "add_text", shot_id: "talk", parent_id: "callout", id: "callout_t", content: "Unexpected = unforgettable", size: 38, weight: 650, color: "#FFFFFF", font: "Inter" },
    { op: "set_layer_effects", item_id: "callout", liquid_glass: { refraction: 0.6, blur: 22, thickness: 36, dispersion: 0.2, highlight: 0.7, tint: "#1a1030", tint_opacity: 0.35 }, shadows: [{ type: "inner", x: 0, y: 2, blur: 12, spread: 0, color: "#ffffff", opacity: 0.45 }, { type: "drop", x: 0, y: 24, blur: 60, spread: -8, color: "#000000", opacity: 0.45 }] },
    { op: "add_animation", item_id: "callout", prop: "position", start_ms: 300, end_ms: Math.min(talkMs - 200, 3300), path: { d: "M 140 250 C 230 200, 300 330, 240 236" }, ease: "ease-in-out" },
    { op: "add_animation", item_id: "callout", prop: "opacity", start_ms: 300, end_ms: 650, from: 0, to: 1, ease: "ease-out" },
    { op: "add_camera_move", shot_id: "talk", start_ms: 0, end_ms: talkMs, mode: "zoom", to_zoom: 1.08, ease: "ease-in-out" },
  ]);
  // grade power window on the face, tracked through the footage
  const shot2 = ((await callTool("project_read", P({ skip_assets: true }))) as any).project.shots.find((s: any) => s.id === "talk");
  const grade = shot2.effects.find((e: any) => e.type === "colorGrade");
  if (grade) {
    // node 2: lift the face (+exposure, warmth) inside a soft circular power window that follows the speaker
    const g = structuredClone(grade.params.grade);
    g.nodes = [...(g.nodes ?? []), { id: "face", primaries: { exposure: 0.22, temperature: 0.06, saturation: 1.05 }, windows: [{ id: "face_win", shape: "circle", x: 0.47, y: 0.3, w: 0.5, h: 0.3, softness: 0.6 }] }];
    await edit("shot2-window", [
      { op: "set_effects", shot_id: "talk", update: { id: grade.id, params: { grade: g } } },
      { op: "track_grade_window", effect_id: grade.id, node: g.nodes.length - 1, window: 0, video_item_id: "talk_v", start_ms: 0, end_ms: talkMs - 1, step_ms: 100 },
    ]);
  }

  // ════════ SHOT 3 — the herd: component cards cloned 12×, sweep + wave, purple-only GLSL, speed cut ════════
  await edit("shot3", [
    { op: "add_shot", ref: "s3", id: "herd", duration_ms: 3600 },
    { op: "set_background", shot_id: "herd", background: { mode: "color", color: "#16151B" } },
    { op: "set_transition", shot_id: "herd", side: "in", type: "whip_pan", duration_ms: 320 },
    { op: "add_frame", shot_id: "herd", id: "card_src", x: 0, y: 0, w: 240, h: 290, radius: 32, corner_smoothing: 0.6, fill: "#2A2833", border_width: 1, border_color: "#ffffff14" },
    { op: "add_text", shot_id: "herd", parent_id: "card_src", id: "card_label", content: "cow", x: 26, y: 170, w: 200, size: 46, weight: 700, line_height: 1, color: "#B9B5C6", font: "Fraunces" },
    { op: "add_shape", shot_id: "herd", parent_id: "card_src", id: "card_glyph", kind: "ellipse", x: 26, y: 28, w: 58, h: 58, fill: "#4A4655" },
    { op: "create_component", item_id: "card_src", id: "cow_card", name: "Cow card", props: [
      { name: "label", type: "text", default: "cow", bind: [{ item_id: "card_label", field: "content" }] },
      { name: "tone", type: "color", default: "#2A2833", bind: [{ item_id: "card_src", field: "fill" }] },
      { name: "ink", type: "color", default: "#B9B5C6", bind: [{ item_id: "card_label", field: "color" }] },
    ], replace: false },
    { op: "delete_item", item_id: "card_src" },
    { op: "add_frame", shot_id: "herd", id: "herd_grid", x: 140, y: 230, w: 800, h: 1270 },
    { op: "insert_component", shot_id: "herd", parent_id: "herd_grid", component_id: "cow_card", id: "card_i", x: 0, y: 0 },
    { op: "arrange_frame", frame_id: "herd_grid", count: 12, layout: { mode: "grid", cols: 3, rows: 4, cell_w: 240, cell_h: 290, gap_x: 40, gap_y: 36 } },
    { op: "arrange_effect", frame_id: "herd_grid", add: { id: "sweep", type: "sweepIn", direction: "up", stagger_ms: 55, duration_ms: 650, easing: "expo-out", start_ms: 0 } },
    { op: "arrange_effect", frame_id: "herd_grid", add: { id: "wave", type: "wave", axis: "y", amplitude: 14, frequency: 0.8, speed: 1.2, start_ms: 700 } },
    // the one purple cow (same component, different props) pops over slot 8
    { op: "insert_component", shot_id: "herd", component_id: "cow_card", id: "purple_card", x: 420, y: 882, w: 240, h: 290, start_ms: 1500, props: { label: "purple\ncow", tone: VIOLET, ink: "#FFFFFF" } },
    { op: "add_animation", item_id: "purple_card", prop: "scale", start_ms: 1500, end_ms: 2100, from: 0.6, to: 1.08, ease: { spring: { stiffness: 260, damping: 14, mass: 1 } } },
    { op: "add_animation", item_id: "purple_card", prop: "opacity", start_ms: 1500, end_ms: 1700, from: 0, to: 1, ease: "ease-out" },
    { op: "set_layer_effects", item_id: "purple_card", glow: { color: VIOLET, intensity: 0.9, radius: 40 } },
    { op: "add_text", shot_id: "herd", id: "herd_title", content: "Twelve cows.\nYou'll remember one.", x: 160, y: 1522, w: 780, size: 54, weight: 700, line_height: 1.05, color: PAPER, font: "Inter", start_ms: 1900 },
    { op: "set_text_style", item_id: "herd_title", match: "one.", style: { color: VIOLET_HI, family: "Fraunces", italic: true } },
    { op: "set_text_entrance", item_id: "herd_title", entrance: { duration_ms: 600, stagger_mode: "line", stagger_delay_ms: 140, slide_y: 40, fade: true, easing: "expo-out" } },
    { op: "set_effects", shot_id: "herd", effects: [
      { id: "purple", type: "cx_purple_only", params: { amount: 1, hue: 0.72, width: 0.1 } },
      { id: "herd_grain", type: "filmGrain", params: { stock: "daylight", intensity: 0.15 } },
    ] },
    { op: "add_speed_cut", shot_id: "herd", side: "out", duration_ms: 500, ratio: 2.5, curve: "expo", mode: "whoosh" },
  ]);

  // exact 15.000 s: the outro gets whatever the transitions and the silence cut left (its 300 ms dip overlaps)
  const rd = (await callTool("project_read", P({ skip_assets: true }))) as any;
  const outroDur = PROOF_TOTAL_MS - rd.total_duration_ms + 300;

  // ════════ SHOT 4 — editorial outro: pathReveal accent, DoF rack focus, motion blur, filter sweep ════════
  await edit("shot4", [
    { op: "add_shot", ref: "s4", id: "outro", duration_ms: outroDur },
    { op: "set_background", shot_id: "outro", background: { mode: "color", color: PAPER } },
    { op: "set_transition", shot_id: "outro", side: "in", type: "dip_white", duration_ms: 300 },
    { op: "add_text", shot_id: "outro", id: "o_small", content: "So make the thing", x: 170, y: 640, w: 760, size: 58, weight: 500, color: "#3A3644", font: "Inter", z: 120 },
    { op: "add_text", shot_id: "outro", id: "o_big", content: "they'll\nremember.", x: 150, y: 730, w: 800, size: 178, weight: 800, line_height: 0.92, letter_spacing: -6, color: INK, font: "Fraunces", z: 0 },
    { op: "set_text_style", item_id: "o_big", match: "remember.", style: { italic: true, color: VIOLET } },
    { op: "set_text_entrance", item_id: "o_big", entrance: { duration_ms: 700, stagger_mode: "word", stagger_delay_ms: 120, slide_y: 90, mask_sweep: true, mask_direction: "up", easing: "expo-out" } },
    { op: "set_text_entrance", item_id: "o_small", entrance: { duration_ms: 500, fade: true, slide_y: 20, easing: "ease-out" } },
    { op: "add_path", shot_id: "outro", id: "swash", d: "M 10 60 C 160 10, 320 110, 470 40 S 720 20, 790 70", view_box: [0, 0, 800, 120], x: 110, y: 1140, w: 820, h: 123, fill: "transparent", stroke_color: VIOLET, stroke_width: 12, stroke_cap: "round", path_reveal: 0, start_ms: 700 },
    { op: "add_animation", item_id: "swash", prop: "path_reveal", start_ms: 800, end_ms: 1700, from: 0, to: 1, ease: "expo-out" },
    { op: "add_text", shot_id: "outro", id: "sign", content: "cue · motion, measured", x: 150, y: 1500, w: 780, size: 34, weight: 600, letter_spacing: 3, color: "#6B6577", font: "Space Grotesk", start_ms: 1400, z: 0 },
    { op: "set_text_entrance", item_id: "sign", entrance: { duration_ms: 500, fade: true, easing: "ease-out" } },
    { op: "set_effects", shot_id: "outro", effects: [
      { id: "o_dof", type: "depthOfField", params: { focus_z: 320, aperture: 0.85, max_blur: 28, focal_range: 40 } },
      { id: "o_mb", type: "motionBlur", params: { shutter_angle: 220, samples: 14 } },
      { id: "o_grain", type: "filmGrain", params: { stock: "daylight", intensity: 0.12 } },
    ] },
    // rack focus: small line → headline
    { op: "add_animation", shot_id: "outro", prop: "fx:depthOfField.focus_z:o_dof", start_ms: 900, end_ms: 1700, from: 320, to: 0, ease: "ease-in-out" },
    { op: "add_camera_move", shot_id: "outro", start_ms: 0, end_ms: outroDur, mode: "dolly", to_dolly: 0.12, ease: "ease-out" },
  ]);


  // ════════ AUDIO — bed + voice + SFX, EQ / sidechain / delay / reverb / automated lowpass, -14 LUFS ════════
  await edit("audio", [
    { op: "add_sound", id: "bed", src: bed.src, start_ms: 0, volume: 0.8, fade_in_ms: 400, fade_out_ms: 900, loop: true },
    { op: "set_audio_effects", sound_id: "bed", eq: [{ type: "highpass", freq: 35 }, { type: "lowshelf", freq: 120, gain_db: 2 }, { type: "peak", freq: 2800, gain_db: -3, q: 1.1 }], compressor: { threshold_db: -26, ratio: 5, attack_ms: 8, release_ms: 220, sidechain_asset_id: "talk_v" }, reverb: { space: "plate", mix: 0.12 } },
    { op: "automate_audio", sound_id: "bed", lane: "filterLowpass", keys: [{ t: 0, v: 18000 }, { t: PROOF_TOTAL_MS - outroDur + 600, v: 16000 }, { t: PROOF_TOTAL_MS - 300, v: 380, ease: "ease-in" }] },
    { op: "set_audio_effects", item_id: "talk_v", voice: { preset: "podcast", amount: 0.8 } },
    { op: "add_sound", id: "sfx_whoosh", src: whoosh.src, anchor_shot_id: "herd", anchor_offset_ms: -260, align: "peak", volume: 0.5 },
    { op: "set_audio_effects", sound_id: "sfx_whoosh", delay: { bpm: 120, note: "1/8", feedback: 0.25, mix: 0.18, ping_pong: true } },
    { op: "add_sound", id: "sfx_pop", src: pop.src, anchor_shot_id: "herd", anchor_offset_ms: 1500, align: "start", volume: 0.6 },
    { op: "set_audio_effects", sound_id: "sfx_pop", reverb: { space: "hall", mix: 0.25 } },
    { op: "add_sound", id: "sfx_riser", src: riser.src, anchor_shot_id: "talk", anchor_offset_ms: -900, align: "peak", volume: 0.35 },
    // beat-reactive bloom on the hook (hidden-channel bus)
    { op: "bind_signal", id: "beat_bloom", shot_id: "hook", prop: "fx:bloom.intensity:h_bloom", source: "beat_onsets", sound_id: "bed", gain: 0.9, offset: 0.35, clamp: [0.3, 1.4], attack_ms: 10, release_ms: 260 },
  ]);
  return { words: heard.words?.length ?? 0, talk_ms: talkMs };
}
