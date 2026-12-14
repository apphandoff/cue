// cue v0.2 — the animatable lane registry. One table drives op validation, math evaluation (rest values),
// bind_signal targets, explain_pose and get_op_reference.
import type { BoxItem, Item, ItemType, Shot, TextItem } from "./schema.js";

export type LaneKind = "number" | "color";
export interface LaneDef { name: string; kind: LaneKind; group: string; types: ItemType[] | "*"; min?: number; max?: number; doc: string }

const ALL = "*" as const;
const VISUAL: ItemType[] = ["video", "image", "text", "captions", "shape", "path", "icon", "box", "group", "comp", "component"];
const STROKED: ItemType[] = ["shape", "path", "box"];
const FILLED: ItemType[] = ["shape", "path", "box", "icon"];

const L = (name: string, group: string, types: ItemType[] | "*", doc: string, kind: LaneKind = "number", min?: number, max?: number): LaneDef => ({ name, kind, group, types, min, max, doc });

/** Static item lanes (77). */
export const ITEM_LANES: LaneDef[] = [
  // transform (16)
  L("x", "transform", ALL, "left edge, canvas px"), L("y", "transform", ALL, "top edge, canvas px"), L("z", "transform", ALL, "depth (toward camera +), px"),
  L("w", "transform", ALL, "width px"), L("h", "transform", ALL, "height px"),
  L("scale", "transform", ALL, "uniform scale multiplier"), L("scale_x", "transform", ALL, "x scale"), L("scale_y", "transform", ALL, "y scale"),
  L("rotation_deg", "transform", ALL, "2D rotation"), L("rotation_x_deg", "transform", ALL, "3D tilt around x"), L("rotation_y_deg", "transform", ALL, "3D turn around y"),
  L("skew_x_deg", "transform", ALL, "horizontal skew"), L("skew_y_deg", "transform", ALL, "vertical skew"),
  L("opacity", "transform", ALL, "0..1", "number", 0, 1), L("pivot_x", "transform", ALL, "pivot x as fraction of width (0..1)"), L("pivot_y", "transform", ALL, "pivot y as fraction of height (0..1)"),
  // filters (8)
  L("blur", "filter", VISUAL, "gaussian blur px", "number", 0), L("brightness", "filter", VISUAL, "1 = unchanged", "number", 0), L("contrast", "filter", VISUAL, "1 = unchanged", "number", 0),
  L("saturation", "filter", VISUAL, "1 = unchanged", "number", 0), L("hue_deg", "filter", VISUAL, "hue rotation"), L("grayscale", "filter", VISUAL, "0..1", "number", 0, 1),
  L("sepia", "filter", VISUAL, "0..1", "number", 0, 1), L("invert", "filter", VISUAL, "0..1", "number", 0, 1),
  // surface (12)
  L("radius", "surface", ["box", "shape"], "corner radius px", "number", 0), L("border_width", "surface", ["box"], "border px", "number", 0),
  L("border_color", "surface", ["box"], "border color", "color"), L("fill_color", "surface", FILLED, "primary fill color", "color"),
  L("stroke_color", "surface", STROKED, "stroke color", "color"), L("stroke_width", "surface", STROKED, "stroke px", "number", 0),
  L("stroke_opacity", "surface", STROKED, "0..1", "number", 0, 1), L("stroke_dash_offset", "surface", STROKED, "dash offset px (flow)"),
  L("draw_progress", "surface", ["shape"], "stroke draw-on 0..1", "number", 0, 1), L("path_reveal", "surface", ["path"], "path draw-on 0..1", "number", 0, 1),
  L("trim_start", "surface", ["shape", "path"], "stroke trim start 0..1", "number", 0, 1), L("trim_end", "surface", ["shape", "path"], "stroke trim end 0..1", "number", 0, 1),
  // text (9)
  L("color", "text", ["text", "icon", "captions"], "text/icon color", "color"), L("size", "text", ["text", "captions"], "font size px", "number", 1),
  L("letter_spacing", "text", ["text"], "tracking px"), L("line_height", "text", ["text"], "line height multiplier", "number", 0.1),
  L("word_spacing", "text", ["text"], "word spacing px"), L("text_reveal", "text", ["text"], "fraction of characters revealed 0..1", "number", 0, 1),
  L("text_stroke_width", "text", ["text"], "glyph stroke px", "number", 0), L("text_stroke_color", "text", ["text"], "glyph stroke color", "color"),
  L("weight", "text", ["text", "captions"], "font weight 100..1000 (variable fonts animate smoothly)", "number", 1, 1000),
  // audio (2)
  L("volume", "audio", ["video"], "clip volume 0..4", "number", 0, 4), L("pan", "audio", ["video"], "-1..1", "number", -1, 1),
  // mask/crop (8)
  L("mask_feather", "mask", ALL, "mask feather px", "number", 0), L("mask_inset", "mask", ALL, "mask inset px"), L("mask_expansion", "mask", ALL, "mask grow px"),
  L("mask_opacity", "mask", ALL, "0..1", "number", 0, 1), L("crop_top", "mask", ["video", "image"], "0..1", "number", 0, 1), L("crop_right", "mask", ["video", "image"], "0..1", "number", 0, 1),
  L("crop_bottom", "mask", ["video", "image"], "0..1", "number", 0, 1), L("crop_left", "mask", ["video", "image"], "0..1", "number", 0, 1),
  // layer fx (14)
  L("glow_intensity", "layer_fx", VISUAL, "layer glow 0..4", "number", 0), L("glow_radius", "layer_fx", VISUAL, "layer glow px", "number", 0),
  L("bloom_intensity", "layer_fx", VISUAL, "layer bloom", "number", 0), L("backdrop_blur", "layer_fx", VISUAL, "backdrop blur px", "number", 0),
  L("layer_blur", "layer_fx", VISUAL, "GPU layer blur px", "number", 0), L("glass_refraction", "layer_fx", VISUAL, "liquid glass refraction", "number", 0),
  L("glass_blur", "layer_fx", VISUAL, "liquid glass frost px", "number", 0), L("warp_amount", "layer_fx", VISUAL, "warp amount"),
  L("fabric_amount", "layer_fx", VISUAL, "fabric displacement", "number", 0), L("screen_amount", "layer_fx", VISUAL, "screen panel strength", "number", 0, 1),
  L("agent_glow_intensity", "layer_fx", VISUAL, "agent glow", "number", 0), L("spectrum_gain", "layer_fx", VISUAL, "spectrum gain", "number", 0),
  L("trails_length", "layer_fx", VISUAL, "trail length ms", "number", 10), L("exposure", "layer_fx", ["video", "image"], "stops (GPU)"),
  // instancing (2)
  L("arrange_progress", "mograph", ["box"], "global effector strength multiplier", "number", 0), L("time_offset_ms", "mograph", ["comp"], "precomp time offset"),
];

