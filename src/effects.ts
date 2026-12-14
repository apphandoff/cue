// cue v0.2 — the GPU effect registry: all 34 built-in effects with full dial definitions, the colorGrade node graph,
// 19 camera/HDR input transforms, film stocks, 24 looks, 16 shader backdrops, and custom GLSL (cx_*) contracts.
// Ops validate against this table; the renderer uploads params as uniforms named u_<param>.
import { z } from "zod";
import { isColor } from "./color.js";
import { setLaneContext } from "./lanes.js";
import type { CustomEffect, Effect } from "./schema.js";
import { SHADER_PRESETS } from "./schema.js";

export type ParamDef =
  | { name: string; type: "number"; default: number; min: number; max: number; doc?: string }
  | { name: string; type: "int"; default: number; min: number; max: number; doc?: string }
  | { name: string; type: "color"; default: string; doc?: string }
  | { name: string; type: "enum"; default: string; options: readonly string[]; doc?: string }
  | { name: string; type: "bool"; default: boolean; doc?: string }
  | { name: string; type: "vec2"; default: [number, number]; doc?: string }
  | { name: string; type: "string"; default: string; doc?: string }
  | { name: string; type: "object"; default: unknown; schema: z.ZodType; doc?: string };

const N = (name: string, def: number, min: number, max: number, doc?: string): ParamDef => ({ name, type: "number", default: def, min, max, doc });
const I = (name: string, def: number, min: number, max: number, doc?: string): ParamDef => ({ name, type: "int", default: def, min, max, doc });
const C = (name: string, def: string, doc?: string): ParamDef => ({ name, type: "color", default: def, doc });
const E = (name: string, def: string, options: readonly string[], doc?: string): ParamDef => ({ name, type: "enum", default: def, options, doc });
const B = (name: string, def: boolean, doc?: string): ParamDef => ({ name, type: "bool", default: def, doc });
const V = (name: string, def: [number, number], doc?: string): ParamDef => ({ name, type: "vec2", default: def, doc });
const S = (name: string, def: string, doc?: string): ParamDef => ({ name, type: "string", default: def, doc });

// ───────────────────────────── color science tables ─────────────────────────────

export const INPUT_SPACES = [
  "srgb", "rec709", "linear", "slog2", "slog3", "logc3", "logc4", "vlog", "clog", "clog2", "clog3",
  "redlog3g10", "redlogfilm", "applelog", "flog", "flog2", "nlog", "hlg", "pq",
] as const; // 19
export const OUTPUT_TRANSFORMS = ["auto", "drt", "film", "lut", "none"] as const;
export const FILM_NEGATIVES = ["kodak-5219", "kodak-5207", "kodak-5203", "fuji-eterna-500"] as const;
export const FILM_PRINTS = ["kodak-2383", "kodak-2393", "fuji-3513", "bleach-print"] as const;
export const GRAIN_STOCKS = ["daylight", "tungsten", "kodak-5219", "kodak-5207", "fuji-eterna", "ilford-hp5", "kodak-tri-x"] as const; // 7
export const BLOOM_SHAPES = ["round", "star", "streak", "anamorphic", "cross", "hexagon", "drip", "dots", "image"] as const; // 9
export const BOKEH_SHAPES = ["spherical", "anamorphic", "vintage", "portrait"] as const; // 4
export const CURVE_NAMES = ["master", "red", "green", "blue", "hue_vs_hue", "hue_vs_sat", "hue_vs_lum", "lum_vs_sat", "sat_vs_sat"] as const; // 9
export const GRADIENT_MAP_PRESETS = ["duotone-blue", "sunset", "noir", "mint", "infrared"] as const; // 5

const curvePts = z.array(z.tuple([z.number().min(0).max(1), z.number().min(-1).max(2)])).min(2).max(16);
const rgbm = z.strictObject({ r: z.number().optional(), g: z.number().optional(), b: z.number().optional(), m: z.number().optional() });

