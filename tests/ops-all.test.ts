// Every registered op runs successfully at least once, through applyOps with a deterministic fake oracle (fast, offline).
import { describe, expect, it } from "vitest";
import { OPS, applyOps } from "../src/ops.js";
import { fakeOracle } from "./fixtures.js";
import { ProjectSchema, type Project } from "../src/schema.js";
import { totalDuration } from "../src/math.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const blank = (): Project => ProjectSchema.parse({ version: "0.2", stage: { width: 1080, height: 1920, fps: 30, background: "#0B0D12" }, shots: [] });

const used = new Set<string>();
let project = blank();
let refs: Record<string, string> = {};

async function step(ops: any[]) {
  const withRefs = JSON.parse(JSON.stringify(ops).replace(/"@([a-z0-9_]+)"/g, (_, k) => { if (!(k in refs)) throw new Error(`test ref @${k} missing`); return JSON.stringify(refs[k]); }));
  try {
    const r = await applyOps(project, withRefs, { oracle: fakeOracle });
    project = r.project;
    Object.assign(refs, r.refs);
    for (const o of withRefs) used.add(o.op);
    return r;
  } catch (e) {
    throw new Error(`${(e as Error).message}\n  in batch: ${JSON.stringify(withRefs).slice(0, 600)}`);
  }
}

