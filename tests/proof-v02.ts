// v0.2 proof. All changes to the timeline, sound, tracking and visuals go through cue's public tools.
import path from "node:path";
import { sourceToTimeline } from "../src/ops/av.js";
import { callTool } from "../src/tools.js";
import type { HearResult, Word } from "../src/media/hear.js";
import type { MatteResult } from "../src/media/matte.js";
import type { Project, VideoItem } from "../src/schema.js";
import { REPO, TALK, CAFE, STUDIO, PODCAST, linkAsset } from "./proof-project.js";

export const PROOF_TOTAL_MS = 15_000;
const W = 1080, H = 1920;
const INK = "#151919", PAPER = "#fff9e9", GOLD = "#ffbd24";
type Op = { op: string; [key: string]: unknown };
type Props = Record<string, unknown>;
type Log = (s: string) => void;

const takes = [
  { id: "hook", from: 1560, to: 4440, speed: 0.96, top: 471, cx: 0.409 },
  { id: "fan", from: 32780, to: 35700, speed: 0.8, top: 518, cx: 0.432 },
  { id: "hit", from: 50520, to: 55020, speed: 0.9, top: 588, cx: 0.436 },
] as const;
type Take = (typeof takes)[number];
type Shot = { take: Take; bg: VideoItem; matte: MatteResult; ms: number };
const layer = (s: string, op: string, id: string, props: Props): Op =>
  ({ op, shot_id: s, parent_id: s + "_stage", id, ...props });

async function assembly(root: string, log: Log) {
  await callTool("project_init", { path: root, overwrite: true, width: W, height: H, fps: 30, background: INK });
  for (const src of [TALK, CAFE, STUDIO, PODCAST]) linkAsset(path.join(REPO, src), path.join(root, src));
  const cue = async <T = unknown>(name: string, args: Props) => await callTool(name, { project: root, ...args }) as T;
  const mattePrep: { item_id: string; backend: string; frames: number; cached: boolean; elapsed_ms: number }[] = [];
  const extract = async (item_id: string, settings: Props) => {
    const start = performance.now();
    const matte = await cue<MatteResult>("extract_matte", { item_id, ...settings });
    const { backend, frames, cached } = matte;
    mattePrep.push({ item_id, backend, frames, cached, elapsed_ms: Math.round(performance.now() - start) });
    return matte;
  };
  const edit = async (label: string, ops: Op[]) => {
    try { await cue("apply_edits", { ops, measure: false }); }
    catch (error) { throw new Error(`${label}: ${(error as Error).message}`, { cause: error }); }
    log(`${label} · ${ops.length} ops`);
  };
  const heard = await cue<HearResult>("media_hear", { file: TALK, provider: "compact-en" });
  if (heard.asr !== "local" || !heard.words.length) throw new Error("Expected local word-level recognition");
  log(`${heard.asr} ${heard.model} · ${heard.words.length} words`);

  // Let the silence edit ripple before deriving any dependent layers or caption times.
  const shots: Shot[] = [];
  for (const take of takes) {
    const { id, from, to, speed, top, cx } = take;
    const h = id === "hit" ? 1160 : 1320, w = h * 16 / 9;
    const duration_ms = Math.round((to - from) / speed);
    await edit(id, [
      { op: "add_shot", ref: id, id, duration_ms },
      { op: "add_frame", shot_id: id, id: id + "_stage", x: 0, y: 0, w: W, h: H, clip_content: true },
      layer(id, "add_video", id + "_bg", { src: TALK, src_in_ms: from, src_out_ms: to, speed, x: W / 2 - cx * w, y: top, w, h, fit: "fill", volume: 1, z: 0 }),
    ]);
    if (id === "fan") {
      const cut = await cue<{ removed_ms: number }>("cut_silences", { item_id: "fan_bg", min_pause_ms: 300, padding_ms: 92, sensitivity: 0.6 });
      if (cut.removed_ms <= 0) throw new Error("Expected a pause after “watch”");
      log(`cut_silences · ${cut.removed_ms} ms removed`);
    }
    const { project } = await cue<{ project: Project }>("project_read", { skip_assets: true });
    const shot = project.shots.at(-1)!;
    const stage = shot.items[0];
    if (stage.type !== "box" || stage.children?.[0]?.type !== "video") throw new Error("Expected the speaker in a frame");
    const bg = stage.children[0];
    const matte = await extract(bg.id, { erode_px: 1.65, feather_px: 1.25, temporal_smooth: 0.35 });
    log(`${id} · ${shot.duration_ms} ms, ${matte.frames} matte frames (${matte.cached ? "cached" : matte.backend})`);
    shots.push({ take, bg, matte, ms: shot.duration_ms });
  }
  return { cue, edit, heard, shots, extract, mattePrep };
}