export const GradeWindowSchema = z.strictObject({
  id: z.string().optional(),
  shape: z.enum(["circle", "linear", "rectangle", "polygon"]),
  x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive(),
  rotation_deg: z.number().optional(), softness: z.number().min(0).max(1).optional(), invert: z.boolean().optional(),
  points: z.array(z.tuple([z.number(), z.number()])).min(3).max(16).optional(),
  track: z.array(z.strictObject({ t: z.number().int().nonnegative(), x: z.number(), y: z.number(), scale: z.number().positive().optional(), rotation_deg: z.number().optional() })).max(2000).optional(),
});
export type GradeWindow = z.infer<typeof GradeWindowSchema>;

export const GradeNodeSchema = z.strictObject({
  id: z.string().optional(),
  enabled: z.boolean().optional(),
  mix: z.number().min(0).max(1).optional(),
  primaries: z.strictObject({
    exposure: z.number().min(-6).max(6).optional(), contrast: z.number().min(0).max(3).optional(), pivot: z.number().min(0).max(1).optional(),
    saturation: z.number().min(0).max(3).optional(), vibrance: z.number().min(-1).max(1).optional(),
    temperature: z.number().min(-1).max(1).optional(), tint: z.number().min(-1).max(1).optional(), hue_deg: z.number().optional(),
    lift: rgbm.optional(), gamma: rgbm.optional(), gain: rgbm.optional(), offset: rgbm.optional(),
    highlights: z.number().min(-1).max(1).optional(), shadows: z.number().min(-1).max(1).optional(),
  }).optional(),
  curves: z.partialRecord(z.enum(CURVE_NAMES), curvePts).optional(),
  qualifier: z.strictObject({
    hue: z.tuple([z.number(), z.number()]).optional(), chroma: z.tuple([z.number(), z.number()]).optional(), lightness: z.tuple([z.number(), z.number()]).optional(),
    softness: z.number().min(0).max(1).optional(), invert: z.boolean().optional(), show_matte: z.boolean().optional(),
  }).optional(),
  windows: z.array(GradeWindowSchema).max(8).optional(),
  cleanup: z.strictObject({ blur: z.number().min(0).max(1).optional(), shrink: z.number().min(-1).max(1).optional() }).optional(),
});
export type GradeNode = z.infer<typeof GradeNodeSchema>;

export const ColorGradeSchema = z.strictObject({
  input: z.enum(INPUT_SPACES).optional(),
  noise_reduction: z.number().min(0).max(1).optional(),
  nodes: z.array(GradeNodeSchema).max(8).optional(),
  output: z.strictObject({ transform: z.enum(OUTPUT_TRANSFORMS), exposure: z.number().min(-4).max(4).optional(), white_point: z.number().min(0.5).max(16).optional() }).optional(),
  film: z.strictObject({
    negative: z.enum(FILM_NEGATIVES), print: z.enum(FILM_PRINTS),
    printer_lights: z.strictObject({ r: z.number().min(-12).max(12).optional(), g: z.number().min(-12).max(12).optional(), b: z.number().min(-12).max(12).optional(), density: z.number().min(-12).max(12).optional() }).optional(),
    bleach: z.number().min(0).max(1).optional(),
    halation: z.strictObject({ amount: z.number().min(0).max(2), radius: z.number().min(0).max(200).optional(), color: z.string().optional() }).optional(),
  }).optional(),
  look_lut: z.string().optional(),
  look_lut_mix: z.number().min(0).max(1).optional(),
  mix: z.number().min(0).max(1).optional(),
});
export type ColorGrade = z.infer<typeof ColorGradeSchema>;

// ───────────────────────────── the 34 effects ─────────────────────────────