export const CAMERA_LANES = ["x", "y", "zoom", "dolly", "roll_deg", "orbit_x_deg", "orbit_y_deg", "pan_deg", "tilt_deg", "shake", "fov_deg"].map((c) => `camera:${c}`);
export const BG_KNOBS = ["speed", "waves", "focus", "glow", "shine", "angle", "dim", "blur", "grain", "drift", "intensity", "hue_deg"] as const;
export const SHOT_STATIC_LANES = [...CAMERA_LANES, ...BG_KNOBS.map((k) => `bg:${k}`), "time_scale"];

export const STATIC_LANE_COUNT = ITEM_LANES.length + SHOT_STATIC_LANES.length;

const byName = new Map(ITEM_LANES.map((l) => [l.name, l]));

export interface ResolvedLane { kind: LaneKind; rest: number | string; min?: number; max?: number }

const n = (v: unknown, d: number) => (typeof v === "number" ? v : d);

function fxParamRest(effects: Array<{ id: string; type: string; params: Record<string, unknown> }> | undefined, prop: string, defaults: (type: string, param: string) => number | string | undefined): ResolvedLane {
  // fx:<type>.<param>:<effectId>
  const m = /^fx:([A-Za-z0-9_]+)\.([A-Za-z0-9_.]+):(.+)$/.exec(prop);
  if (!m) throw new Error(`effect lane "${prop}" must look like fx:<type>.<param>:<effectId>`);
  const [, type, param, effId] = m;
  const eff = (effects ?? []).find((e) => e.id === effId);
  if (!eff) throw new Error(`lane "${prop}": no effect "${effId}" here (have: ${(effects ?? []).map((e) => e.id).join(", ") || "none"})`);
  if (eff.type !== type) throw new Error(`lane "${prop}": effect "${effId}" is a ${eff.type}, not ${type}`);
  const cur = getPath(eff.params, param);
  const def = defaults(type, param);
  const rest = cur !== undefined ? cur : def;
  if (rest === undefined) throw new Error(`lane "${prop}": ${type} has no animatable param "${param}"`);
  if (typeof rest !== "number" && typeof rest !== "string") throw new Error(`lane "${prop}": param "${param}" is not a number or color`);
  return { kind: typeof rest === "number" ? "number" : "color", rest };
}