// A single soft key and warm print stock across each exposure. Camera motion affects the whole sandwich.
function optics({ take: { id, top }, bg, ms }: Shot): Op[] {
  const faceY = (top + 0.36 * bg.h!) / H;
  const grade = {
    nodes: [
      { primaries: { exposure: -0.18, contrast: 1.09, saturation: 0.98, temperature: 0.13,
        lift: { g: 0.012, b: 0.016 }, gain: { r: 1.03, g: 1, b: 0.96 } } },
      { primaries: { exposure: 0.39, temperature: 0.07 },
        windows: [{ shape: "circle", x: 0.5, y: faceY, w: 0.42, h: 0.27, softness: 0.87 }] },
    ],
    film: { negative: "kodak-5219", print: "kodak-2383", halation: { amount: 0.15, radius: 7 } },
  };
  const camera = { shot_id: id, mode: "zoom" };
  const snap = id === "hook" ? 1.13 : 1.08;
  return [
    { op: "set_camera_rest", ...camera, zoom: snap },
    { op: "add_camera_move", ...camera, start_ms: 0, end_ms: 210, to_zoom: 1.012, ease: "expo-out" },
    { op: "add_camera_move", ...camera, start_ms: 210, end_ms: ms - 190, to_zoom: 1.047, ease: "linear" },
    { op: "add_camera_move", ...camera, start_ms: ms - 190, end_ms: ms, to_zoom: 1.011, ease: "ease-in" },
    { op: "set_effects", shot_id: id, effects: [
      { id: id + "_grade", type: "colorGrade", params: { grade } },
      { id: id + "_lens", type: "vignette", params: { intensity: 0.37, size: 0.68, softness: 0.64, center: [0.5, faceY] } },
      { id: id + "_grain", type: "filmGrain", params: { stock: "daylight", intensity: 0.067, size: 1.2 } },
      { id: id + "_shutter", type: "motionBlur", end_ms: 210, params: { shutter_angle: 320, samples: 12, camera: true } },
    ] },
    { op: "track_grade_window", effect_id: id + "_grade", node: 1, window: 0, video_item_id: bg.id, end_ms: ms - 1, step_ms: 150 },
  ];
}

const move = (item_id: string, prop: string, start_ms: number, end_ms: number, from: number, to: number, ease: unknown = "expo-out"): Op =>
  ({ op: "add_animation", item_id, prop, start_ms, end_ms, from, to, ease });
const patch = (item_id: string, set: Props): Op => ({ op: "update_item", item_id, set });
const ink = (s: string, id: string, content: string, y: number, size: number, props: Props = {}): Op =>
  layer(s, "add_text", id, { content, x: 100, y, w: 880, box: { sizing: "auto" }, z: 30,
    font: "Inter", size, weight: 590, letter_spacing: -size * 0.04, line_height: 1, align: "center", color: PAPER, ...props });
const script = { font: "Fraunces", weight: 520, font_axes: { opsz: 144, SOFT: 63, WONK: 1 }, italic: true, color: GOLD, rotation_deg: -7 };
const display = { font: "Anton", weight: 400, letter_spacing: -6, z: 10 };
const enter = (item_id: string, duration_ms = 190, slide_y = 34): Op => ({ op: "set_text_entrance", item_id,
  entrance: { duration_ms, slide_y, fade: true, blur_from: 7, easing: "expo-out", stagger_mode: "word", stagger_delay_ms: 34 } });
const leave = (item_id: string, duration_ms = 150): Op => ({ op: "set_text_exit", item_id,
  exit: { duration_ms, slide_y: -6, fade: true, blur_from: 5, easing: "expo-out" } });
const shadow = (item_id: string, blur = 18, y = 5, opacity = 0.5): Op => ({
  op: "add_shadow", item_id, type: "drop", x: 0, y, blur, spread: 0, color: "#120e04", opacity,
});

function draw(s: string, id: string, d: string, start_ms: number, length: number, color = PAPER, width = 2.6, props: Props = {}): Op[] {
  return [
    layer(s, "add_path", id, { d, view_box: [0, 0, W, H], x: 0, y: 0, w: W, h: H, start_ms, z: 30,
      fill: "transparent", stroke_color: color, stroke_width: width, stroke_cap: "round", stroke_join: "round", path_reveal: 0, ...props }),
    move(id, "path_reveal", start_ms, start_ms + length, 0, 1, "ease-out"),
  ];
}

function burst(s: string, id: string, x: number, y: number, t: number, color = GOLD): Op[] {
  const d = Array.from({ length: 7 }, (_, i) => {
    const a = -1.9 + i * 0.42, pt = (r: number) => [x + Math.cos(a) * r, y + Math.sin(a) * r].map(Math.round).join(" ");
    return `M ${pt(30)} L ${pt(i % 2 ? 59 : 82)}`;
  }).join(" ");
  return [...draw(s, id, d, t, 125, color, 3, { end_ms: t + 460 }), move(id, "opacity", t + 190, t + 460, 1, 0, "ease-out")];
}