export const EFFECTS: Record<string, { params: ParamDef[]; doc: string; scope?: "post" | "plate" | "time" }> = {
  depthOfField: { doc: "2.5D depth of field from layer z (per-plate circle of confusion) with 4 bokeh kernels", scope: "plate", params: [
    E("bokeh", "spherical", BOKEH_SHAPES), N("focus_z", 0, -5000, 5000, "depth in focus (px)"), N("aperture", 0.5, 0, 1), N("max_blur", 24, 0, 96),
    N("focal_range", 60, 0, 4000), N("anamorphic_ratio", 1.8, 1, 3), N("cat_eye", 0.4, 0, 1), N("highlight_boost", 1, 0, 4), V("portrait_center", [0.5, 0.42]), N("portrait_radius", 0.28, 0.05, 1), I("samples", 32, 8, 64),
  ] },
  bloom: { doc: "HDR bloom on linear light with threshold/knee, 9 kernel shapes, tone mapping and dispersion", params: [
    E("mode", "classic", ["classic", "deep"]), E("shape", "round", BLOOM_SHAPES), N("intensity", 0.8, 0, 4), N("threshold", 0.8, 0, 2), N("knee", 0.3, 0, 1),
    N("radius", 0.5, 0, 1), I("copies", 6, 1, 12), E("tone_map", "soft", ["none", "soft", "filmic", "burn"]), N("dispersion", 0, 0, 1), C("tint", "#ffffff"), N("angle", 0, -180, 180), S("image_src", ""),
  ] },
  atmosphere: { doc: "volumetric fog/mist/haze with height falloff and drifting noise, depth-aware", params: [
    E("kind", "haze", ["fog", "mist", "haze", "mistHeight"]), N("density", 0.3, 0, 1), C("color", "#c8d2e0"), N("height", 0.5, 0, 1), N("falloff", 0.5, 0, 1), N("noise", 0.4, 0, 1), N("speed", 0.4, 0, 3), N("depth_mix", 0.5, 0, 1),
  ] },
  vignette: { doc: "optical vignette", params: [N("intensity", 0.4, 0, 1), N("size", 0.55, 0, 1), N("softness", 0.45, 0, 1), N("roundness", 0.5, 0, 1), C("color", "#000000"), V("center", [0.5, 0.5])] },
  motionBlur: { doc: "true per-layer motion blur from the pose delta across the shutter (rigid affine sampling)", scope: "plate", params: [N("shutter_angle", 180, 0, 360), I("samples", 12, 1, 32), B("camera", true)] },
  chromaticAberration: { doc: "lateral chromatic aberration", params: [N("amount", 4, 0, 60), V("center", [0.5, 0.5]), B("radial", true), N("angle", 0, -180, 180)] },
  filmGrain: { doc: "film grain with 7 stocks, tone zones, 4 blend modes, rate and per-channel chroma", params: [
    E("stock", "daylight", GRAIN_STOCKS), N("intensity", 0.25, 0, 1), N("size", 1.2, 0.5, 4), N("shadows", 1, 0, 2), N("midtones", 1, 0, 2), N("highlights", 0.6, 0, 2),
    E("blend", "overlay", ["overlay", "soft-light", "add", "multiply"]), N("rate", 24, 1, 60), N("chroma", 0.15, 0, 1), I("seed", 1, 0, 9999),
  ] },
  ghost: { doc: "lens ghosts mirrored through the optical center", params: [I("copies", 3, 1, 8), N("spacing", 0.35, 0, 1), N("intensity", 0.3, 0, 2), N("threshold", 0.9, 0, 2), N("dispersion", 0.3, 0, 1), C("tint", "#ffd9b0")] },
  colorGrade: { doc: "node-graph grade: 19 input CSTs, primaries, 9 curves, OkLCh qualifier, 8 tracked windows, film negative/print/halation, .cube LUT, DRT", params: [
    { name: "grade", type: "object", default: {}, schema: ColorGradeSchema },
  ] },
  gradientMap: { doc: "luminance → gradient", params: [E("preset", "duotone-blue", GRADIENT_MAP_PRESETS), C("shadow", ""), C("highlight", ""), N("mix", 1, 0, 1)] },
  edgeFade: { doc: "feather the frame edges to transparent/background", params: [N("amount", 80, 0, 1000), B("top", true), B("right", true), B("bottom", true), B("left", true)] },
  glitch: { doc: "digital block glitch with RGB tearing and scanlines", params: [N("amount", 0.5, 0, 1), N("block_size", 48, 4, 400), N("speed", 8, 0, 60), N("rgb_shift", 12, 0, 120), N("scanlines", 0.2, 0, 1), I("seed", 1, 0, 9999)] },
  fisheye: { doc: "fisheye barrel projection", params: [N("amount", 0.5, -1, 1), V("center", [0.5, 0.5])] },
  lensDistortion: { doc: "Brown–Conrady radial distortion", params: [N("k1", -0.15, -1, 1), N("k2", 0.02, -1, 1), N("scale", 1, 0.5, 2), V("center", [0.5, 0.5])] },
  displace: { doc: "noise or map-driven displacement", params: [N("amount", 24, 0, 400), N("scale", 3, 0.1, 50), N("speed", 0.5, 0, 10), N("angle", 0, -180, 180), I("seed", 1, 0, 9999)] },
  glass: { doc: "refractive glass pane", params: [E("pattern", "ribbed", ["ripple", "ribbed", "frosted", "pebble"]), N("refraction", 30, 0, 200), N("blur", 4, 0, 60), N("scale", 24, 2, 400), N("angle", 0, -180, 180), N("highlight", 0.3, 0, 2)] },
  transform: { doc: "post transform", params: [N("x", 0, -8192, 8192), N("y", 0, -8192, 8192), N("scale", 1, 0.01, 20), N("rotation_deg", 0, -3600, 3600), V("anchor", [0.5, 0.5]), N("opacity", 1, 0, 1)] },
  blur: { doc: "gaussian blur", params: [N("radius", 12, 0, 200)] },
  directionalBlur: { doc: "linear motion-style blur", params: [N("radius", 24, 0, 400), N("angle", 0, -180, 180)] },
  glow: { doc: "soft glow of bright areas", params: [N("radius", 30, 0, 300), N("intensity", 0.8, 0, 4), N("threshold", 0.6, 0, 1), C("color", "#ffffff")] },
  levels: { doc: "input/output levels + gamma", params: [N("in_black", 0, 0, 1), N("in_white", 1, 0, 1), N("gamma", 1, 0.1, 10), N("out_black", 0, 0, 1), N("out_white", 1, 0, 1)] },
  tint: { doc: "luminance-preserving tint", params: [C("color", "#ff9f43"), N("amount", 0.3, 0, 1)] },
  fill: { doc: "alpha-preserving solid fill", params: [C("color", "#ffffff"), N("amount", 1, 0, 1)] },
  brightness: { doc: "add brightness", params: [N("amount", 0, -1, 1)] },
  contrast: { doc: "contrast around pivot", params: [N("amount", 1, 0, 3), N("pivot", 0.5, 0, 1)] },
  grayscale: { doc: "desaturate", params: [N("amount", 1, 0, 1)] },
  hueRotate: { doc: "OkLCh hue rotation", params: [N("degrees", 0, -360, 360)] },
  invert: { doc: "invert", params: [N("amount", 1, 0, 1)] },
  saturate: { doc: "saturation", params: [N("amount", 1.2, 0, 3)] },
  sepia: { doc: "sepia tone", params: [N("amount", 1, 0, 1)] },
  channels: { doc: "RGB channel mixer", params: [N("rr", 1, -2, 2), N("rg", 0, -2, 2), N("rb", 0, -2, 2), N("gr", 0, -2, 2), N("gg", 1, -2, 2), N("gb", 0, -2, 2), N("br", 0, -2, 2), N("bg", 0, -2, 2), N("bb", 1, -2, 2)] },
  rgbSplit: { doc: "directional RGB split", params: [N("amount", 8, 0, 200), N("angle", 0, -180, 180), N("speed", 0, 0, 20)] },
  gradientWipe: { doc: "luma/gradient-driven wipe", params: [N("progress", 0.5, 0, 1), N("softness", 0.1, 0, 1), N("angle", 0, -180, 180), B("invert", false)] },
  stopMotion: { doc: "hold every N frames with per-hold jitter (time-quantizes the shot)", scope: "time", params: [I("hold", 2, 2, 12), N("jitter", 1.5, 0, 20)] },
};
export const EFFECT_TYPES = Object.keys(EFFECTS);
if (EFFECT_TYPES.length !== 34) throw new Error(`effect registry has ${EFFECT_TYPES.length} effects, expected 34`);