export function getPath(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const k of dotted.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

export interface LaneContext {
  /** default value of an effect param (from the effect registry), used as the rest of fx:* lanes */
  fxDefault: (type: string, param: string) => number | string | undefined;
}

let laneCtx: LaneContext = { fxDefault: () => undefined };
export function setLaneContext(c: LaneContext): void { laneCtx = c; }

/** Resolve an item lane: kind + rest value. Throws a helpful error for unknown/inapplicable lanes. */
export function itemLane(it: Item, prop: string): ResolvedLane {
  const a = it as unknown as Record<string, unknown>;
  const def = byName.get(prop);
  if (def) {
    if (def.types !== "*" && !def.types.includes(it.type)) throw new Error(`lane "${prop}" does not apply to ${it.type} items (applies to: ${def.types.join(", ")})`);
    return { kind: def.kind, rest: staticRest(it, prop), min: def.min, max: def.max };
  }
  let m: RegExpExecArray | null;
  if ((m = /^fill(Color|Opacity|Exposure|GradientAngle):(.+)$/.exec(prop))) {
    const p = (it.fills ?? []).find((f) => f.id === m![2]);
    if (!p) throw new Error(`lane "${prop}": no fill "${m[2]}" on "${it.id}" (have: ${(it.fills ?? []).map((f) => f.id).join(", ") || "none"})`);
    switch (m[1]) {
      case "Color": if (p.type !== "solid") throw new Error(`lane "${prop}": fill "${p.id}" is ${p.type}, fillColor needs a solid paint`); return { kind: "color", rest: p.color! };
      case "Opacity": return { kind: "number", rest: p.opacity ?? 1, min: 0, max: 1 };
      case "Exposure": if (p.type !== "image") throw new Error(`lane "${prop}": fillExposure needs an image paint`); return { kind: "number", rest: p.image?.adjustments?.exposure ?? 0 };
      case "GradientAngle": if (p.type !== "gradient") throw new Error(`lane "${prop}": fillGradientAngle needs a gradient paint`); return { kind: "number", rest: p.gradient?.angle ?? 180 };
    }
  }
  if ((m = /^fillStop(Color|Position):(.+)\.(\d+)$/.exec(prop))) {
    const p = (it.fills ?? []).find((f) => f.id === m![2]);
    const stop = p?.gradient?.stops?.[Number(m[3])];
    if (!p || !stop) throw new Error(`lane "${prop}": no gradient fill "${m[2]}" with stop ${m[3]} on "${it.id}"`);
    return m[1] === "Color" ? { kind: "color", rest: stop.color } : { kind: "number", rest: stop.position, min: 0, max: 1 };
  }
  if ((m = /^shadow_(x|y|blur|spread|opacity|color):(.+)$/.exec(prop))) {
    const s = (it.shadows ?? []).find((x) => x.id === m![2]);
    if (!s) throw new Error(`lane "${prop}": no shadow "${m[2]}" on "${it.id}" (have: ${(it.shadows ?? []).map((x) => x.id).join(", ") || "none"})`);
    const v = (s as Record<string, unknown>)[m[1]];
    return m[1] === "color" ? { kind: "color", rest: String(v ?? "#000000") } : { kind: "number", rest: n(v, 0) };
  }
  if ((m = /^fontAxis:([A-Za-z]{4})$/.exec(prop))) {
    if (it.type !== "text") throw new Error(`lane "${prop}" only applies to text items`);
    const t = it as TextItem;
    const tag = m[1];
    const rest = t.font_axes?.[tag] ?? (tag === "wght" ? t.weight ?? 400 : tag === "wdth" ? 100 : tag === "opsz" ? t.size : tag === "slnt" ? 0 : tag === "ital" ? 0 : 0);
    return { kind: "number", rest };
  }
  if (prop.startsWith("fx:")) {
    return fxParamRest(it.effects, prop, laneCtx.fxDefault);
  }
  throw new Error(`unknown lane "${prop}" for ${it.type} item "${it.id}" (see get_op_reference lanes)`);
}

function staticRest(it: Item, prop: string): number | string {
  const a = it as unknown as Record<string, unknown>;
  const f = (it.filters ?? {}) as Record<string, number | undefined>;
  const fx = it.layer_fx ?? {};
  const st = (a.stroke ?? {}) as Record<string, unknown>;
  switch (prop) {
    case "x": case "y": return n(a[prop], 0);
    case "z": return n(a.z, 0);
    case "w": return n(a.w, 0);
    case "h": return n(a.h, 0);
    case "scale": return 1;
    case "scale_x": case "scale_y": return n(a[prop], 1);
    case "rotation_deg": case "rotation_x_deg": case "rotation_y_deg": case "skew_x_deg": case "skew_y_deg": return n(a[prop], 0);
    case "opacity": return n(a.opacity, 1);
    case "pivot_x": case "pivot_y": {
      const pv = it.pivot;
      if (Array.isArray(pv)) return prop === "pivot_x" ? pv[0] : pv[1];
      const s = String(pv ?? "center");
      if (prop === "pivot_x") return s.includes("left") ? 0 : s.includes("right") ? 1 : 0.5;
      return s.includes("top") ? 0 : s.includes("bottom") ? 1 : 0.5;
    }
    case "blur": return n(f.blur, 0);
    case "brightness": case "contrast": case "saturation": return n(f[prop], 1);
    case "hue_deg": case "grayscale": case "sepia": case "invert": return n(f[prop], 0);
    case "radius": return n(a.radius ?? a.corner_radius, 0);
    case "border_width": return n(a.border_width, 0);
    case "border_color": return String(a.border_color ?? "#00000000");
    case "fill_color": return String(a.fill ?? a.color ?? "#00000000");
    case "stroke_color": return String(st.color ?? (it.type === "box" ? a.border_color ?? "#ffffff" : "#ffffff"));
    case "stroke_width": return n(st.width ?? (it.type === "box" ? a.border_width : undefined), 0);
    case "stroke_opacity": return n(st.opacity, 1);
    case "stroke_dash_offset": return 0;
    case "draw_progress": return n(a.draw_progress, 1);
    case "path_reveal": return n(a.path_reveal, 1);
    case "trim_start": return 0;
    case "trim_end": return 1;
    case "color": return String(a.color ?? "#ffffff");
    case "size": return n(a.size, 16);
    case "letter_spacing": case "word_spacing": return n(a[prop], 0);
    case "line_height": return n(a.line_height, 1.15);
    case "text_reveal": return 1;
    case "text_stroke_width": return n((a.stroke as Record<string, unknown> | undefined)?.width, 0);
    case "text_stroke_color": return String((a.stroke as Record<string, unknown> | undefined)?.color ?? "#000000");
    case "weight": return n(a.weight, it.type === "captions" ? 800 : 600);
    case "volume": return n((a.audio as Record<string, unknown> | undefined)?.volume, 1);
    case "pan": return n((a.audio as Record<string, unknown> | undefined)?.pan, 0);
    case "mask_feather": return n(it.mask?.feather, 0);
    case "mask_inset": return n(it.mask?.inset, 0);
    case "mask_expansion": return n(it.mask?.expansion, 0);
    case "mask_opacity": return n(it.mask?.opacity, 1);
    case "crop_top": case "crop_right": case "crop_bottom": case "crop_left": return n((it.crop as Record<string, number> | undefined)?.[prop.slice(5)], 0);
    case "glow_intensity": return n(fx.glow?.intensity, 0);
    case "glow_radius": return n(fx.glow?.radius, 24);
    case "bloom_intensity": return n(fx.bloom?.intensity, 0);
    case "backdrop_blur": return n(fx.backdrop_blur, 0);
    case "layer_blur": return n(fx.layer_blur, 0);
    case "glass_refraction": return n(fx.liquid_glass?.refraction, 0);
    case "glass_blur": return n(fx.liquid_glass?.blur, 0);
    case "warp_amount": return n(fx.warp?.amount, 0);
    case "fabric_amount": return n(fx.fabric?.amount, 0);
    case "screen_amount": return n(fx.screen?.amount, 0);
    case "agent_glow_intensity": return n(fx.agent_glow?.intensity, 0);
    case "spectrum_gain": return n(fx.spectrum?.gain, 1);
    case "trails_length": return n(fx.trails?.length_ms, 200);
    case "exposure": return 0;
    case "arrange_progress": return 1;
    case "time_offset_ms": return n(a.time_offset_ms, 0);
  }
  return 0;
}

const CAM_REST: Record<string, number> = { x: 0, y: 0, zoom: 1, dolly: 0, roll_deg: 0, orbit_x_deg: 0, orbit_y_deg: 0, pan_deg: 0, tilt_deg: 0, shake: 0, fov_deg: 40 };
const BG_REST: Record<string, number> = { speed: 1, waves: 1, focus: 1, glow: 0.6, shine: 0.6, angle: 0, dim: 0, blur: 0, grain: 0, drift: 0, intensity: 0.15, hue_deg: 0 };

/** Resolve a shot lane (camera:*, bg:*, fx:*, time_scale). */
export function shotLane(s: Shot, prop: string): ResolvedLane {
  let m: RegExpExecArray | null;
  if ((m = /^camera:(.+)$/.exec(prop))) {
    if (!(m[1] in CAM_REST)) throw new Error(`unknown camera channel "${m[1]}" (have: ${Object.keys(CAM_REST).join(", ")})`);
    const r = (s.camera?.rest ?? {}) as Record<string, number | undefined>;
    return { kind: "number", rest: r[m[1]] ?? CAM_REST[m[1]] };
  }
  if ((m = /^bg:(.+)$/.exec(prop))) {
    if (!(m[1] in BG_REST)) throw new Error(`unknown background knob "${m[1]}" (have: ${Object.keys(BG_REST).join(", ")})`);
    const bg = typeof s.background === "object" ? (s.background as Record<string, unknown>) : {};
    return { kind: "number", rest: n(bg[m[1]], BG_REST[m[1]]) };
  }
  if (prop === "time_scale") return { kind: "number", rest: 1, min: 0 };
  if (prop.startsWith("fx:")) return fxParamRest(s.effects, prop, laneCtx.fxDefault);
  throw new Error(`unknown shot lane "${prop}" (shot lanes: camera:<channel>, bg:<knob>, fx:<type>.<param>:<effectId>, time_scale)`);
}

export const isColorLane = (r: ResolvedLane) => r.kind === "color";

export function laneReference() {
  return {
    item_lanes: ITEM_LANES.map((l) => ({ name: l.name, kind: l.kind, group: l.group, applies_to: l.types, doc: l.doc })),
    dynamic_item_lanes: [
      "fillColor:<paintId>", "fillOpacity:<paintId>", "fillExposure:<paintId>", "fillGradientAngle:<paintId>",
      "fillStopColor:<paintId>.<stopIndex>", "fillStopPosition:<paintId>.<stopIndex>",
      "shadow_x|shadow_y|shadow_blur|shadow_spread|shadow_opacity|shadow_color:<shadowId>",
      "fontAxis:<4-letter tag>", "fx:<effectType>.<param>:<effectId>", "position (spatial path move)",
    ],
    shot_lanes: SHOT_STATIC_LANES,
    static_count: STATIC_LANE_COUNT,
  };
}

export type { BoxItem };