describe("every op", () => {
  it("timeline, comps, project, markers, backgrounds", async () => {
    await step([
      { op: "set_stage", preset: "9:16", background: "#0B0D12" },
      { op: "set_project_fps", fps: 30 },
      { op: "set_safe_zone", zone: "tiktok" },
      { op: "add_shot", ref: "s1", duration_ms: 3000, background: "#111111" },
      { op: "add_shot", ref: "s2", duration_ms: 4000 },
      { op: "add_shot", ref: "s3", duration_ms: 2000 },
      { op: "update_shot", shot_id: "$s1", set: { name: "Hook" } },
      { op: "rename_shot", shot_id: "$s2", name: "Talk" },
      { op: "set_background", shot_id: "$s1", background: { mode: "shader", preset: "silk", colors: ["#1b2a6b", "#7a3cff", "#ff5c7a"], speed: 0.6 } },
      { op: "set_background", shot_id: "$s3", background: { mode: "gradient", gradient: { type: "linear", angle: 30, stops: [{ color: "#000000", position: 0 }, { color: "#223344", position: 1 }] } } },
      { op: "set_transition", shot_id: "$s2", side: "in", type: "crossfade", duration_ms: 300 },
      { op: "set_animate_on", shot_id: "$s3", frames: 2 },
      { op: "add_marker", ref: "m1", at_ms: 1000, label: "beat", color: "red", duration_ms: 200 },
      { op: "update_marker", marker_id: "$m1", label: "drop" },
      { op: "add_marker", ref: "m2", at_ms: 2000 },
      { op: "remove_marker", marker_id: "$m2" },
    ]);
    refs = { ...refs, s1: refs.s1, s2: refs.s2, s3: refs.s3 };
    await step([
      { op: "split_shot", shot_id: "@s3", at_ms: 1000, new_id: "s3b" },
      { op: "reorder_shot", shot_id: "s3b", index: 0 },
      { op: "reorder_shots", shot_ids: ["@s1", "@s2", "@s3", "s3b"] },
      { op: "set_shot_duration", shot_id: "s3b", duration_ms: 1500, stretch_layers: true },
      { op: "remove_shot", shot_id: "s3b" },
      { op: "create_comp", ref: "c1", name: "Lower third", preset: "16:9", duration_ms: 2000 },
      { op: "update_comp", comp_id: "$c1", background_color: "#000000" },
      { op: "duplicate_comp", ref: "c2", comp_id: "$c1" },
      { op: "reorder_comps", comp_ids: ["$c2", "$c1"] },
      { op: "delete_comp", comp_id: "$c2" },
    ]);
    expect(project.shots).toHaveLength(3);
    expect(project.comps).toHaveLength(1);
  });

  it("layers, shapes, paths, icons, media, paint, fx, masks", async () => {
    await step([
      { op: "add_shape", ref: "card", shot_id: "@s1", kind: "rectangle", x: 90, y: 700, w: 900, h: 420, fill: "#1b1f2a", corner_radius: 40, corner_smoothing: 0.6 },
      { op: "add_shape", ref: "dot", shot_id: "@s1", kind: "ellipse", x: 120, y: 300, w: 80, h: 80, fill: "#ff5c7a" },
      { op: "add_shape", ref: "dot2", shot_id: "@s1", kind: "ellipse", x: 300, y: 300, w: 80, h: 80, fill: "#ff5c7a" },
      { op: "set_shape_style", item_id: "$card", stroke_color: "#ffffff", stroke_width: 2, stroke_opacity: 0.3 },
      { op: "add_path", ref: "swoosh", shot_id: "@s1", d: "M0 0 C 100 -80 300 80 400 0", x: 300, y: 1300, w: 400, h: 100, stroke_color: "#ffd166", stroke_width: 8, fill: "none" },
      { op: "get_path_data", item_id: "$swoosh" },
      { op: "set_path_data", item_id: "$swoosh", d: "M0 0 C 120 -90 280 90 400 0" },
      { op: "set_path_fill_rule", item_id: "$swoosh", fill_rule: "evenodd" },
      { op: "search_icons", query: "heart" },
      { op: "add_icon", ref: "ic", shot_id: "@s1", icon: "lucide:heart", x: 800, y: 300, w: 96, h: 96, color: "#ff5c7a" },
      { op: "swap_icon", item_id: "$ic", icon: "lucide:star" },
      { op: "add_image", ref: "img", shot_id: "@s1", src: "assets/pic.png", x: 100, y: 100, w: 400, h: 300, fit: "cover" },
      { op: "add_video", ref: "vid", shot_id: "@s2", src: "assets/talk.mp4", x: 0, y: 0, w: 1080, h: 1920, fit: "cover", start_ms: 0, end_ms: 4000 },
      { op: "set_crop", item_id: "$img", top: 0.1, left: 0.05 },
      { op: "set_layer_fills", item_id: "$card", fills: [{ type: "solid", color: "#1b1f2a" }, { type: "gradient", opacity: 0.4, blend_mode: "screen", gradient: { type: "radial", stops: [{ color: "#7a3cff", position: 0 }, { color: "#00000000", position: 1 }] } }] },
      { op: "set_layer_effects", item_id: "$card", liquid_glass: { refraction: 0.6, blur: 14, highlight: 0.8 }, backdrop_blur: 20 },
      { op: "add_shadow", ref: "sh1", item_id: "$card", type: "drop", y: 20, blur: 60, color: "#00000088" },
      { op: "update_shadow", shadow_id: "$sh1", blur: 80 },
      { op: "add_shadow", ref: "sh2", item_id: "$card", type: "inner", y: 2, blur: 4, color: "#ffffff33" },
      { op: "remove_shadow", shadow_id: "$sh2" },
      { op: "set_layer_mask", item_id: "$img", mask: { shape: "ellipse", feather: 20 } },
      { op: "set_layer_matte", item_id: "$dot2", source_id: "$dot", mode: "alpha" },
      { op: "set_layer_matte", item_id: "$dot2", clear: true },
    ]);
    await step([
      { op: "add_item", ref: "raw", shot_id: "@s1", item: { type: "text", content: "raw", start_ms: 0, end_ms: 3000, x: 100, y: 1600, size: 40, color: "#fff" } },
      { op: "update_item", item_id: "$raw", set: { size: 44 } },
      { op: "update_asset", item_id: "$raw", flip_x: true },
      { op: "set_asset_timing", item_id: "$raw", start_ms: 200, end_ms: 2800 },
      { op: "restack_layer", item_id: "$raw", direction: "back" },
      { op: "align_to_plane", anchor_item_id: "$raw", item_ids: [refs.dot] },
      { op: "duplicate_asset", ref: "dup", item_id: "$raw", offset_y: 60 },
      { op: "copy_asset_to_shot", item_id: "$dup", shot_id: "@s3" },
      { op: "copy_properties", from_item_id: refs.dot, to_item_ids: [refs.dot2], groups: ["fill"] },
      { op: "arrange_layout", item_ids: [refs.dot, refs.dot2], direction: "row", gap: 40 },
      { op: "distribute_layers", item_ids: [refs.dot, refs.dot2, refs.ic], mode: "horizontal" },
      { op: "scale_layers", item_ids: [refs.dot], factor: 1.2 },
      { op: "resize_layers", item_ids: [refs.dot2], width_factor: 1.1 },
      { op: "replace_color", from: "#ff5c7a", to: "#7cffb2" },
      { op: "remove_asset", item_id: "$dup" },
      { op: "delete_item", item_id: "$raw" },
    ]);
    await step([{ op: "set_layer_order", shot_id: refs.s1, item_ids: project.shots[0].items.map((i) => i.id).reverse() }]);
  });

  it("groups, frames, mograph, components", async () => {
    await step([
      { op: "group_assets", ref: "g", item_ids: [refs.dot, refs.dot2], name: "dots" },
      { op: "set_group_pivot", group_id: "$g", pivot: "center" },
      { op: "resize_group", group_id: "$g", w: 500, mode: "scale" },
      { op: "add_group_animation", ref: "ga", group_id: "$g", kind: "cascade", start_ms: 0, duration_ms: 600, stagger_ms: 80 },
      { op: "update_group_animation", animation_id: "$ga", stagger_ms: 60 },
      { op: "set_group_effects", group_id: "$g", effects: [{ type: "bloom", params: { intensity: 0.4 } }] },
      { op: "remove_group_animation", animation_id: "$ga" },
      { op: "ungroup_assets", group_id: "$g", force: true },
      { op: "add_frame", ref: "fr", shot_id: "@s3", x: 90, y: 300, w: 900, h: 900, fill: "#ffffff10", clip_content: true },
      { op: "set_frame_layout", frame_id: "$fr", enabled: true, direction: "row", wrap: true, gap: 20, padding: 30 },
      { op: "set_frame_options", frame_id: "$fr", radius: 30 },
      { op: "add_shape", ref: "tile", shot_id: "@s3", parent_id: "$fr", kind: "rectangle", x: 0, y: 0, w: 200, h: 200, fill: "#7a3cff", corner_radius: 24 },
      { op: "set_layer_sizing", item_id: "$tile", width: "fixed", height: "fixed" },
      { op: "add_shape", ref: "loose", shot_id: "@s3", kind: "ellipse", x: 100, y: 1500, w: 60, h: 60, fill: "#fff" },
      { op: "set_frame_membership", frame_id: "$fr", add_ids: ["$loose"] },
      { op: "set_frame_membership", frame_id: "$fr", remove_ids: ["$loose"] },
      { op: "frame_assets", ref: "fr2", item_ids: ["$loose"], padding: 10 },
    ]);
    await step([
      { op: "set_frame_layout", frame_id: refs.fr, enabled: false },
      { op: "arrange_frame", frame_id: refs.fr, count: 12, layout: { mode: "grid", cols: 4, gap_x: 20, gap_y: 20 } },
      { op: "arrange_effect", frame_id: refs.fr, add: { type: "sweepIn", start_ms: 0, duration_ms: 800, direction: "up" } },
      { op: "arrange_effect", frame_id: refs.fr, add: { type: "wave", amplitude: 20, frequency: 1, axis: "y" } },
      { op: "create_component", ref: "comp", item_id: refs.tile, name: "Tile", props: [{ name: "fill", type: "color", default: "#7a3cff", bind: [{ item_id: refs.tile, field: "fill" }] }] },
      { op: "insert_component", ref: "inst", shot_id: "@s1", component_id: "$comp", x: 600, y: 1500, props: { fill: "#ff5c7a" } },
      { op: "set_component_props", item_id: "$inst", props: { fill: "#00ffaa" } },
      { op: "detach_component", item_id: "$inst" },
    ]);
  });

  it("text and kinetic typography", async () => {
    await step([
      { op: "add_text", ref: "title", shot_id: "@s1", content: "Make motion feel alive", x: 90, y: 760, w: 900, size: 96, weight: 800, color: "#ffffff", font_axes: { wght: 800 } },
      { op: "set_text_content", item_id: "$title", content: "Make motion feel ALIVE" },
      { op: "set_text_font", item_id: "$title", letter_spacing: -2, line_height: 1.05 },
      { op: "set_text_box", item_id: "$title", sizing: "fixed-width", max_width: 900 },
      { op: "set_text_stroke", item_id: "$title", enabled: true, color: "#000000", width: 2 },
      { op: "set_text_style", item_id: "$title", match: "ALIVE", style: { color: "#ffd166", italic: true } },
      { op: "set_text_entrance", item_id: "$title", entrance: { type: "rise", stagger_mode: "word", stagger_delay_ms: 60, duration_ms: 500, blur_from: 8 } },
      { op: "set_text_exit", item_id: "$title", exit: { type: "fade", stagger_mode: "line", duration_ms: 300 } },
      { op: "add_text", ref: "sub", shot_id: "@s1", content: "cue v0.2", x: 90, y: 1250, size: 48, color: "#9fb3c8" },
      { op: "set_entrance", item_id: "$sub", entrance: { type: "fade", duration_ms: 400 } },
      { op: "set_exit", item_id: "$sub", exit: { type: "fade", duration_ms: 300 } },
    ]);
  });

  it("animation, camera, signals", async () => {
    await step([
      { op: "add_animation", ref: "a1", item_id: refs.card, prop: "y", start_ms: 0, end_ms: 500, from_delta: 120, ease: "snap" },
      { op: "add_move", ref: "a2", item_id: refs.card, prop: "opacity", start_ms: 0, end_ms: 300, from_delta: -1, ease: "linear" },
      { op: "update_animation", animation_id: "$a1", ease: { spring: { bounce: 0.3 } } },
      { op: "add_animation", ref: "a3", item_id: refs.card, prop: "rotation_deg", start_ms: 600, end_ms: 900, to_delta: 5 },
      { op: "remove_animation", animation_id: "$a3" },
      { op: "add_animation", ref: "a4", item_id: refs.card, prop: "rotation_deg", start_ms: 600, end_ms: 900, to_delta: 5 },
      { op: "delete_move", move_id: "$a4" },
      { op: "set_keyframes", item_id: refs.ic, prop: "x", samples: Array.from({ length: 20 }, (_, i) => ({ t: i * 50, v: 800 + Math.sin(i / 3) * 40 })) },
      { op: "copy_motion_style", from_item_id: refs.card, to_item_ids: [refs.img], stagger_ms: 80 },
      { op: "apply_template_motion", item_ids: [refs.sub], template: "pulse", start_ms: 1500, duration_ms: 800 },
      { op: "save_easing_preset", name: "house", easing: [0.2, 0.9, 0.1, 1] },
      { op: "save_easing_preset", name: "tmp", easing: "ease-out" },
      { op: "delete_easing_preset", name: "tmp", replace_with: "ease-out" },
    ]);
    await step([
      { op: "set_camera_rest", shot_id: "@s1", fov_deg: 50, shake: 0.2, shake_variant: "handheld" },
      { op: "set_camera", shot_id: "@s3", rest: { zoom: 1 } },
      { op: "add_camera_move", ref: "cm", shot_id: "@s1", start_ms: 0, end_ms: 2500, mode: "dolly", to_dolly: 0.3, ease: "ease-in-out" },
      { op: "update_camera_move", camera_move_id: "$cm", to_dolly: 0.25 },
      { op: "add_camera_move", ref: "cm2", shot_id: "@s3", start_ms: 0, end_ms: 800, to_zoom: 1.1 },
      { op: "remove_camera_move", camera_move_id: "$cm2" },
      { op: "add_camera_move", ref: "cm3", shot_id: "@s3", start_ms: 0, end_ms: 800, to_zoom: 1.1 },
      { op: "delete_camera_move", move_id: "$cm3" },
      { op: "add_camera_cut", ref: "cc", shot_id: "@s3", at_ms: 500, zoom: 1.2 },
      { op: "update_camera_cut", cut_id: "$cc", zoom: 1.3 },
      { op: "remove_camera_cut", cut_id: "$cc" },
      { op: "set_auto_camera", shot_id: "@s3", style: "balanced" },
      { op: "add_speed_cut", ref: "sc", shot_id: "@s2", side: "in", duration_ms: 400, ratio: 3 },
      { op: "remove_speed_cut", speed_cut_id: "$sc" },
      { op: "add_speed_cut", shot_id: "@s3", side: "in", duration_ms: 300, ratio: 2.5, mode: "whoosh" },
      { op: "bind_signal", ref: "b1", item_id: refs.card, prop: "scale", source: "beat_onsets", gain: 0.05, smooth_ms: 40 },
      { op: "bind_signal", ref: "b2", item_id: refs.ic, prop: "opacity", source: "audio_fft", band: "bass", gain: 0.3, mode: "multiply" },
      { op: "unbind_signal", binding_id: "$b2" },
    ]);
  });

  it("effects, color, custom GLSL", async () => {
    await step([
      { op: "set_effects", shot_id: "@s1", effects: [{ id: "bl", type: "bloom", params: { intensity: 0.6, threshold: 0.7 } }, { type: "filmGrain", params: { stock: "daylight", intensity: 0.3 } }] },
      { op: "set_effects", shot_id: "@s1", update: [{ id: "bl", params: { intensity: 0.5 } }] },
      { op: "add_adjustment_layer", ref: "adj", shot_id: "@s3", effects: [{ type: "vignette", params: { intensity: 0.4 } }] },
      { op: "set_adjustment_effects", item_id: "$adj", effects: [{ type: "vignette", params: { intensity: 0.5 } }] },
      { op: "add_effects_layer", ref: "adj2", shot_id: "@s3", effects: [{ type: "chromaticAberration", params: { amount: 0.2 } }] },
      { op: "set_effects_layer", item_id: "$adj2", effects: [{ type: "chromaticAberration", params: { amount: 0.3 } }] },
      { op: "add_effect_animation", ref: "ea", effect_id: "bl", param: "intensity", start_ms: 0, end_ms: 800, from: 0, to: 0.6 },
      { op: "update_effect_animation", animation_id: "$ea", set: { end_ms: 900 } },
      { op: "remove_effect_animation", animation_id: "$ea" },
      { op: "apply_look", look: "cinema", item_id: refs.vid, intensity: 0.8 },
      { op: "create_custom_effect", id: "cx_scan", glsl: "vec4 effect(vec4 c, vec2 uv){ return c * (0.9 + 0.1*sin(uv.y*800.0)); }", controls: [{ name: "amount", type: "float", default: 0.5, min: 0, max: 1 }] },
      { op: "update_custom_effect", id: "cx_scan", name: "Scanlines" },
      { op: "set_effects", shot_id: "@s3", add: [{ type: "cx_scan", params: { amount: 0.4 } }] },
      { op: "create_custom_effect", id: "cx_tmp", glsl: "vec4 effect(vec4 c, vec2 uv){ return c; }" },
      { op: "remove_custom_effect", id: "cx_tmp" },
    ]);
    const vid = project.shots[1].items.find((i) => i.id === refs.vid) as any;
    const grade = vid.effects.find((e: any) => e.type === "colorGrade");
    expect(grade).toBeTruthy();
    const g2 = structuredClone(grade.params.grade);
    g2.nodes = g2.nodes ?? [{}];
    g2.nodes[0].windows = [{ shape: "circle", x: 0.5, y: 0.4, w: 0.4, h: 0.3, softness: 0.3 }];
    await step([
      { op: "set_effects", item_id: refs.vid, update: [{ id: grade.id, params: { grade: g2 } }] },
      { op: "track_grade_window", effect_id: grade.id, node: 0, window: 0, video_item_id: refs.vid, step_ms: 500 },
    ]);
    const tracked = (project.shots[1].items.find((i) => i.id === refs.vid) as any).effects.find((e: any) => e.id === grade.id).params.grade.nodes[0].windows[0].track;
    expect(tracked.length).toBeGreaterThan(3);
  });

  it("NLE, audio, captions, brand, blueprints, comps-with-layers", async () => {
    const before = project.shots[1].duration_ms;
    await step([
      { op: "trim_video", item_id: refs.vid, src_in_ms: 500 },
      { op: "freeze_frame", item_id: refs.vid, at_ms: 1000, duration_ms: 300 },
      { op: "slip_layer_piece", item_id: refs.vid, piece_index: 2, delta_ms: 200 },
      { op: "set_video_speed", item_id: refs.vid, speed: 1.25, piece_index: 2 },
      { op: "set_video_reversed", item_id: refs.vid, reversed: true, piece_index: 0 },
      { op: "move_layer_piece", item_id: refs.vid, piece_index: 2, to_index: 0 },
      { op: "split_layer", ref: "vtail", item_id: refs.vid, at_ms: 3500 },
      { op: "set_video_audio", item_id: refs.vid, volume: 0.9, fade_out_ms: 100 },
    ]);
    await step([
      { op: "add_shot", ref: "talk", duration_ms: 20000 },
      { op: "add_video", ref: "tv", shot_id: "$talk", src: "assets/talk.mp4", x: 0, y: 0, w: 1080, h: 1920, start_ms: 0, end_ms: 20000 },
      { op: "add_captions", ref: "cap", shot_id: "$talk", source_item_id: "$tv", style: "bold-pop", y: 1300 },
      { op: "search_sounds", query: "whoosh" },
      { op: "add_sound", ref: "sfx", src: "assets/sfx/whoosh.wav", anchor_shot_id: "$talk", anchor_offset_ms: 7000, align: "peak", category: "whoosh" },
      { op: "remove_silences", item_id: "$tv", sensitivity: 0.5, min_pause_ms: 450, padding_ms: 100 },
    ]);
    const talk = project.shots.find((s) => s.id === refs.talk)!;
    expect(talk.duration_ms).toBeLessThan(20000);
    await step([
      { op: "set_captions", item_id: refs.cap, active_color: "#ffd166" },
      { op: "edit_transcript", item_id: refs.cap, fix: [{ index: 0, text: "Hello" }] },
      { op: "cut_layer_range", item_id: refs.tv, start_ms: 1000, end_ms: 1400 },
      { op: "delete_layer_piece", item_id: refs.tv, piece_index: 1 },
      { op: "add_sound", ref: "bed", src: "assets/sfx/bed.wav", start_ms: 0, volume: 0.6, loop: true, category: "music", duck_under_speech: { target_volume: 0.25, attack_ms: 80, release_ms: 300 } },
      { op: "move_sound", sound_id: "$bed", delta_ms: 100 },
      { op: "update_sound", sound_id: "$bed", set: { fade_in_ms: 400 } },
      { op: "set_audio_mix", sound_id: "$bed", pan: -0.1 },
      { op: "normalize_audio", sound_id: "$bed", peak_db: -3 },
      { op: "set_audio_effects", sound_id: "$bed", eq: [{ type: "lowshelf", freq: 120, gain_db: 2 }], compressor: { threshold_db: -20, ratio: 4, sidechain_asset_id: refs.tv }, reverb: { space: "hall", mix: 0.15 }, delay: { bpm: 120, note: "1/8.", feedback: 0.3, mix: 0.1, ping_pong: true } },
      { op: "automate_audio", sound_id: "$bed", lane: "filterLowpass", keys: [{ t: 0, v: 20000 }, { t: 2000, v: 800 }] },
      { op: "set_audio_effects", item_id: refs.tv, voice: { preset: "podcast", target_lufs: -16 } },
      { op: "add_sound", ref: "tmp1", src: "assets/sfx/whoosh.wav", start_ms: 500 },
      { op: "remove_sound", sound_id: "$tmp1" },
      { op: "add_sound", ref: "tmp2", src: "assets/sfx/whoosh.wav", start_ms: 500 },
      { op: "delete_sound", sound_id: "$tmp2" },
      { op: "set_video_reversed", item_id: refs.vid, reversed: false },
      { op: "detach_video_audio", item_id: refs.vid },
      { op: "remove_video_audio", item_id: refs.vid },
      { op: "update_brand", name: "Cue", colors: { primary: "#7a3cff", accent: "#ffd166" }, fonts: { display: "Inter" } },
      { op: "apply_blueprint", ref: "bps", slug: "title-card", slots: { title: "Chapter Two", duration: 1800 } },
    ]);
    expect(totalDuration(project)).toBeGreaterThan(0);
    await step([{ op: "move_layers_to_comp", ref: "mc", item_ids: [refs.ic], name: "Icon comp" }]);
    const newComp = project.comps[project.comps.length - 1];
    await step([{ op: "save_as_video", comp_id: newComp.id }]);
    expect(project.comps.find((c) => c.id === newComp.id)!.rendered_src).toBe(`assets/renders/${newComp.id}.mp4`);
    const inst = project.shots[0].items.find((i) => i.type === "comp") as any;
    await step([{ op: "move_layers_to_canvas", comp_item_id: inst.id }]);
  });

  it("composes named recipes, style changes and anchors", async () => {
    await step([
      { op:"set_token",key:"$accent",value:"#d9ec35" },
      { op:"swap_theme",tokens:{ink:"#ffffff",font_hero:"Inter"} },
      { op:"define_macro",name:"folio",exposed_dials:{copy:{type:"text"}},template:[
        {op:"add_text",shot_id:"folioShot",id:"folioBody",content:"{{copy}}",color:"$ink"}
      ]},
      { op:"add_shot",id:"folioShot",duration_ms:2000 },
      { op:"apply_macro",name:"folio",dials:{copy:"Chapter"} },
      { op:"set_anchor",target_id:"folioBody",anchor:{start:"folioShot.start + 3f",end:"folioShot.end - 3f"} },
      { op:"world",causes:[{id:"intro",trigger:"time",impact_ms:300,lead_ms:80,settle_ms:210,tail_ms:240,mass:1,direction:[0,1],origin:[.5,.5]}],tracks:[{item_id:"folioBody",attention:"primary",path:[{at_ms:0,xy:[.5,.5],scale:1,rotation:0,depth:0}]}] },
    ]);
    expect(project.shots.at(-1)!.items[0]).toMatchObject({start_ms:100,end_ms:1900,color:"$ink"});
  });
  it("runs all thirteen studio families as a single editable sequence",async()=>{
    const shot_id="studioB",item_id="footage";
    await step([
      {op:"project_and_export",action:"canvas",resolution:"1080x1920",fps:30},
      {op:"add_shot",id:"studioA",duration_ms:1600},
      {op:"add_shot",id:shot_id,duration_ms:2300},
      {op:"cut_clips",action:"add",shot_id,id:item_id,src:"face.mov",auto_normalize:true,duration_ms:2200,muted:true},
      {op:"backgrounds_and_scrims",shot_id,ground:{type:"paper_dot_grid"}},
      {op:"cut_out",item_id,mode:"white_bg_key",halo_clean:true,clone_count:2,clone_layout:{offset_x:130,mirror_x:true}},
      {op:"masks_and_reveals",item_id,shape:"vertical_strips",strip_stagger_ms:20,duration_ms:215},
      {op:"in_out_animations",item_id,move:"scale_pop",speed_curve:"settle",duration_ms:190},
      {op:"transitions",type:"whip_throw",to_shot_id:shot_id,duration_ms:240,carry_velocity:true},
      {op:"text_and_captions",shot_id,content:"Last light",font_size:92,y:950,shared_word_lock:"intro"},
      {op:"color_grade_and_looks",item_id,look_preset:"teal_warm_skin",skin_protect:.75},
      {op:"effects_and_surfaces",shot_id,effects:[{type:"halftone"},{type:"anti_banding_dither"}]},
      {op:"cards_shapes_and_graphics",shot_id,x:120,y:750,width:440,height:210,graphic:{type:"checklist",items:["A","B","C"],checked_indices:[1]}},
      {op:"camera_and_motion",shot_id,continuous_drift:{speed:8,direction:0},camera_motion_blur:{cut_aware_shutter:true}},
      {op:"audio_and_sfx",action:"add_track",src:"voice.wav",volume_db:-3,category:"dialogue"},
    ]);
    expect(project.shots.at(-1)?.items).toHaveLength(4);
    expect(project.shots.at(-1)?.items[1]).toMatchObject({id:item_id,plane:"subject",end_ms:2200});
    expect(project.splices?.at(-1)?.carry_velocity).toBe(true);
  });
  it("declares a trajectory stack, a kinetic arrival and an unadorned span",async()=>{
    await step([
      {op:"cause",id:"tap",trigger:"gesture",impact_ms:520,mass:3},
      {op:"entity",item_id:"folioBody",birth:{cause:"tap"},attention:"primary"},
      {op:"trajectory_stack",items:["footage"],cause:"tap",from:[-.25,.4],via:[.5,.2],to:[.66,.5]},
      {op:"quiet",start_ms:920,end_ms:1760},
    ]);
    expect(project.world!.tracks[0].birth?.cause).toBe("tap");
    expect(project.world!.quiet[0].end_ms).toBe(1760);
  });
  it("covered every registered op", () => {
    const missing = [...OPS.keys()].filter((n) => !used.has(n));
    expect(missing).toEqual([]);
  });
});