// ───────────────────────────── shader backdrops ─────────────────────────────

export const SHADER_DEFAULT_COLORS: Record<string, string[]> = {
  silk: ["#0b1026", "#2a3cff", "#9b5cff", "#ff7ab6"], undertones: ["#0d0d12", "#3a2a5e", "#e06c75", "#f2c14e"],
  mosaic: ["#101820", "#1f6feb", "#58a6ff", "#f78166"], meshGradient: ["#ff9a8b", "#ff6a88", "#7b5cff", "#2bd2ff"],
  warp: ["#05060a", "#4338ca", "#06b6d4", "#f472b6"], grainGradient: ["#1b1b3a", "#693668", "#a74482", "#f84aa7"],
  prism: ["#0a0a0f", "#ff3cac", "#784ba0", "#2b86c5"], halo: ["#030308", "#1e3a8a", "#60a5fa", "#fde68a"],
  shift: ["#0f172a", "#10b981", "#3b82f6", "#f59e0b"], lineScreen: ["#0b0b0b", "#f5f5f5"],
  dotMatrix: ["#090909", "#22d3ee"], watercolor: ["#f7f3e9", "#9ec5e8", "#f4a6a6", "#a8d5ba"],
  voxels: ["#0a0a14", "#7c3aed", "#22d3ee", "#f43f5e"], acrylic: ["#140b08", "#ff6b35", "#f7c59f", "#efefd0"],
  geode: ["#120d1f", "#6d28d9", "#14b8a6", "#f0abfc"], stipple: ["#fdf2f4", "#e11d48"],
};
export const ACRYLIC_PALETTES: Record<string, string[]> = {
  ember: ["#140b08", "#ff6b35", "#f7c59f", "#ffd166"], coral: ["#1a0f14", "#ff6f61", "#ffb5a7", "#fcd5ce"],
  rust: ["#120a06", "#b7410e", "#e07a5f", "#f2cc8f"], opal: ["#0e1116", "#a8dadc", "#f1faee", "#e5989b"], umber: ["#0f0b08", "#635147", "#a47551", "#d4a373"],
};
export const STIPPLE_PALETTES: Record<string, string[]> = { blush: ["#fdf2f4", "#e11d48"], moss: ["#f1f5e9", "#3f6212"], citrus: ["#fffbeb", "#ea580c"] };
export const SHADER_KNOBS = ["speed", "waves", "focus", "glow", "shine", "angle"] as const;
export { SHADER_PRESETS };