// Extend a narrow strip of the set above the talent for real headroom, with no second location or generated scenery.
function backdrop({ take: { id: s, top }, bg }: Shot): Op[] {
  return [
    layer(s, "add_video", s + "_wall", { src: TALK, x: bg.x, y: 0, w: bg.w, h: top + 1, fit: "fill", muted: true, index: 0 }),
    patch(s + "_wall", { flip_y: true, pieces: bg.pieces }),
    { op: "set_crop", item_id: s + "_wall", bottom: 0.982 },
    layer(s, "add_shape", s + "_falloff", { kind: "rectangle", x: 0, y: 0, w: W, h: H, fill: "transparent" }),
    { op: "set_layer_fills", item_id: s + "_falloff", fills: [{ type: "gradient", gradient: { type: "linear", angle: 180, stops: [
      { position: 0, color: "#0c181dea" }, { position: 0.19, color: "#101c22a9" }, { position: 0.39, color: "#101c22ab" }, { position: 0.73, color: "#151c2014" }, { position: 1, color: "#151c2000" },
    ] } }] },
  ];
}

function foreground({ take: { id: s }, bg, matte, ms }: Shot): Op[] {
  const pose = { x: bg.x, y: bg.y, w: bg.w, h: bg.h, z: 20, fit: "fill", end_ms: ms, muted: true };
  return [
    layer(s, "add_video", s + "_matte", { src: matte.matte_src, ...pose }),
    layer(s, "add_video", s + "_subject", { src: TALK, ...pose }),
    patch(s + "_subject", { pieces: bg.pieces }),
    { op: "set_layer_matte", item_id: s + "_subject", source_id: s + "_matte", mode: "luma" },
    layer(s, "add_shape", s + "_shade", { kind: "rectangle", x: 0, y: 0, w: W, h: H, z: 21, fill: "transparent" }),
    { op: "set_layer_fills", item_id: s + "_shade", fills: [{ type: "gradient", gradient: { type: "linear", angle: 180, stops: [
      { position: 0.59, color: "#080f1300" }, { position: 0.75, color: "#080f1388" }, { position: s === "hook" ? 0.826 : s === "hit" ? 0.895 : 0.93, color: "#080f13" },
    ] } }] },
  ];
}

function impulse(id: string, t: number, split = false): Op[] {
  const end = t + 210;
  const fx = (type: string, params: Props) => ({ type, id: id + "_" + type, params, start_ms: t, end_ms: end });
  const decay = (type: string, dial: string, peak: number) => move(id, `fx:${type}.${dial}:${id}_${type}`, t, end, peak, 0, "ease-out");
  return [
    { op: "set_effects", item_id: id, effects: [
      fx("directionalBlur", { radius: 0, angle: split ? 0 : 90 }),
      ...(split ? [fx("chromaticAberration", { amount: 0, radial: false, angle: 0 }), fx("glitch", { amount: 0, scanlines: 0, rgb_shift: 23 })]
        : [fx("bloom", { intensity: 0, threshold: 0.32, radius: 0.43, tint: "#ffbd66", tone_map: "none", copies: 3 })]),
    ] },
    decay("directionalBlur", "radius", split ? 62 : 47),
    ...(split ? [decay("chromaticAberration", "amount", 22), decay("glitch", "amount", 0.25)] : [decay("bloom", "intensity", 3.7)]),
  ];
}