// ───────────────────────────── looks ─────────────────────────────

type LookDef = { doc: string; grade: ColorGrade; extra?: Array<{ type: string; params: Record<string, unknown> }> };
const prim = (p: NonNullable<GradeNode["primaries"]>, curves?: GradeNode["curves"]): GradeNode => ({ primaries: p, ...(curves ? { curves } : {}) });
export const LOOKS: Record<string, LookDef> = {
  cinema: { doc: "teal shadows, warm skin, soft filmic roll-off", grade: { nodes: [prim({ contrast: 1.12, saturation: 1.05, lift: { b: 0.025, g: 0.01 }, gain: { r: 1.04, g: 1.0, b: 0.96 } }, { master: [[0, 0.02], [0.25, 0.22], [0.75, 0.8], [1, 0.97]] })], output: { transform: "drt" }, film: { negative: "kodak-5219", print: "kodak-2383", halation: { amount: 0.25 } } }, extra: [{ type: "vignette", params: { intensity: 0.28 } }] },
  "teal-orange": { doc: "blockbuster complementary split", grade: { nodes: [prim({ contrast: 1.15, saturation: 1.12, lift: { b: 0.05, g: 0.02, r: -0.02 }, gain: { r: 1.08, b: 0.9 } })], output: { transform: "drt" } } },
  "bleach-bypass": { doc: "silver-retained low saturation, high contrast", grade: { nodes: [prim({ contrast: 1.3, saturation: 0.55 })], film: { negative: "kodak-5207", print: "bleach-print", bleach: 0.7 }, output: { transform: "film" } } },
  "kodak-2383": { doc: "classic print emulation", grade: { film: { negative: "kodak-5219", print: "kodak-2383" }, output: { transform: "film" } } },
  "fuji-eterna": { doc: "soft low-contrast Eterna", grade: { nodes: [prim({ contrast: 0.92, saturation: 0.85, gain: { g: 1.02 } })], film: { negative: "fuji-eterna-500", print: "fuji-3513" }, output: { transform: "film" } } },
  noir: { doc: "deep monochrome", grade: { nodes: [prim({ saturation: 0, contrast: 1.35 }, { master: [[0, 0], [0.3, 0.18], [0.7, 0.85], [1, 1]] })], output: { transform: "drt" } }, extra: [{ type: "filmGrain", params: { stock: "kodak-tri-x", intensity: 0.35 } }, { type: "vignette", params: { intensity: 0.5 } }] },
  vintage: { doc: "faded warm 70s", grade: { nodes: [prim({ saturation: 0.8, temperature: 0.25, lift: { m: 0.06 }, gain: { m: 0.94 } })], output: { transform: "drt" } }, extra: [{ type: "filmGrain", params: { stock: "kodak-5207", intensity: 0.3 } }] },
  "warm-film": { doc: "warm tungsten print", grade: { nodes: [prim({ temperature: 0.3, saturation: 1.05 })], film: { negative: "kodak-5203", print: "kodak-2383" }, output: { transform: "film" } } },
  "cool-film": { doc: "cool daylight print", grade: { nodes: [prim({ temperature: -0.3, tint: 0.05 })], film: { negative: "kodak-5207", print: "kodak-2393" }, output: { transform: "film" } } },
  matte: { doc: "lifted blacks, compressed whites", grade: { nodes: [prim({}, { master: [[0, 0.08], [0.5, 0.5], [1, 0.92]] })], output: { transform: "drt" } } },
  pastel: { doc: "airy pastel", grade: { nodes: [prim({ exposure: 0.3, contrast: 0.85, saturation: 0.75, lift: { m: 0.05 } })], output: { transform: "drt" } } },
  cyberpunk: { doc: "magenta/cyan neon", grade: { nodes: [prim({ contrast: 1.2, saturation: 1.35, tint: 0.35, lift: { b: 0.06 }, gain: { r: 1.05, g: 0.9 } })], output: { transform: "drt" } }, extra: [{ type: "bloom", params: { intensity: 0.9, threshold: 0.7 } }] },
  moonlight: { doc: "blue night", grade: { nodes: [prim({ exposure: -0.6, temperature: -0.6, saturation: 0.7 })], output: { transform: "drt" } } },
  "golden-hour": { doc: "low warm sun", grade: { nodes: [prim({ temperature: 0.45, tint: 0.08, saturation: 1.1, gain: { r: 1.06 } })], output: { transform: "drt" } }, extra: [{ type: "bloom", params: { intensity: 0.5, threshold: 0.85, tint: "#ffd29a" } }] },
  desert: { doc: "bleached ochre", grade: { nodes: [prim({ temperature: 0.35, saturation: 0.85, contrast: 1.1, lift: { b: -0.02 } })], output: { transform: "drt" } } },
  arctic: { doc: "icy cyan whites", grade: { nodes: [prim({ temperature: -0.45, exposure: 0.2, saturation: 0.8 })], output: { transform: "drt" } } },
  forest: { doc: "rich greens", grade: { nodes: [prim({ tint: -0.2, saturation: 1.1, contrast: 1.08 })], output: { transform: "drt" } } },
  "sepia-tone": { doc: "sepia print", grade: { nodes: [prim({ saturation: 0.1, temperature: 0.6 })], output: { transform: "drt" } } },
  "cross-process": { doc: "cross-processed slide", grade: { nodes: [prim({ contrast: 1.25, saturation: 1.3 }, { red: [[0, 0], [0.5, 0.58], [1, 1]], blue: [[0, 0.1], [0.5, 0.42], [1, 0.9]], green: [[0, 0], [0.5, 0.55], [1, 1]] })], output: { transform: "drt" } } },
  "high-key": { doc: "bright high key", grade: { nodes: [prim({ exposure: 0.7, contrast: 0.85 })], output: { transform: "drt" } } },
  "low-key": { doc: "moody low key", grade: { nodes: [prim({ exposure: -0.7, contrast: 1.3 })], output: { transform: "drt" } }, extra: [{ type: "vignette", params: { intensity: 0.55 } }] },
  punchy: { doc: "social punchy", grade: { nodes: [prim({ contrast: 1.2, saturation: 1.25, vibrance: 0.3 })], output: { transform: "drt" } } },
  faded: { doc: "faded film", grade: { nodes: [prim({ saturation: 0.7 }, { master: [[0, 0.12], [1, 0.9]] })], output: { transform: "drt" } }, extra: [{ type: "filmGrain", params: { intensity: 0.2 } }] },
  chrome: { doc: "Kodachrome-like chrome", grade: { nodes: [prim({ contrast: 1.18, saturation: 1.2, gain: { r: 1.03, b: 0.98 } })], film: { negative: "kodak-5203", print: "kodak-2393" }, output: { transform: "film" } } },
};
if (Object.keys(LOOKS).length !== 24) throw new Error(`look registry has ${Object.keys(LOOKS).length} looks, expected 24`);