// Pick contiguous phrases from real token times, then map through trim, speed and the silence ripple.
function speech(shot: Shot, transcript: Word[]) {
  const words: Word[] = [];
  for (const w of transcript) {
    const start = sourceToTimeline(shot.bg, w.start_ms);
    if (start === null || start >= shot.ms - 40) continue;
    const end = sourceToTimeline(shot.bg, w.end_ms) ?? shot.ms;
    words.push({ text: w.text.replace(/'/g, "’"), start_ms: start, end_ms: Math.max(start + 20, end) });
  }
  return phrases(shot.take.id, words, shot.ms);
}

function phrases(s: string, words: Word[], ms: number) {
  const key = (word: string) => word.toLowerCase().replace(/[^a-z]/g, "");
  const find = (line: string) => {
    const tokens = line.split(" ").map(key);
    const i = words.findIndex((_, n) => tokens.every((token, j) => key(words[n + j]?.text ?? "") === token));
    if (i < 0) throw new Error(`No ASR cue for “${line}” in ${s}: ${words.map(w => w.text).join(" ")}`);
    return words.slice(i, i + tokens.length);
  };
  const at = (line: string, lead = 0) => Math.max(0, find(line)[0].start_ms - lead);
  const caption = (line: string, until: number, y: number, size = 57): Op[] => {
    const group = find(line);
    const id = s + "_line_" + group[0].start_ms;
    const start = Math.max(0, group[0].start_ms - 45);
    return [
      { op: "add_captions", id, shot_id: s, words: group, start_ms: start, end_ms: Math.min(ms, until),
        x: 150, y, w: 780, font: "Inter", size, weight: 610, max_words_per_line: 3, max_lines: 1, text_case: "none",
        style: "bold-pop", highlight: "pop", active_scale: 1.055, active_color: GOLD, color: PAPER, stroke: { width: 0, color: INK } },
      patch(id, { z: 30 }),
      move(id, "y", start, start + 116, y + 12, y),
      shadow(id, 13, 4, 0.73),
    ];
  };
  return { at, caption };
}

type Rhythm = ReturnType<typeof phrases>;
function hook(shot: Shot, { at }: Rhythm): Op[] {
  const s = "hook", hero = at("viral", 174), accent = at("never", 158);
  return [
    ...backdrop(shot),
    ink(s, "headline", "VIRAL", 414, 388, { ...display, start_ms: hero, end_ms: 2438 }),
    enter("headline", 185, 52), ...impulse("headline", hero),
    { op: "set_text_exit", item_id: "headline", exit: { duration_ms: 147, fade: true, blur_from: 9, easing: "expo-out" } },
    ...foreground(shot),
    ink(s, "accent", "never", 1288, 218, { ...script, start_ms: accent, end_ms: 2438 }),
    shadow("accent"), enter("accent", 201, 46), leave("accent"),
    move("accent", "fontAxis:wght", accent, accent + 720, 365, 545, "ease-out"),
    ...draw(s, "pointer", "M 858 813 C 986 946 968 1131 800 1205 L 815 1172 L 800 1205 L 835 1206", 703, 530, GOLD, 3, { end_ms: 2438 }),
    ...draw(s, "underline", "M 287 1528 Q 523 1478 778 1469 Q 725 1478 676 1486", accent + 130, 306, GOLD, 3, { end_ms: 2438 }),
    ...burst(s, "flash", 868, 429, hero + 65),
    ...optics(shot),
  ];
}

function hookSpeech({ at, caption }: Rhythm): Op[] {
  return [
    // The source cuts to a tighter camera at 3.920 s. Reframe every copy on the same native frame.
    ...["hook_bg", "hook_matte", "hook_subject"].flatMap(id => [
      move(id, "x", 2437, 2438, 540 - 0.409 * 1320 * 16 / 9, 540 - 0.437 * 1410 * 16 / 9),
      move(id, "y", 2437, 2438, 471, 184),
      move(id, "w", 2437, 2438, 1320 * 16 / 9, 1410 * 16 / 9),
      move(id, "h", 2437, 2438, 1320, 1410),
    ]),
    move("hook_wall", "h", 2437, 2438, 472, 185),
    move("hook_wall", "x", 2437, 2438, 540 - 0.409 * 1320 * 16 / 9, 540 - 0.437 * 1410 * 16 / 9),
    move("hook_wall", "w", 2437, 2438, 1320 * 16 / 9, 1410 * 16 / 9),
    ink("hook", "setup", "to go", 243, 54, { weight: 560, z: 10, letter_spacing: -1.5, start_ms: 70, end_ms: 2438 }),
    enter("setup", 165, 10), move("setup", "opacity", 2280, 2410, 1, 0, "linear"),
    ...draw("hook", "first_rule", "M 415 272 L 208 272 M 195 272 l -10 -10 l -10 10 l 10 10 Z M 665 272 L 872 272 M 885 272 l 10 -10 l 10 10 l -10 10 Z", 123, 364, PAPER, 2, { end_ms: 2438 }),
    ...caption("you have to", at("do something", 45), 1370, 75),
    ...caption("do something", at("that's", 45), 1370, 75),
    // Shift the reusable kicker to make room for the connector and carry it over the cut.
    patch("accent", { x: 194, w: 824, end_ms: 3000 }),
    patch("underline", { x: 66, end_ms: 3000 }),
    ink("hook", "connector", "that’s", 1425, 54, { x: 196, w: 216, start_ms: at("that's", 45), weight: 540, rotation_deg: -7 }),
    enter("connector", 150, 12), leave("connector"),
    ...caption("been done before", 3000, 1582, 58),
  ];
}

export const DEPTH_SLUG = "depth_sandwich_hero";
function blueprint(matte: MatteResult) {
  const bind = (item_id: string, field: string) => ({ item_id, field });
  return {
    shot_id: "hook", slug: DEPTH_SLUG, name: "Depth sandwich hero", overwrite: true, scope: "project",
    description: "A talking head crosses a condensed headline. Match new footage and luma matte at frame zero. Use a short, single-word headline and kicker.",
    slots: [
      { name: "footage", type: "footage", default: TALK, bind: ["hook_bg", "hook_wall", "hook_subject"].map(it => bind(it, "src")) },
      { name: "matte", type: "footage", default: matte.matte_src, bind: [bind("hook_matte", "src")] },
      { name: "headline", type: "text", default: "VIRAL", bind: [bind("headline", "content")] },
      { name: "accent_text", type: "text", default: "never", bind: [bind("accent", "content")] },
      { name: "accent_color", type: "color", default: GOLD,
        bind: [bind("accent", "color"), ...["pointer", "flash", "underline"].map(it => bind(it, "stroke.color"))] },
    ],
  };
}

const cards = [
  { src: PODCAST, trim: 3660, t: 245, out: 3030, x: 350, y: 185, w: 377, h: 560, angle: -2, arc: "M 716 1075 Q 147 889 350 185", crop: { bottom: 0.1 } },
  { src: CAFE, trim: 60, t: 465, out: 2890, x: 118, y: 377, w: 335, h: 467, angle: -13, arc: "M 428 1050 C 205 1020 -205 735 118 377", crop: { left: 0.14 } },
  { src: STUDIO, trim: 3170, t: 690, out: 2750, x: 634, y: 355, w: 330, h: 473, angle: 14, arc: "M 212 956 C 460 1190 1198 643 634 355", crop: { left: 0.36, top: 0.068, bottom: 0.07 } },
];

function card(c: typeof cards[number], index: number): Op[] {
  const { src, trim, t, out, x, y, w, h, angle } = c;
  const id = "print_" + index, clip = id + "_clip", end = out + 267;
  const position = { op: "add_animation", item_id: id, prop: "position" };
  return [
    layer("fan", "add_frame", id, { x, y, w, h, fill: PAPER, start_ms: t, end_ms: end }),
    patch(id, { z: 10 + index * 3 }),
    shadow(id, 30, 21, 0.58),
    layer("fan", "add_video", clip, { parent_id: id, src, src_in_ms: trim, fit: "cover", muted: true, x: 7, y: 7, w: w - 14, h: h - 14,
      start_ms: t, end_ms: end }),
    { op: "set_crop", item_id: clip, ...c.crop },
    { ...position, start_ms: t, end_ms: t + 456, path: { d: c.arc }, ease: "expo-out" },
    { ...position, start_ms: out, end_ms: end, path: { d: `M ${x} ${y} Q ${x + 132} ${y + 340} 381 962` }, ease: "ease-in" },
    move(id, "scale", t, t + 420, 0.42, 1, { spring: { stiffness: 199, damping: 19, mass: 1 } }),
    move(id, "scale", t + 420, out, 1, 1.033, "linear"),
    move(id, "scale", out, end, 1.033, 0.38, "ease-in"),
    move(id, "rotation_deg", t, t + 438, angle * 2.5 + 13, angle),
    move(id, "rotation_deg", t + 438, out, angle, angle - 2.2, "linear"),
    move(id, "rotation_deg", out, end, angle - 2.2, angle + 23, "ease-in"),
    move(id, "opacity", t, t + 96, 0, 1, "linear"),
    move(id, "opacity", end - 100, end, 1, 0, "linear"),
    ...impulse(id, t),
  ];
}

function fan(shot: Shot, { at, caption }: Rhythm): Op[] {
  const s = "fan", media = at("social", 117);
  return [
    ...backdrop(shot),
    ...draw(s, "orbit", "M 247 1060 C -230 664 334 -19 825 319 C 1018 457 1083 734 922 904", 108, 1116, GOLD, 2.5, { z: 7, end_ms: 3110 }),
    ...cards.flatMap(card),
    ...foreground(shot),
    ...draw(s, "scroll_arrow", "M 118 876 C 39 976 65 1148 194 1221 L 161 1217 L 194 1221 L 183 1193", 470, 342, GOLD, 3, { end_ms: 1396 }),
    ...burst(s, "tap", 198, 865, 1470, PAPER),
    ...caption("like when you're", at("scrolling", 45), 1410, 65),
    ...caption("scrolling through", media, 1410, 65),
    ink(s, "social", "social", 1433, 72, { x: 116, w: 260, start_ms: media, end_ms: 2230, weight: 520 }),
    ink(s, "media", "media", 1320, 225, { ...script, x: 353, w: 605, start_ms: media + 106, end_ms: 2230 }),
    enter("social"), enter("media"), leave("social"), leave("media"),
    shadow("media"), shadow("social"),
    ...draw(s, "media_sweep", "M 390 1555 Q 653 1509 913 1510", media + 188, 358, GOLD, 3, { end_ms: 2230 }),
    ...caption("to find a", at("video", 45), 1596, 52),
    ...caption("video to watch", shot.ms, 1415, 72),
    ...optics(shot),
  ];
}

function punchline(shot: Shot, { at, caption }: Rhythm): Op[] {
  const s = "hit", seen = at("seen", 118), beat = at("like", 45);
  const setup = at("i have", 70), slam = at("click", 147), thisAt = at("this", 65);
  return [
    ...backdrop(shot),
    ink(s, "first_half", "I’ve never", 262, 63, { end_ms: beat, z: 10 }),
    enter("first_half", 160, 19), leave("first_half", 121),
    ink(s, "seen", "SEEN", 455, 411, { ...display, start_ms: seen, end_ms: beat }),
    enter("seen", 187, 40), ...impulse("seen", seen), leave("seen"),
    ink(s, "i_have", "I have", 260, 64, { start_ms: setup, x: 146, w: 298, align: "left", z: 10 }),
    ink(s, "to", "to", 260, 64, { start_ms: at("to click", 76), x: 695, w: 238, align: "right", z: 10 }),
    enter("i_have", 178, 15), enter("to", 178, 15), leave("i_have"), leave("to"),
    ...draw(s, "bridge", "M 388 293 L 562 293 M 585 293 l 14 -14 l 14 14 l -14 14 Z M 636 293 L 808 293", setup + 102, 320, GOLD, 2.5),
    ink(s, "click", "CLICK", 460, 383, { ...display, color: GOLD, start_ms: slam }),
    move("click", "scale", slam, slam + 194, 0.73, 1, { spring: { stiffness: 271, damping: 21, mass: 1 } }),
    ...impulse("click", slam, true), leave("click"),
    ...foreground(shot),
    ink(s, "that", "that.", 1271, 230, { ...script, start_ms: at("that", 50), end_ms: beat }),
    enter("that"), shadow("that"), leave("that", 129),
    ...caption("like i", setup, 1385, 76),
    ...draw(s, "hand", "M 684 546 C 447 442 165 575 118 878 L 102 844 L 118 878 L 147 853", beat, 355, PAPER, 3, { end_ms: setup }),
    ink(s, "this", "this.", 1271, 236, { ...script, color: PAPER, start_ms: thisAt }),
    enter("this", 169, 30), shadow("this"), leave("this"),
    ...burst(s, "contact", 878, 460, slam + 127),
    ...draw(s, "click_sweep", "M 284 1535 Q 515 1459 794 1471", thisAt + 86, 342, GOLD, 3),
    ...caption("or i'm not", at("going", 45), 1580),
    ...caption("going to be", at("able", 45), 1580),
    ...caption("able to", at("sleep", 45), 1580),
    ...caption("sleep tonight", shot.ms, 1580),
    ...optics(shot),
  ];
}

// A physical print finish, cut on the last word to a held exposure from the same gesture.
// The register marks, rack focus, dot screen and push-in continue across the shutter.
type Assembly = Awaited<ReturnType<typeof assembly>>;
const printHold = 935;
async function closer({ cue, edit, heard, extract }: Assembly, ms: number) {
  const id = "close", from = 20100, to = 20848, hold = printHold;
  const pose = { x: -229, y: 549, w: 1696, h: 954, fit: "fill", end_ms: ms };
  const words = heard.words.filter(w => w.start_ms >= from && w.start_ms < to)
    .map(w => ({ text: w.text, start_ms: Math.round((w.start_ms - from) / 0.8), end_ms: Math.min(hold, Math.round((w.end_ms - from) / 0.8)) }));
  const { at } = phrases(id, words, ms);
  const remember = at("remember", 170), last = at("that", 95);
  await edit("closing exposure", [
    { op: "add_shot", ref: "close", id, duration_ms: ms },
    { op: "set_background", shot_id: id, background: { mode: "noise", base_color: "#f2e9d4", intensity: 0.095 } },
    { op: "add_frame", shot_id: id, id: "close_stage", x: 0, y: 0, w: W, h: H, clip_content: true },
    layer(id, "add_shape", "sun", { kind: "ellipse", fill: GOLD, x: 167, y: 632, w: 746, h: 746 }),
    move("sun", "scale", 0, 638, 0.32, 1, { spring: { stiffness: 136, damping: 18, mass: 1 } }),
    ...draw(id, "eclipse", "M 72 1179 C 90 948 454 751 762 740 C 1062 730 1050 1010 802 1171 C 486 1376 56 1374 72 1179 Z", 420, 2990, INK, 2.4),
    layer(id, "add_video", "print", { src: TALK, ...pose, src_in_ms: from, src_out_ms: to, speed: 0.8, volume: 1 }),
    patch("print", { pieces: [{ src_in_ms: from, src_out_ms: to, speed: 0.8 }, { src_in_ms: 20400, hold_ms: ms - hold }] }),
  ]);
  const mask = await extract("print", { erode_px: 2.45, feather_px: 1.35, temporal_smooth: 0.25 });
  await cue("create_custom_effect", {
    id: "cx_letterpress", name: "Letterpress", controls: [{ name: "dot", type: "float", min: 2, max: 14, default: 5.5 }],
    glsl: `vec4 effect(vec4 c, vec2 uv) {
      vec2 p = uv * u_res;
      vec3 rgb = lin2srgb(c.rgb / max(c.a, 0.0001));
      float value = smoothstep(0.025, 0.83, luma(rgb));
      vec2 q = rot2(0.31) * p / u_dot;
      float screen = dot(cos(q * 6.2831853), vec2(0.25)) + 0.5;
      float grain = hash12(floor(p)) - 0.5;
      float pattern = smoothstep(screen - 0.09, screen + 0.09, value + grain * 0.13);
      vec3 ink = mix(vec3(0.042,0.071,0.085),vec3(1.0,0.973,0.88),mix(value,pattern,0.39));
      return vec4(srgb2lin(ink) * c.a,c.a);
    }`,
  });
  await edit("closing print", [
    layer(id, "add_video", "close_mask", { src: mask.matte_src, ...pose, muted: true, index: 2 }),
    { op: "set_layer_matte", item_id: "print", source_id: "close_mask", mode: "luma" },
    // Preserve the top of the hair beyond the disc, trim the shoulders cleanly to its lower arc.
    { op: "set_layer_mask", item_id: "print", mask: { shape: "path", d: "M 396 456 A 373 373 0 0 0 1142 456 V 0 H 396 Z" } },
    { op: "set_effects", item_id: "print", effects: [{ id: "impression", type: "cx_letterpress", params: { dot: 5.6 } }] },
    ink(id, "promise", "you’re gonna", 254, 55, { weight: 560, color: INK }),
    enter("promise", 144, 13),
    ...draw(id, "register", "M 155 285 H 324 M 755 285 H 924 M 140 285 l -10 -10 l -10 10 l 10 10 Z M 940 285 l 10 -10 l 10 10 l -10 10 Z", 90, 399, INK, 2.5),
    { op: "add_text", shot_id: id, id: "remember", content: "REMEMBER", font: "Anton", size: 220, weight: 400,
      x: -20, y: 304, z: -300, w: 1120, box: { sizing: "auto" }, color: INK, letter_spacing: -4.4, line_height: 1, align: "center", start_ms: remember },
    enter("remember", 211, 66),
    ink(id, "period", "that.", 1360, 241, { ...script, color: INK, start_ms: last }), enter("period", 172, 16),
    move("period", "fontAxis:wght", last, ms, 417, 620, "ease-out"),
    ...draw(id, "signature", "M 302 1613 Q 490 1550 780 1541 Q 527 1568 362 1630", hold + 85, 706, GOLD, 3),
    ...burst(id, "spark", 754, 1424, last + 118, INK),
    ...draw(id, "dimple", "M 478 1699 L 515 1699 M 525 1699 l 15 -15 l 15 15 l -15 15 Z M 565 1699 L 602 1699", 2320, 935, INK, 2.2),
    { op: "set_camera_rest", shot_id: id, zoom: 1.024 },
    { op: "add_camera_move", shot_id: id, start_ms: 0, end_ms: ms, mode: "zoom", to_zoom: 1.067, ease: "linear" },
    { op: "set_effects", shot_id: id, effects: [
      { id: "press_focus", type: "depthOfField", end_ms: 1170, params: { focus_z: 0, aperture: 0.95, max_blur: 24, focal_range: 48, samples: 20 } },
      { id: "paper_grade", type: "colorGrade", params: { grade: {
        nodes: [{ primaries: { contrast: 1.045, temperature: 0.03 } },
          { primaries: { exposure: 0.16 }, windows: [{ shape: "circle", x: 0.52, y: 0.52, w: 0.30, h: 0.19, softness: 0.86 }] }],
        film: { negative: "kodak-5207", print: "kodak-2383", halation: { amount: 0.075, radius: 4 } },
      } } },
      { id: "paper_falloff", type: "vignette", params: { intensity: 0.23, size: 0.73 } },
      { id: "paper_grain", type: "filmGrain", params: { stock: "kodak-tri-x", intensity: 0.116, size: 1.55 } },
    ] },
    { op: "track_grade_window", effect_id: "paper_grade", node: 1, video_item_id: "print", step_ms: 100, end_ms: hold },
    { op: "add_animation", shot_id: id, prop: "fx:depthOfField.focus_z:press_focus", start_ms: remember, end_ms: 814, from: 0, to: -300, ease: "ease-in-out" },
    { op: "add_animation", shot_id: id, prop: "fx:depthOfField.aperture:press_focus", start_ms: 820, end_ms: 1150, from: 0.95, to: 0, ease: "ease-out" },
  ]);
}

async function soundtrack({ cue, edit, shots, heard }: Assembly) {
  type Sound = { name: string; src: string };
  const lib = await cue<{ result: { sounds: Sound[] } }>("search_sounds", { query: "", limit: 100 });
  const src = (name: string) => {
    const sound = lib.result.sounds.find(s => s.name === name);
    if (!sound) throw new Error(`Missing local sound ${name}`);
    return sound.src;
  };
  const ops: Op[] = [];
  let position = 0;
  // Slice the same continuous music file at the picture edits so each compressor listens
  // to the corresponding dialogue track. Open it back up across the printed tail.
  const parts = [...shots.map(s => ({ voice: s.bg.id, duration: s.ms, id: s.take.id })),
    { voice: "print", duration: printHold, id: "close" }, { voice: "", duration: 3600 - printHold, id: "tail" }];
  for (const { voice, duration, id } of parts) {
    const bed = "bed_" + id;
    ops.push(
      { op: "add_sound", id: bed, src: src("bed_pulse_120"), start_ms: position, trim_start_ms: position, trim_end_ms: position + duration,
        volume: voice ? 0.29 : 0.38, fade_in_ms: position === 0 ? 130 : 5, fade_out_ms: voice ? 5 : 655, category: "music" },
      { op: "set_audio_effects", sound_id: bed, eq: [{ type: "highpass", freq: 33 }, { type: "peak", freq: 2700, gain_db: -3.2, q: 1.2 }],
        ...(voice ? { compressor: { threshold_db: -26, ratio: 3.6, attack_ms: 7, release_ms: 210, sidechain_asset_id: voice } } : {}) },
    );
    if (voice) {
      ops.push(
        { op: "set_audio_mix", item_id: voice, fade_in_ms: 5, fade_out_ms: 18 },
        { op: "set_audio_effects", item_id: voice, voice: { preset: "podcast", amount: 0.58 } },
        { op: "bind_signal", shot_id: id, prop: "fx:vignette.intensity:" + (id === "close" ? "paper_falloff" : id + "_lens"),
          sound_id: bed, source: "beat_onsets", mode: "add", gain: 0.036, attack_ms: 12, release_ms: 175 },
      );
      if (id !== "close") {
        ops.push({ op: "bind_signal", shot_id: id, prop: `fx:colorGrade.grade.nodes.1.primaries.exposure:${id}_grade`,
          sound_id: voice, source: "speech_envelope", mode: "add", gain: 0.058, smooth_ms: 66, attack_ms: 40, release_ms: 205 });
      }
    }
    position += duration;
  }
  const peak = (id: string, asset: string, shot: string, t: number, volume: number, pan = 0): Op => ({
    op: "add_sound", id, src: src(asset), anchor_shot_id: shot, anchor_offset_ms: t, align: "peak", volume, pan,
  });
  const open = speech(shots[0], heard.words), hit = speech(shots[2], heard.words);
  ops.push(
    peak("air", "whoosh_fast", "hook", 64, 0.19),
    peak("word", "impact_thud", "hook", open.at("viral"), 0.21),
    peak("stroke", "paper_swipe", "hook", open.at("never"), 0.13),
    peak("fan_in", "whoosh_soft", "fan", 312, 0.21),
    ...cards.map(({ t, angle }, i) => peak("arrival_" + i, i === 1 ? "pop_bubble" : "pop_low", "fan", t + 188, 0.15, angle / 27)),
    peak("retract", "whoosh_reverse", "fan", 3060, 0.17),
    peak("seen_hit", "impact_punch", "hit", hit.at("seen"), 0.13),
    peak("anticipation", "riser_noise", "hit", hit.at("click", 124), 0.115),
    peak("mechanical", "click_mech", "hit", hit.at("click"), 0.36),
    peak("slam", "impact_boom", "hit", hit.at("click"), 0.20),
    peak("turn", "paper_swipe", "close", 20, 0.21),
    peak("print_lock", "click_mech", "close", printHold, 0.26),
    { op: "automate_audio", sound_id: "bed_tail", lane: "filterLowpass", keys: [
      { t: 0, v: 18000 }, { t: 445, v: 13600 }, { t: 1850, v: 1900, ease: "ease-in" }, { t: 2460, v: 275, ease: "ease-out" },
    ] },
  );
  if (position !== PROOF_TOTAL_MS) throw new Error("Picture and music durations diverged");
  await edit("sidechain, sync and optical modulation", ops);
}

export async function buildProof(root: string, log: Log = () => undefined) {
  const material = await assembly(root, log);
  const { cue, edit, heard, shots } = material;
  const timing = speech(shots[0], heard.words);
  await edit("hook depth", hook(shots[0], timing));
  await cue("save_blueprint", blueprint(shots[0].matte));
  await edit("hook speech", hookSpeech(timing));
  await edit("staggered B-roll", fan(shots[1], speech(shots[1], heard.words)));
  await edit("punchline", punchline(shots[2], speech(shots[2], heard.words)));
  const talk_ms = shots.reduce((n, s) => n + s.ms, 0);
  await closer(material, PROOF_TOTAL_MS - talk_ms);
  await soundtrack(material);
  return { words: heard.words.length, asr: heard.asr, model: heard.model, talk_ms, mattePrep: material.mattePrep };
}