// ───────────────────────────── validation ─────────────────────────────

function checkParam(def: ParamDef, v: unknown, where: string): unknown {
  switch (def.type) {
    case "number": case "int":
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${where}: "${def.name}" must be a number`);
      if (v < def.min || v > def.max) throw new Error(`${where}: "${def.name}" ${v} out of range ${def.min}..${def.max}`);
      if (def.type === "int" && !Number.isInteger(v)) throw new Error(`${where}: "${def.name}" must be an integer`);
      return v;
    case "color": if (!(v === "" && def.default === "") && !isColor(v)) throw new Error(`${where}: "${def.name}" must be a CSS color`); return v;
    case "enum": if (!def.options.includes(v as string)) throw new Error(`${where}: "${def.name}" must be one of ${def.options.join("|")}`); return v;
    case "bool": if (typeof v !== "boolean") throw new Error(`${where}: "${def.name}" must be a boolean`); return v;
    case "vec2": if (!Array.isArray(v) || v.length !== 2 || v.some((x) => typeof x !== "number")) throw new Error(`${where}: "${def.name}" must be [x, y]`); return v;
    case "string": if (typeof v !== "string") throw new Error(`${where}: "${def.name}" must be a string`); return v;
    case "object": {
      const r = def.schema.safeParse(v);
      if (!r.success) throw new Error(`${where}: "${def.name}": ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      return r.data;
    }
  }
}

/** Validate (and normalize) an effect against the registry or the project's custom effects. */
export function validateEffect(e: Effect, customs: CustomEffect[], where = `effect "${e.id}"`): void {
  if (e.start_ms !== undefined && e.end_ms !== undefined && e.end_ms <= e.start_ms) throw new Error(`${where}: end_ms must be > start_ms`);
  if (e.type.startsWith("cx_")) {
    const cx = customs.find((c) => c.id === e.type);
    if (!cx) throw new Error(`${where}: custom effect "${e.type}" is not defined (create_custom_effect first)`);
    for (const [k, v] of Object.entries(e.params ?? {})) {
      const ctl = cx.controls.find((c) => c.name === k);
      if (!ctl) throw new Error(`${where}: ${e.type} has no control "${k}" (controls: ${cx.controls.map((c) => c.name).join(", ") || "none"})`);
      if (ctl.type === "float" && typeof v !== "number") throw new Error(`${where}: control "${k}" must be a number`);
      if (ctl.type === "float" && ((ctl.min !== undefined && (v as number) < ctl.min) || (ctl.max !== undefined && (v as number) > ctl.max))) throw new Error(`${where}: control "${k}" out of range`);
      if (ctl.type === "color" && !isColor(v)) throw new Error(`${where}: control "${k}" must be a color`);
      if (ctl.type === "bool" && typeof v !== "boolean") throw new Error(`${where}: control "${k}" must be a boolean`);
      if (ctl.type === "vec2" && (!Array.isArray(v) || v.length !== 2)) throw new Error(`${where}: control "${k}" must be [x, y]`);
    }
    for (const k of Object.keys(e.maps ?? {})) if (!cx.maps.includes(k)) throw new Error(`${where}: ${e.type} has no map socket "${k}" (sockets: ${cx.maps.join(", ") || "none"})`);
    return;
  }
  const reg = EFFECTS[e.type];
  if (!reg) throw new Error(`${where}: unknown effect type "${e.type}" (have: ${EFFECT_TYPES.join(", ")} or cx_*)`);
  for (const [k, v] of Object.entries(e.params ?? {})) {
    const def = reg.params.find((p) => p.name === k);
    if (!def) throw new Error(`${where}: ${e.type} has no param "${k}" (params: ${reg.params.map((p) => p.name).join(", ")})`);
    (e.params as Record<string, unknown>)[k] = checkParam(def, v, `${where} (${e.type})`);
  }
  for (const w of e.wiggle ?? []) {
    const def = reg.params.find((p) => p.name === w.param);
    if (!def || (def.type !== "number" && def.type !== "int")) throw new Error(`${where}: wiggle param "${w.param}" must be a numeric param of ${e.type}`);
  }
  for (const [k, m] of Object.entries(e.maps ?? {})) {
    const def = reg.params.find((p) => p.name === k);
    if (!def || (def.type !== "number" && def.type !== "int")) throw new Error(`${where}: map socket "${k}" must name a numeric param of ${e.type}`);
    if (m.source === "item" && !m.item_id) throw new Error(`${where}: map "${k}" with source item needs item_id`);
  }
}

/** Default param value (for fx:* lane rest values); supports dotted paths into colorGrade (grade.nodes.0.primaries.exposure). */
export function fxDefault(type: string, param: string): number | string | undefined {
  const reg = EFFECTS[type];
  if (!reg) return undefined;
  const def = reg.params.find((p) => p.name === param);
  if (def && (def.type === "number" || def.type === "int" || def.type === "color")) return def.default as number | string;
  if (type === "colorGrade" && param.startsWith("grade.")) {
    if (/primaries\.(exposure|hue_deg|vibrance|temperature|tint|highlights|shadows)$/.test(param)) return 0;
    if (/primaries\.(contrast|saturation)$/.test(param)) return 1;
    if (/primaries\.pivot$/.test(param)) return 0.435;
    if (/\.(mix|look_lut_mix)$/.test(param)) return 1;
    if (/noise_reduction$/.test(param)) return 0;
    if (/film\.bleach$/.test(param)) return 0;
    if (/halation\.amount$/.test(param)) return 0;
    if (/output\.exposure$/.test(param)) return 0;
  }
  if (type.startsWith("cx_")) return 0;
  return undefined;
}

setLaneContext({ fxDefault });

export function effectReference() {
  return {
    effects: Object.fromEntries(Object.entries(EFFECTS).map(([k, v]) => [k, { doc: v.doc, params: v.params.map((p) => ({ ...p, schema: undefined })) }])),
    color_grade: { input_spaces: INPUT_SPACES, output_transforms: OUTPUT_TRANSFORMS, film_negatives: FILM_NEGATIVES, film_prints: FILM_PRINTS, curves: CURVE_NAMES, max_nodes: 8, max_windows_per_node: 8 },
    looks: Object.fromEntries(Object.entries(LOOKS).map(([k, v]) => [k, v.doc])),
    shaders: { presets: SHADER_PRESETS, knobs: SHADER_KNOBS, acrylic: Object.keys(ACRYLIC_PALETTES), stipple: Object.keys(STIPPLE_PALETTES) },
    universal_sockets: { maps: "param → {source: luma|alpha|item|gradient|noise, amount, invert}", mask: "{shape: rectangle|ellipse, x,y,w,h, feather, inverted}", wiggle: "[{param, amount, frequency, seed}]" },
    custom: "create_custom_effect: GLSL ES 3.00 body defining `vec4 effect(vec2 uv)`; sample input with `src(uv)`; up to 16 controls (u_<name>) and 3 map sockets (map_<name>(uv)); u_time, u_resolution available",
  };
}
