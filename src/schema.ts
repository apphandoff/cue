// cue v0.2 — project.json schema (Zod) + TS types + v0.1 → v0.2 migration.
// Spatial unit: canvas px. Time unit: integer ms (shot-local for items/moves/camera, global for sounds/markers).
import { z } from "zod";
import { TypeDesign } from "./typography.js";
import { diagramSchema } from "./graphics.js";
import { studioMaterial,groundSchema } from "./materials.js";
import { defaults, tokenSchema } from "./tokens.js";
import { linkSchema, macroSchema, spaceSchema } from "./recipe.js";
import { OpticsSchema, motionBase, revealBase } from "./optics.js";

// ───────────────────────────── enums ─────────────────────────────

export const FPS_VALUES = [24, 25, 30, 50, 60] as const;

export const EASING_NAMES = [
  "linear", "hold", "ease-in", "ease-out", "ease-in-out", "snap", "snap-in", "snap-out", "overshoot",
  "smooth", "expo-in", "expo-out", "expo-in-out", "circ-in", "circ-out", "back-in", "anticipate", "bounce", "elastic",
  "settle","monotone_spline","expo_out","quint_in","ease_in","ease_out","ease_in_out",
] as const;

export const BLEND_MODES = [
  "normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light",
  "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity", "linear-burn", "linear-dodge",
] as const; // 18

export const TRANSITION_TYPES = [
  "cut", "crossfade", "dip_black", "dip_white", "slide_left", "slide_right", "slide_up", "slide_down",
  "wipe_left", "wipe_right", "wipe_up", "wipe_down", "whip_pan", "zoom_cut",
] as const; // 14

export const SHAKE_VARIANTS = [
  "handheld", "handheldLoose", "walk", "run", "investigate", "carWindow", "bike", "spaceship", "drift", "rumble", "jitter",
] as const; // 11

export const SHADER_PRESETS = [
  "silk", "undertones", "mosaic", "meshGradient", "warp", "grainGradient", "prism", "halo", "shift", "lineScreen",
  "dotMatrix", "watercolor", "voxels", "acrylic", "geode", "stipple",
] as const; // 16
export const ACRYLIC_VARIANTS = ["ember", "coral", "rust", "opal", "umber"] as const;
export const STIPPLE_VARIANTS = ["blush", "moss", "citrus"] as const;

export const ENTRANCE_TYPES = ["fade", "slide", "scale", "pop", "blur", "rise", "drop", "spin", "mask-sweep", "rack-focus"] as const; // 10

export const COMP_PRESETS: Record<string, [number, number]> = {
  "16:9": [1920, 1080], "4:3": [1440, 1080], "3:2": [1620, 1080], "21:9": [2520, 1080], "1:1": [1080, 1080],
  "9:16": [1080, 1920], "3:4": [1080, 1440], "2:3": [1080, 1620], "4:5": [1080, 1350], hd: [1280, 720], "4k": [3840, 2160],
  "social-card": [1200, 630], "instagram-post": [1080, 1080], "instagram-portrait": [1080, 1350], story: [1080, 1920],
  "x-post": [1600, 900], "x-header": [1500, 500], "youtube-thumbnail": [1280, 720], "product-hunt-gallery": [1270, 760],
  "app-store-screenshot": [1290, 2796],
}; // 20

export const CAMERA_CHANNELS = ["x", "y", "zoom", "dolly", "roll_deg", "orbit_x_deg", "orbit_y_deg", "pan_deg", "tilt_deg", "shake", "fov_deg"] as const;
export type CameraChannel = (typeof CAMERA_CHANNELS)[number];

export const SIGNAL_SOURCES = ["audio_fft", "rms", "beat_onsets", "speech_envelope", "layer_prop"] as const;
export const FFT_BANDS = ["sub", "bass", "mid", "high"] as const;

// ───────────────────────────── primitives ─────────────────────────────

const ms = z.number().int().nonnegative();
const pos = z.number().positive();
export const idSchema = z.string().min(1).regex(/^[A-Za-z0-9_\-.:#]+$/, "ids may only contain letters, digits, _ - . : #");
const id = idSchema;
const color = z.string().min(1);
const vec2 = z.tuple([z.number(), z.number()]);

export const KnotSchema = z.strictObject({
  x: z.number().min(0).max(1), y: z.number(),
  in: vec2.optional(), out: vec2.optional(),
  jump_y: z.number().optional(),
});
export const SpringSchema = z.strictObject({
  // physics
  stiffness: z.number().positive().optional(), damping: z.number().nonnegative().optional(),
  mass: z.number().positive().optional(), velocity: z.number().optional(),
  // designer
  bounce: z.number().min(0).max(1).optional(), bounces: z.number().min(0).max(12).optional(),
  travel: z.number().min(0).max(3).optional(), takeoff: z.number().min(0).max(1).optional(),
  side: z.enum(["over", "under"]).optional(),
});
export const EasingSchema = z.union([
  z.enum(EASING_NAMES),
  z.tuple([z.number(), z.number(), z.number(), z.number()]),
  z.strictObject({custom_bezier:z.tuple([z.number().min(0).max(1),z.number(),z.number().min(0).max(1),z.number()])}),
  z.strictObject({ knots: z.array(KnotSchema).min(1).max(32) }),
  z.strictObject({ spring: SpringSchema }),
  z.strictObject({ preset: z.string().min(1) }),
]);
export type Easing = z.infer<typeof EasingSchema>;
export const StudioMotionSchema=z.strictObject({...motionBase,speed_curve:EasingSchema.default("settle")});
export type StudioMotion=z.infer<typeof StudioMotionSchema>;
export const RevealSchema=z.strictObject({...revealBase,speed_curve:EasingSchema.default("linear")});
export type Reveal=z.infer<typeof RevealSchema>;
export type Knot = z.infer<typeof KnotSchema>;
export type Spring = z.infer<typeof SpringSchema>;

const laneValue = z.union([z.number(), z.string()]);

export const KeySchema = z.strictObject({ t: ms, v: laneValue, ease: EasingSchema.optional() });
export const PathSpecSchema = z.strictObject({
  points: z.array(vec2).min(2).max(512).optional(),
  d: z.string().optional(),
  follow_item_id: z.string().optional(),
  orient: z.boolean().optional(),
  orient_offset_deg: z.number().optional(),
  closed: z.boolean().optional(),
});

export const MoveSchema = z.strictObject({
  id,
  prop: z.string().min(1),
  start_ms: ms,
  end_ms: ms,
  from_delta: z.number().optional(),
  to_delta: z.number().optional(),
  from: laneValue.optional(),
  to: laneValue.optional(),
  pin: z.boolean().optional(),
  ease: EasingSchema.default("ease-in-out"),
  direction: z.enum(["forward", "reverse"]).optional(),
  keys: z.array(KeySchema).min(2).max(2000).optional(),
  path: PathSpecSchema.optional(),
}).superRefine((m, ctx) => {
  if (m.ease === "hold" ? m.end_ms < m.start_ms : m.end_ms <= m.start_ms) ctx.addIssue({ code: "custom", message: `move "${m.id}": end_ms must be ${m.ease === "hold" ? ">=" : ">"} start_ms` });
  if (m.pin && m.to === undefined) ctx.addIssue({ code: "custom", message: `move "${m.id}": pin: true requires an absolute "to" value` });
  if (!m.pin && m.to !== undefined && !m.keys && typeof m.to === "number") ctx.addIssue({ code: "custom", message: `move "${m.id}": numeric "to" is only valid with pin: true (use to_delta otherwise)` });
  if (m.path && m.prop !== "position") ctx.addIssue({ code: "custom", message: `move "${m.id}": a spatial "path" needs prop "position"` });
  if (m.prop === "position" && !m.path) ctx.addIssue({ code: "custom", message: `move "${m.id}": prop "position" needs a "path" ({points} | {d} | {follow_item_id})` });
  if (m.path && !m.path.points && !m.path.d && !m.path.follow_item_id) ctx.addIssue({ code: "custom", message: `move "${m.id}": path needs points, d or follow_item_id` });
  if (m.keys) {
    for (let i = 1; i < m.keys.length; i++) if (m.keys[i].t <= m.keys[i - 1].t) { ctx.addIssue({ code: "custom", message: `move "${m.id}": keys must have strictly increasing t` }); break; }
    if (m.keys[0].t !== m.start_ms || m.keys[m.keys.length - 1].t !== m.end_ms) ctx.addIssue({ code: "custom", message: `move "${m.id}": keys must span exactly start_ms..end_ms` });
  }
});
export type Move = z.infer<typeof MoveSchema>;

export const BindingSchema = z.strictObject({
  id,
  prop: z.string().min(1),
  source: z.enum(SIGNAL_SOURCES),
  band: z.enum(FFT_BANDS).optional(),
  sound_id: z.string().optional(),
  source_item_id: z.string().optional(),
  source_prop: z.string().optional(),
  gain: z.number().default(1),
  offset: z.number().default(0),
  clamp: z.tuple([z.number(), z.number()]).optional(),
  smooth_ms: z.number().nonnegative().default(0),
  attack_ms: z.number().nonnegative().default(0),
  release_ms: z.number().nonnegative().default(0),
  mode: z.enum(["add", "multiply", "replace"]).default("add"),
}).superRefine((b, ctx) => {
  if (b.source === "audio_fft" && !b.band) ctx.addIssue({ code: "custom", message: `binding "${b.id}": audio_fft needs band (sub|bass|mid|high)` });
  if (b.source === "layer_prop" && (!b.source_item_id || !b.source_prop)) ctx.addIssue({ code: "custom", message: `binding "${b.id}": layer_prop needs source_item_id and source_prop` });
  if (b.clamp && b.clamp[0] > b.clamp[1]) ctx.addIssue({ code: "custom", message: `binding "${b.id}": clamp min > max` });
});
export type Binding = z.infer<typeof BindingSchema>;

// ───────────────────────────── paints, shadows, masks, effects ─────────────────────────────

export const StopSchema = z.strictObject({ color, position: z.number().min(0).max(1), opacity: z.number().min(0).max(1).optional() });
export const MeshNodeSchema = z.strictObject({
  x: z.number(), y: z.number(), color, opacity: z.number().min(0).max(1).optional(), size: z.number().positive().optional(),
  edge: z.number().min(0).max(1).optional(), shape: z.enum(["spot", "line"]).optional(), stretch: z.number().positive().optional(),
  angle: z.number().optional(), length: z.number().nonnegative().optional(),
});
export const MeshSchema = z.strictObject({
  nodes: z.array(MeshNodeSchema).min(1).max(16),
  blend: z.enum(["oklab", "normal", "linear", "screen", "multiply", "lighten", "darken"]).optional(),
  grain: z.number().min(0).max(1).optional(), drift: z.number().min(0).max(1).optional(),
  speed: z.number().min(0).max(3).optional(), seed: z.number().int().optional(),
});
export const GradientSchema = z.strictObject({
  type: z.enum(["linear", "radial", "angular", "diamond", "mesh"]),
  angle: z.number().optional(),
  handles: z.strictObject({ start: vec2.optional(), end: vec2.optional(), width: z.number().positive().optional() }).optional(),
  stops: z.array(StopSchema).min(1).max(32).optional(),
  mesh: MeshSchema.optional(),
}).superRefine((g, ctx) => {
  if (g.type === "mesh" && !g.mesh) ctx.addIssue({ code: "custom", message: `mesh gradient needs "mesh"` });
  if (g.type !== "mesh" && (!g.stops || g.stops.length < 2)) ctx.addIssue({ code: "custom", message: `${g.type} gradient needs ≥2 stops` });
});
export type Gradient = z.infer<typeof GradientSchema>;

export const ImageAdjustSchema = z.strictObject({
  exposure: z.number().min(-5).max(5).optional(), contrast: z.number().min(-1).max(1).optional(), saturation: z.number().min(-1).max(1).optional(),
  temperature: z.number().min(-1).max(1).optional(), tint: z.number().min(-1).max(1).optional(),
  highlights: z.number().min(-1).max(1).optional(), shadows: z.number().min(-1).max(1).optional(),
});
export const PaintSchema = z.strictObject({
  id,
  type: z.enum(["solid", "gradient", "image"]),
  color: color.optional(),
  opacity: z.number().min(0).max(1).optional(),
  blend_mode: z.enum(BLEND_MODES).optional(),
  visible: z.boolean().optional(),
  gradient: GradientSchema.optional(),
  image: z.strictObject({
    src: z.string().min(1), scale_mode: z.enum(["fill", "fit", "crop", "tile"]).optional(),
    rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
    scale: z.number().positive().optional(), adjustments: ImageAdjustSchema.optional(),
  }).optional(),
}).superRefine((p, ctx) => {
  if (p.type === "solid" && !p.color) ctx.addIssue({ code: "custom", message: `paint "${p.id}": solid needs color` });
  if (p.type === "gradient" && !p.gradient) ctx.addIssue({ code: "custom", message: `paint "${p.id}": gradient needs gradient` });
  if (p.type === "image" && !p.image) ctx.addIssue({ code: "custom", message: `paint "${p.id}": image needs image` });
});
export type Paint = z.infer<typeof PaintSchema>;

export const ShadowSchema = z.strictObject({
  id,
  type: z.enum(["drop", "inner"]).default("drop"),
  x: z.number().default(0), y: z.number().default(8), blur: z.number().nonnegative().default(24), spread: z.number().default(0),
  color: color.default("#000000"), opacity: z.number().min(0).max(1).default(0.35),
  blend_mode: z.enum(BLEND_MODES).optional(), show_behind: z.boolean().optional(),
  offset_space: z.enum(["world", "layer"]).optional(),
});
export type Shadow = z.infer<typeof ShadowSchema>;

export const MaskSchema = z.strictObject({
  shape: z.enum(["rectangle", "ellipse", "path", "asset"]),
  inset: z.number().optional(), corner_radius: z.number().nonnegative().optional(),
  anchors: z.array(vec2).optional(),
  contours: z.array(z.array(z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]))).optional(),
  d: z.string().optional(),
  from_asset_id: z.string().optional(),
  feather: z.number().nonnegative().optional(), inverted: z.boolean().optional(),
  opacity: z.number().min(0).max(1).optional(), expansion: z.number().optional(),
}).superRefine((m, ctx) => {
  if (m.shape === "path" && !m.anchors && !m.contours && !m.d) ctx.addIssue({ code: "custom", message: "path mask needs anchors, contours or d" });
  if (m.shape === "asset" && !m.from_asset_id) ctx.addIssue({ code: "custom", message: "asset mask needs from_asset_id" });
});
export type Mask = z.infer<typeof MaskSchema>;

export const MatteSchema = z.strictObject({ source_id: z.string(), mode: z.enum(["alpha", "alphaInverted", "luma", "lumaInverted"]) });

export const EffectSchema = z.strictObject({
  id,
  type: z.string().min(1),
  enabled: z.boolean().optional(),
  start_ms: ms.optional(),
  end_ms: ms.optional(),
  params: z.record(z.string(), z.unknown()).default({}),
  maps: z.record(z.string(), z.strictObject({
    source: z.enum(["luma", "alpha", "item", "gradient", "noise"]), item_id: z.string().optional(),
    amount: z.number().optional(), invert: z.boolean().optional(),
  })).optional(),
  mask: z.strictObject({
    shape: z.enum(["rectangle", "ellipse"]), x: z.number(), y: z.number(), w: pos, h: pos,
    feather: z.number().nonnegative().optional(), inverted: z.boolean().optional(),
  }).optional(),
  wiggle: z.array(z.strictObject({ param: z.string(), amount: z.number(), frequency: z.number().positive(), seed: z.number().int().optional() })).optional(),
});
export type Effect = z.infer<typeof EffectSchema>;

export const LayerFxSchema = z.strictObject({
  glow: z.strictObject({ color: color.optional(), intensity: z.number().min(0).max(4), radius: z.number().min(0).max(400) }).optional(),
  bloom: z.strictObject({ intensity: z.number().min(0).max(4), threshold: z.number().min(0).max(1), radius: z.number().min(0).max(400) }).optional(),
  backdrop_blur: z.number().min(0).max(200).optional(),
  layer_blur: z.number().min(0).max(200).optional(),
  liquid_glass: z.strictObject({
    refraction: z.number().min(0).max(2), blur: z.number().min(0).max(100).optional(), thickness: z.number().min(0).max(200).optional(),
    dispersion: z.number().min(0).max(1).optional(), highlight: z.number().min(0).max(2).optional(), tint: color.optional(), tint_opacity: z.number().min(0).max(1).optional(),
  }).optional(),
  warp: z.strictObject({ mode: z.enum(["bulge", "wave", "bend", "curl"]), amount: z.number().min(-2).max(2), frequency: z.number().min(0).max(20).optional(), speed: z.number().min(0).max(10).optional(), angle: z.number().optional() }).optional(),
  fabric: z.strictObject({ material: z.enum(["silk", "cotton", "canvas"]), pin: z.enum(["center", "top", "left"]), amount: z.number().min(0).max(2), wind: z.number().min(0).max(4).optional(), speed: z.number().min(0).max(4).optional() }).optional(),
  screen: z.strictObject({ panel: z.enum(["lcd", "oled", "crt", "led"]), amount: z.number().min(0).max(1), pixel_size: z.number().min(1).max(64).optional(), curvature: z.number().min(0).max(1).optional(), glow: z.number().min(0).max(2).optional() }).optional(),
  agent_glow: z.strictObject({ colors: z.array(color).min(1).max(8).optional(), intensity: z.number().min(0).max(4), width: z.number().min(0).max(200), speed: z.number().min(0).max(5).optional() }).optional(),
  color_grade: z.record(z.string(), z.unknown()).optional(),
  filters: z.strictObject({
    brightness: z.number().optional(), contrast: z.number().optional(), saturation: z.number().optional(), hue_deg: z.number().optional(),
    grayscale: z.number().min(0).max(1).optional(), sepia: z.number().min(0).max(1).optional(), invert: z.number().min(0).max(1).optional(), blur: z.number().min(0).optional(),
  }).optional(),
  backdrop_filters: z.strictObject({
    brightness: z.number().optional(), contrast: z.number().optional(), saturation: z.number().optional(), hue_deg: z.number().optional(),
    grayscale: z.number().min(0).max(1).optional(), sepia: z.number().min(0).max(1).optional(), invert: z.number().min(0).max(1).optional(), blur: z.number().min(0).optional(),
  }).optional(),
  spectrum: z.strictObject({ bars: z.number().int().min(4).max(256), color: color.optional(), color2: color.optional(), gain: z.number().min(0).max(8).optional(), style: z.enum(["bars", "wave", "radial"]).optional(), sound_id: z.string().optional(), smoothing: z.number().min(0).max(1).optional() }).optional(),
  trails: z.strictObject({ mode: z.enum(["motion", "exposure", "streaks"]), length_ms: z.number().min(10).max(2000), samples: z.number().int().min(2).max(32).optional(), decay: z.number().min(0).max(1).optional() }).optional(),
});
export type LayerFx = z.infer<typeof LayerFxSchema>;

export const KineticSchema = z.strictObject({
  type: z.enum(ENTRANCE_TYPES).optional(),
  duration_ms: ms.default(600),
  delay_ms: ms.optional(),
  lead_ms: ms.optional(),
  fade: z.boolean().optional(),
  blur_from: z.number().nonnegative().optional(), blur_to: z.number().nonnegative().optional(),
  slide_x: z.number().optional(), slide_y: z.number().optional(),
  scale_from: z.number().nonnegative().optional(), scale_to: z.number().nonnegative().optional(),
  rotate_from: z.number().optional(),
  stagger_mode: z.enum(["none", "line", "word", "character"]).optional(),
  stagger_delay_ms: ms.optional(),
  stagger_order: z.enum(["forward", "reverse", "random"]).optional(),
  stagger_seed: z.number().int().optional(),
  stagger_pacing: z.enum(["even", "slow-down", "speed-up", "bezier"]).optional(),
  pacing_bezier: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  typewriter: z.boolean().optional(), typewriter_glow: z.string().optional(), typewriter_caret: z.boolean().optional(),
  mask_sweep: z.boolean().optional(), mask_direction: z.enum(["left", "right", "up", "down"]).optional(),
  easing: EasingSchema.optional(),
});
export type Kinetic = z.infer<typeof KineticSchema>;

export const SizingSchema = z.strictObject({
  width: z.enum(["fixed", "hug", "fill", "relative"]).optional(), height: z.enum(["fixed", "hug", "fill", "relative"]).optional(),
  rel_w: z.number().positive().optional(), rel_h: z.number().positive().optional(),
  min_w: z.number().nonnegative().optional(), max_w: z.number().positive().optional(),
  min_h: z.number().nonnegative().optional(), max_h: z.number().positive().optional(),
  constraints: z.strictObject({ h: z.enum(["left", "right", "center", "stretch", "scale"]).optional(), v: z.enum(["top", "bottom", "center", "stretch", "scale"]).optional() }).optional(),
  layout_positioning: z.enum(["auto", "absolute"]).optional(),
});

const PivotSchema = z.union([
  z.enum(["center", "top-left", "top-right", "bottom-left", "bottom-right", "top", "bottom", "left", "right"]),
  vec2,
]);
export type Pivot = z.infer<typeof PivotSchema>;

const CropSchema = z.strictObject({
  top: z.number().min(0).max(1).optional(), right: z.number().min(0).max(1).optional(),
  bottom: z.number().min(0).max(1).optional(), left: z.number().min(0).max(1).optional(),
});

const AUTO_LANES = ["volume", "pan", "filterHighpass", "filterLowpass", "reverbMix", "delayMix", "distortionMix"] as const;
export const AUDIO_AUTOMATION_LANES = AUTO_LANES;
export const AudioFxSchema = z.strictObject({
  eq: z.array(z.strictObject({ type: z.enum(["lowshelf", "highshelf", "peak", "lowpass", "highpass"]), freq: z.number().min(20).max(20000), gain_db: z.number().min(-24).max(24).optional(), q: z.number().min(0.1).max(18).optional() })).max(5).optional(),
  filter: z.number().min(-1).max(1).optional(),
  compressor: z.strictObject({ threshold_db: z.number().min(-60).max(0), ratio: z.number().min(1).max(20), attack_ms: z.number().min(0.01).max(2000).optional(), release_ms: z.number().min(0.01).max(9000).optional(), makeup_db: z.number().min(0).max(36).optional(), knee_db: z.number().min(1).max(8).optional(), sidechain_asset_id: z.string().optional() }).optional(),
  distortion: z.strictObject({ mode: z.enum(["tape", "tube", "console", "fuzz"]), drive: z.number().min(0).max(1), mix: z.number().min(0).max(1).optional() }).optional(),
  delay: z.strictObject({ time_ms: z.number().min(1).max(4000).optional(), bpm: z.number().min(30).max(300).optional(), note: z.enum(["1/1", "1/2", "1/4", "1/8", "1/16", "1/4.", "1/8.", "1/4t", "1/8t"]).optional(), feedback: z.number().min(0).max(0.95), mix: z.number().min(0).max(1), ping_pong: z.boolean().optional() }).optional(),
  reverb: z.strictObject({ space: z.enum(["room", "hall", "plate", "cavern"]), mix: z.number().min(0).max(1), decay: z.number().min(0.1).max(4).optional(), predelay_ms: z.number().min(0).max(250).optional() }).optional(),
  voice: z.strictObject({
    preset: z.enum(["natural", "podcast", "broadcast", "cinematic", "intimate"]), amount: z.number().min(0).max(1).optional(),
    target_lufs: z.number().min(-30).max(-8).optional(),
    trims: z.strictObject({ clean: z.number().min(0).max(1).optional(), de_ess: z.number().min(0).max(1).optional(), body: z.number().min(-1).max(1).optional(), presence: z.number().min(-1).max(1).optional(), air: z.number().min(-1).max(1).optional(), leveling: z.number().min(0).max(1).optional(), density: z.number().min(0).max(1).optional() }).optional(),
  }).optional(),
});
export type AudioFx = z.infer<typeof AudioFxSchema>;
export const AutomationSchema = z.partialRecord(z.enum(AUTO_LANES), z.array(z.strictObject({ t: ms, v: z.number(), ease: EasingSchema.optional() })).min(1).max(2000));
export type Automation = z.infer<typeof AutomationSchema>;

export const dropSchema = z.strictObject({
  at_ms: ms, resume_ms: ms, ramp_ms: z.number().min(15).max(30).default(20),
}).refine(d => d.resume_ms >= d.at_ms + d.ramp_ms, "mute drop must last at least one ramp");
export const loudnessSchema = z.strictObject({
  target_lufs: z.number().min(-36).max(-8).default(-14),
  true_peak_dbtp: z.number().min(-9).max(0).default(-1),
});
export const mixFields = {
  pitch_shift: z.number().min(-24).max(24).optional(),
  fade_curve: z.enum(["linear", "log", "exp"]).optional(),
  hard_mute_drop: z.array(dropSchema).max(64).optional(),
  ducking: z.strictObject({duck_db:z.number().min(-70).max(0),attack_ms:ms,release_ms:ms}).optional(),
  volume_db: z.union([z.number().min(-70).max(12), z.array(z.strictObject({
    t:ms, v:z.number().min(-70).max(12), ease:EasingSchema.optional(),
  })).min(1)]).optional(),
};
export const ClipAudioSchema = z.strictObject({
  ...mixFields,
  volume: z.number().min(0).max(4).optional(), muted: z.boolean().optional(), pan: z.number().min(-1).max(1).optional(),
  fade_in_ms: ms.optional(), fade_out_ms: ms.optional(), effects: AudioFxSchema.optional(), automation: AutomationSchema.optional(),
});

// ───────────────────────────── items ─────────────────────────────

export const planes = ["bg","behind_subject","subject","front","hud"] as const;
export const stackFields = {
  plane: z.enum(planes).optional(), layer_order: z.number().min(0).max(99).optional(),
  layer_depth_z: z.number().optional(),
};
const factor=z.number().min(0).max(1),positivePx=z.number().nonnegative();
const point01=z.tuple([factor,factor]);
export const isolationModes=["person","object","white_bg_key","black_bg_key","luma_key","chroma_key"] as const;
export const isolationStyles=["natural","glowing_silhouette","monochrome_print","painted_halo","translucent_glass"] as const;
export const isolationSchema=z.strictObject({
  mode:z.enum(isolationModes),time_range:z.tuple([positivePx,positivePx]).optional(),
  object_box:z.tuple([factor,factor,factor,factor]).optional(),
  key_color:z.string().optional(),threshold:factor.optional(),softness:factor.default(.08),
  edge_feather:positivePx.default(.6),edge_choke:z.number().min(-64).max(64).default(0),
  halo_clean:z.union([z.boolean(),factor]).default(true),invert:z.boolean().default(false),
  temporal_smooth:factor.default(0),style:z.enum(isolationStyles).default("natural"),
  silhouette_dials:z.strictObject({fill_color:z.string().optional(),glow_color:z.string().optional(),glow_radius:positivePx.optional(),glow_intensity:positivePx.optional()}).optional(),
  halo_dials:z.strictObject({halo_color:z.string().optional(),halo_width_px:positivePx.optional(),brush_roughness:factor.optional()}).optional(),
  drop_shadow:z.strictObject({angle:z.number(),distance_px:positivePx,blur_px:positivePx,color:z.string(),opacity:factor}).optional(),
  light_wrap:z.strictObject({radius_px:positivePx,intensity:factor}).optional(),
  clone_count:z.number().int().min(1).max(64).default(1),
  clone_layout:z.strictObject({offset_x:z.number().optional(),offset_y:z.number().optional(),scale_step:z.number().optional(),mirror_x:z.boolean().optional()}).optional(),
  echo_delay_frames:ms.default(0),opacity_falloff:factor.default(.75),tint_color:z.string().optional(),echo_index:ms.optional(),
  split_mask:z.strictObject({line:z.enum(["straight","curved","zigzag"]),at:point01.default([.5,.5]),angle_deg:z.number().default(0),amplitude:factor.default(.06),frequency:z.number().positive().default(9)}).optional(),
  hinge_pivot:point01.optional(),open_angle:z.union([z.number(),z.array(z.strictObject({t:ms,v:z.number(),ease:EasingSchema.optional()})).min(1)]).optional(),
  interior_fill:z.union([z.string(),z.strictObject({colors:z.tuple([z.string(),z.string()]),angle_deg:z.number().default(90)}),z.strictObject({src:z.string()})]).optional(),
  edge_ao_shadow:z.strictObject({width_px:positivePx,opacity:factor}).optional(),clean_plate_fill:z.string().optional(),
});
export type Isolation=z.infer<typeof isolationSchema>;
const baseFields = {
  ...studioMaterial,
  ...stackFields,
  motions:z.array(StudioMotionSchema).optional(),
  reveal:RevealSchema.optional(),
  id,
  name: z.string().optional(),
  start_ms: ms,
  end_ms: ms,
  x: z.number(),
  y: z.number(),
  z: z.number().optional(),
  w: pos.optional(),
  h: pos.optional(),
  scale_x: z.number().optional(),
  scale_y: z.number().optional(),
  rotation_deg: z.number().optional(),
  rotation_x_deg: z.number().optional(),
  rotation_y_deg: z.number().optional(),
  skew_x_deg: z.number().optional(),
  skew_y_deg: z.number().optional(),
  opacity: z.number().min(0).max(1).optional(),
  pivot: PivotSchema.optional(),
  flip_x: z.boolean().optional(),
  flip_y: z.boolean().optional(),
  hidden: z.boolean().optional(),
  locked: z.boolean().optional(),
  pinned: z.boolean().optional(),
  stacking: z.enum(["flat", "3d"]).optional(),
  blend_mode: z.enum(BLEND_MODES).optional(),
  filters: z.strictObject({
    brightness: z.number().nonnegative().optional(), contrast: z.number().nonnegative().optional(), saturation: z.number().nonnegative().optional(),
    blur: z.number().nonnegative().optional(), grayscale: z.number().min(0).max(1).optional(), sepia: z.number().min(0).max(1).optional(),
    invert: z.number().min(0).max(1).optional(), hue_deg: z.number().optional(),
  }).optional(),
  moves: z.array(MoveSchema).optional(),
  bindings: z.array(BindingSchema).optional(),
  fills: z.array(PaintSchema).max(8).optional(),
  shadows: z.array(ShadowSchema).max(16).optional(),
  layer_fx: LayerFxSchema.optional(),
  effects: z.array(EffectSchema).max(32).optional(),
  mask: MaskSchema.optional(),
  matte: MatteSchema.optional(),
  sizing: SizingSchema.optional(),
  entrance: KineticSchema.optional(),
  exit: KineticSchema.optional(),
  crop: CropSchema.optional(),
};

export const PieceSchema = z.strictObject({
  src_in_ms: ms,
  src_out_ms: ms.optional(),
  speed: z.number().min(0.1).max(16).optional(),
  reversed: z.boolean().optional(),
  hold_ms: z.number().int().positive().optional(),
  ramp: z.boolean().optional(),
  // Preserve cycle boundaries through ordinary NLE splits and slips.
  loop: z.strictObject({pass:ms,mode:z.enum(["repeat","ping_pong"])}).optional(),
});
export type Piece = z.infer<typeof PieceSchema>;

const FitSchema = z.enum(["cover", "contain", "fill"]);

export const VideoItemSchema = z.strictObject({
  ...baseFields, cutout:isolationSchema.optional(), type: z.literal("video"), src: z.string().min(1),
  pieces: z.array(PieceSchema).min(1).max(8192),
  reframe_crop:z.strictObject({focus_x:z.number().min(0).max(1),focus_y:z.number().min(0).max(1),zoom:z.number().min(1)}).optional(),
  blurred_bg_dials:z.strictObject({blur_radius:z.number().nonnegative(),dim_brightness:z.number().nonnegative(),desaturate:z.number().min(0).max(1)}).optional(),
  fit: FitSchema.optional(),
  audio: ClipAudioSchema.optional(),
});
export const ImageItemSchema = z.strictObject({ ...baseFields, cutout:isolationSchema.optional(), type: z.literal("image"), src: z.string().min(1), fit: FitSchema.optional() });

export const TextStyleSchema = z.strictObject({
  family: z.string().optional(), font_url: z.string().optional(), weight: z.number().optional(), size: pos.optional(), color: color.optional(), bg: color.optional(),
  italic: z.boolean().optional(), letter_spacing: z.number().optional(),
  decoration: z.enum(["none", "underline", "strikethrough"]).optional(),
  decoration_style: z.enum(["solid", "double", "dotted", "dashed", "wavy"]).optional(),
  decoration_thickness: z.number().optional(), decoration_offset: z.number().optional(), decoration_skip_ink: z.boolean().optional(), decoration_color: color.optional(),
  open_type_features: z.record(z.string(), z.union([z.number(), z.boolean()])).optional(),
  variation_axes: z.record(z.string(), z.number()).optional(),
  text_case: z.enum(["none", "upper", "lower", "title", "small-caps"]).optional(),
});
export type TextStyle = z.infer<typeof TextStyleSchema>;
export const TextRunSchema = z.strictObject({ start: z.number().int().nonnegative(), end: z.number().int().positive(), style: TextStyleSchema });

export const TextItemSchema = z.strictObject({
  ...baseFields, type: z.literal("text"),design:TypeDesign.optional(),
  content: z.string(),
  styles: z.array(TextRunSchema).max(256).optional(),
  font: z.string().optional(), font_url: z.string().optional(),
  size: pos, weight: z.number().optional(), italic: z.boolean().optional(),
  line_height: pos.optional(), letter_spacing: z.number().optional(), word_spacing: z.number().optional(),
  align: z.enum(["left", "center", "right", "justify"]).optional(),
  color: color,
  fill_gradient: GradientSchema.optional(),
  stroke: z.strictObject({ enabled: z.boolean(), color: color.optional(), width: z.number().nonnegative().optional(), opacity: z.number().min(0).max(1).optional(), fill_enabled: z.boolean().optional() }).optional(),
  box: z.strictObject({ sizing: z.enum(["auto", "fixed-width", "fixed"]), max_width: pos.optional(), box_height: pos.optional(), vertical_align: z.enum(["top", "middle", "bottom"]).optional() }).optional(),
  truncate: z.boolean().optional(), max_lines: z.number().int().positive().optional(),
  open_type_features: z.record(z.string(), z.union([z.number(), z.boolean()])).optional(),
  font_axes: z.record(z.string(), z.number()).optional(),
  text_case: z.enum(["none", "upper", "lower", "title", "small-caps"]).optional(),
  pill_bg: z.strictObject({ color, padding_x: z.number().nonnegative(), padding_y: z.number().nonnegative(), radius: z.number().nonnegative() }).optional(),
});

export const CaptionWordSchema = z.strictObject({ text: z.string().min(1), start_ms: ms, end_ms: ms });
export const CaptionsItemSchema = z.strictObject({
  ...baseFields, type: z.literal("captions"),
  words: z.array(CaptionWordSchema),
  style: z.enum(["bold-pop", "karaoke", "subtitle"]).optional(),
  highlight: z.enum(["none", "color", "fill", "pop"]).optional(),
  font: z.string().optional(), font_url: z.string().optional(),
  size: pos, weight: z.number().optional(), color, active_color: color, active_bg: color.optional(),
  active_scale: z.number().min(1).max(1.6).optional(),
  max_words_per_line: z.number().int().positive().optional(), max_chars_per_line: z.number().int().positive().optional(),
  max_lines: z.union([z.literal(1), z.literal(2)]).optional(),
  safe_margin_x: z.number().nonnegative().optional(),
  text_case: z.enum(["none", "upper", "lower", "title", "small-caps"]).optional(),
  stroke: z.strictObject({ color, width: z.number().nonnegative() }).optional(),
  bg: z.strictObject({ color, padding_x: z.number().nonnegative(), padding_y: z.number().nonnegative(), radius: z.number().nonnegative() }).optional(),
  source_item_id: z.string().optional(),
});

export const StrokeSchema = z.strictObject({
  color: color.optional(), width: z.number().nonnegative().optional(), opacity: z.number().min(0).max(1).optional(),
  align: z.enum(["inside", "center", "outside"]).optional(), style: z.enum(["solid", "dashed", "custom"]).optional(),
  dash: z.number().positive().optional(), gap: z.number().nonnegative().optional(), dashes: z.array(z.number().nonnegative()).max(16).optional(),
  dash_cap: z.enum(["butt", "round", "square"]).optional(), flow: z.number().optional(),
  sides: z.strictObject({ top: z.boolean().optional(), right: z.boolean().optional(), bottom: z.boolean().optional(), left: z.boolean().optional() }).optional(),
  join: z.enum(["miter", "round", "bevel"]).optional(), miter_angle: z.number().min(1).max(180).optional(), cap: z.enum(["butt", "round", "square"]).optional(),
});
export type Stroke = z.infer<typeof StrokeSchema>;

export const ShapeItemSchema = z.strictObject({
  diagram:diagramSchema.optional(),
  ground:groundSchema.optional(),
  ...baseFields, type: z.literal("shape"),
  kind: z.enum(["rectangle", "ellipse", "polygon", "line", "arrow"]),
  points: z.array(vec2).optional(),
  corner_radius: z.number().nonnegative().optional(),
  corner_radii: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  corner_smoothing: z.number().min(0).max(1).optional(),
  sides: z.number().int().min(3).max(60).optional(),
  fill: color.optional(),
  stroke: StrokeSchema.optional(),
  draw_progress: z.number().min(0).max(1).optional(),
}).superRefine((s, ctx) => {
  if ((s.kind === "line" || s.kind === "arrow") && (!s.points || s.points.length < 2)) ctx.addIssue({ code: "custom", message: `shape "${s.id}": kind "${s.kind}" needs at least 2 points` });
});

export const PathItemSchema = z.strictObject({
  ...baseFields, type: z.literal("path"),
  d: z.string().min(1),
  fill_rule: z.enum(["nonzero", "evenodd"]).optional(),
  fill: color.optional(),
  stroke: StrokeSchema.optional(),
  path_reveal: z.number().min(0).max(1).optional(),
  view_box: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
});

export const IconItemSchema = z.strictObject({
  ...baseFields, type: z.literal("icon"),
  icon: z.string().regex(/^[a-z0-9-]+:[a-z0-9-]+$/, "icon must be '<set>:<name>'"),
  body: z.string().min(1),
  view_box: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  color: color.optional(),
  stroke_width: z.number().positive().optional(),
});

export const LayoutSchema = z.strictObject({
  enabled: z.boolean().default(true),
  direction: z.enum(["row", "column"]),
  wrap: z.boolean().optional(),
  gap: z.number().nonnegative().optional(), row_gap: z.number().nonnegative().optional(),
  padding: z.union([z.number().nonnegative(), z.tuple([z.number(), z.number(), z.number(), z.number()])]).optional(),
  align: z.enum(["start", "center", "end", "stretch", "baseline"]).optional(),
  justify: z.enum(["start", "center", "end", "space-between", "space-around", "space-evenly"]).optional(),
  width_sizing: z.enum(["fixed", "hug", "fill"]).optional(), height_sizing: z.enum(["fixed", "hug", "fill"]).optional(),
});

export const ArrangeLayoutSchema = z.strictObject({
  mode: z.enum(["grid", "circle", "sphere", "path"]),
  cols: z.number().int().positive().optional(), rows: z.number().int().positive().optional(),
  gap_x: z.number().optional(), gap_y: z.number().optional(), cell_w: pos.optional(), cell_h: pos.optional(),
  radius: z.number().positive().optional(), start_deg: z.number().optional(), sweep_deg: z.number().optional(),
  d: z.string().optional(), path_item_id: z.string().optional(), align_to_path: z.boolean().optional(),
});
export const ArrangeSchema = z.strictObject({
  count: z.number().int().min(1).max(1000),
  layout: ArrangeLayoutSchema,
  repeat_order: z.enum(["alternate", "random"]).optional(),
  repeat_seed: z.number().int().optional(),
  shuffle: z.boolean().optional(),
  face_camera: z.boolean().optional(),
  fields: z.strictObject({
    twist: z.number().optional(), depth: z.number().optional(), scale: z.number().optional(), fade: z.number().min(0).max(1).optional(), scatter: z.number().nonnegative().optional(),
  }).optional(),
  morphs: z.array(z.strictObject({
    id, layout: ArrangeLayoutSchema, at_ms: ms, duration_ms: z.number().int().positive(),
    stagger: z.number().min(0).max(0.9).optional(), stagger_order: z.enum(["forward", "reverse", "center", "random"]).optional(),
    easing: EasingSchema.optional(), spin: z.number().optional(),
  })).optional(),
});
export type Arrange = z.infer<typeof ArrangeSchema>;
export const ARRANGE_EFFECTS = ["wave", "depthWave", "ripple", "wander", "sweepIn", "push", "follow"] as const;
export const ArrangeEffectSchema = z.strictObject({
  id, type: z.enum(ARRANGE_EFFECTS),
  start_ms: ms.optional(), end_ms: ms.optional(),
  amplitude: z.number().optional(), frequency: z.number().optional(), speed: z.number().optional(), phase: z.number().optional(),
  axis: z.enum(["x", "y", "z", "scale", "rotation", "opacity"]).optional(),
  direction: z.enum(["left", "right", "up", "down", "in", "out"]).optional(),
  origin: vec2.optional(), radius: z.number().positive().optional(), falloff: z.number().nonnegative().optional(),
  stagger_ms: z.number().nonnegative().optional(), duration_ms: z.number().positive().optional(), easing: EasingSchema.optional(),
  target_item_id: z.string().optional(), strength: z.number().optional(), seed: z.number().int().optional(),
});
export type ArrangeEffect = z.infer<typeof ArrangeEffectSchema>;

export const GroupAnimSchema = z.strictObject({
  id, kind: z.enum(["fade", "slide", "scale", "blur", "rise", "pop", "spin", "cascade"]),
  start_ms: ms, duration_ms: z.number().int().positive(), stagger_ms: ms.optional(),
  order: z.enum(["forward", "reverse", "center", "random"]).optional(), direction: z.enum(["left", "right", "up", "down"]).optional(),
  distance: z.number().optional(), easing: EasingSchema.optional(), out: z.boolean().optional(),
});

export type VideoItem = z.infer<typeof VideoItemSchema>;
export type ImageItem = z.infer<typeof ImageItemSchema>;
export type TextItem = z.infer<typeof TextItemSchema>;
export type CaptionsItem = z.infer<typeof CaptionsItemSchema>;
export type ShapeItem = z.infer<typeof ShapeItemSchema>;
export type PathItem = z.infer<typeof PathItemSchema>;
export type IconItem = z.infer<typeof IconItemSchema>;
export type AdjustmentItem = z.infer<typeof AdjustmentItemSchema>;
export type CompItem = z.infer<typeof CompItemSchema>;
export type ComponentItem = z.infer<typeof ComponentItemSchema>;
export type BoxItem = z.infer<typeof baseBox> & { children?: Item[] };
export type GroupItem = z.infer<typeof baseGroup> & { children: Item[] };
export type Item = VideoItem | ImageItem | TextItem | CaptionsItem | ShapeItem | PathItem | IconItem | BoxItem | GroupItem | AdjustmentItem | CompItem | ComponentItem;
export type ItemType = Item["type"];

const baseBox = z.strictObject({
  ...baseFields, type: z.literal("box"),
  fill: color.optional(),
  radius: z.number().nonnegative().optional(),
  corner_radii: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  corner_smoothing: z.number().min(0).max(1).optional(),
  border_width: z.number().nonnegative().optional(), border_color: color.optional(),
  clip_content: z.boolean().optional(),
  members_follow: z.boolean().optional(),
  layout: LayoutSchema.optional(),
  layout_guides: z.strictObject({ columns: z.number().int().positive().optional(), rows: z.number().int().positive().optional(), gutter: z.number().nonnegative().optional(), margin: z.number().nonnegative().optional() }).optional(),
  repeat: ArrangeSchema.optional(),
  arrange_effects: z.array(ArrangeEffectSchema).max(16).optional(),
});
const baseGroup = z.strictObject({
  ...baseFields, type: z.literal("group"),
  group_anims: z.array(GroupAnimSchema).max(16).optional(),
});
export const AdjustmentItemSchema = z.strictObject({ ...baseFields, type: z.literal("adjustment") });
export const CompItemSchema = z.strictObject({ ...baseFields, type: z.literal("comp"), comp_id: z.string(), time_offset_ms: z.number().int().optional() });
export const ComponentItemSchema = z.strictObject({ ...baseFields, type: z.literal("component"), component_id: z.string(), props: z.record(z.string(), z.unknown()).default({}) });

export const ItemSchema: z.ZodType<Item> = z.lazy(() =>
  z.discriminatedUnion("type", [
    VideoItemSchema, ImageItemSchema, TextItemSchema, CaptionsItemSchema, ShapeItemSchema, PathItemSchema, IconItemSchema,
    baseBox.extend({ children: z.array(ItemSchema).optional() }),
    baseGroup.extend({ children: z.array(ItemSchema) }),
    AdjustmentItemSchema, CompItemSchema, ComponentItemSchema,
  ]).superRefine((it, ctx) => {
    if (it.end_ms <= it.start_ms) ctx.addIssue({ code: "custom", message: `item "${it.id}": end_ms must be > start_ms` });
  }),
) as unknown as z.ZodType<Item>;

// ───────────────────────────── shots, camera, backgrounds ─────────────────────────────

export const TransitionSchema = z.strictObject({ type: z.enum(TRANSITION_TYPES), duration_ms: ms }).superRefine((t, ctx) => {
  if (t.type !== "cut" && t.duration_ms <= 0) ctx.addIssue({ code: "custom", message: `transition "${t.type}" needs duration_ms > 0` });
});
export type Transition = z.infer<typeof TransitionSchema>;

const camPose = {
  x: z.number().optional(), y: z.number().optional(), zoom: pos.optional(), dolly: z.number().optional(),
  roll_deg: z.number().optional(), orbit_x_deg: z.number().optional(), orbit_y_deg: z.number().min(-85).max(85).optional(),
  pan_deg: z.number().optional(), tilt_deg: z.number().min(-85).max(85).optional(),
  shake: z.number().min(0).max(1).optional(), fov_deg: z.number().min(10).max(120).optional(),
};
export const CameraRestSchema = z.strictObject({
  ...camPose,
  mode: z.enum(["zoom", "dolly", "dollyzoom"]).optional(),
  shake_variant: z.enum(SHAKE_VARIANTS).optional(),
  shake_speed: z.number().min(0.25).max(3).optional(),
  shake_seed: z.number().int().optional(),
});
export type CameraRest = z.infer<typeof CameraRestSchema>;

export const CameraMoveSchema = z.strictObject({
  id, start_ms: ms, end_ms: ms, ease: EasingSchema.default("ease-in-out"),
  mode: z.enum(["zoom", "dolly", "dollyzoom"]).optional(),
  to_x: z.number().optional(), to_y: z.number().optional(), to_zoom: pos.optional(), to_dolly: z.number().optional(),
  to_roll_deg: z.number().optional(), to_orbit_x_deg: z.number().optional(), to_orbit_y_deg: z.number().min(-85).max(85).optional(),
  to_pan_deg: z.number().optional(), to_tilt_deg: z.number().min(-85).max(85).optional(),
  to_shake: z.number().min(0).max(1).optional(), shake_from: z.number().min(0).max(1).optional(), to_fov_deg: z.number().min(10).max(120).optional(),
  shake_variant: z.enum(SHAKE_VARIANTS).optional(), shake_speed: z.number().min(0.25).max(3).optional(),
  align: z.string().optional(), align_from: z.string().optional(),
  channels: z.partialRecord(z.enum(CAMERA_CHANNELS), z.strictObject({ start_ms: ms.optional(), end_ms: ms.optional(), ease: EasingSchema.optional() })).optional(),
  reset_channels: z.array(z.enum(CAMERA_CHANNELS)).optional(),
}).superRefine((m, ctx) => {
  if (m.end_ms <= m.start_ms) ctx.addIssue({ code: "custom", message: `camera move "${m.id}": end_ms must be > start_ms` });
});
export type CameraMove = z.infer<typeof CameraMoveSchema>;

export const CameraCutSchema = z.strictObject({ id, at_ms: ms, ...camPose, align: z.string().optional() });
export type CameraCut = z.infer<typeof CameraCutSchema>;

export const CameraSchema = z.strictObject({
  optics:OpticsSchema.optional(),
  rest: CameraRestSchema.default({}),
  moves: z.array(CameraMoveSchema).default([]),
  cuts: z.array(CameraCutSchema).default([]),
  auto: z.strictObject({
    style: z.enum(["calm", "balanced", "snappy"]), zoom: z.number().min(1.25).max(4),
    points: z.array(z.strictObject({ t: ms, zoom: pos, x: z.number(), y: z.number() })).max(512),
  }).optional(),
});
export type Camera = z.infer<typeof CameraSchema>;

export const BackgroundSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("color"), color }),
  z.strictObject({ mode: z.literal("gradient"), gradient: GradientSchema }),
  z.strictObject({ mode: z.literal("noise"), base_color: color, intensity: z.number().min(0).max(1) }),
  z.strictObject({
    mode: z.literal("shader"), preset: z.enum(SHADER_PRESETS), variant: z.string().optional(), colors: z.array(color).min(1).max(8).optional(),
    speed: z.number().min(0).max(3).optional(), waves: z.number().min(0.25).max(2.5).optional(), focus: z.number().min(0.2).max(2).optional(),
    glow: z.number().min(0).max(2).optional(), shine: z.number().min(0).max(2).optional(), angle: z.number().min(-90).max(90).optional(), seed: z.number().int().optional(),
  }),
  z.strictObject({ mode: z.literal("image"), src: z.string().min(1), color: color.optional(), fit: z.enum(["cover", "contain"]).optional(), dim: z.number().min(0).max(1).optional(), blur: z.number().min(0).max(200).optional() }),
  z.strictObject({ mode: z.literal("clear") }),
]);
export type Background = z.infer<typeof BackgroundSchema>;

export const SpeedCutSchema = z.strictObject({
  id, side: z.enum(["in", "out"]), duration_ms: z.number().int().min(200).max(2000), ratio: z.number().min(1.5).max(5),
  curve: z.enum(["expo", "snap"]).default("expo"), mode: z.enum(["ramp", "whoosh"]).default("whoosh"),
});
export type SpeedCut = z.infer<typeof SpeedCutSchema>;

export const ShotSchema = z.strictObject({
  ...studioMaterial,
  ground:groundSchema.optional(),
  id,
  name: z.string().optional(),
  duration_ms: z.number().int().positive(),
  background: z.union([z.string(), BackgroundSchema]).optional(),
  camera: CameraSchema.default({ rest: {}, moves: [], cuts: [] }),
  transition_in: TransitionSchema.optional(),
  transition_out: TransitionSchema.optional(),
  items: z.array(ItemSchema).default([]),
  effects: z.array(EffectSchema).max(32).optional(),
  moves: z.array(MoveSchema).optional(),
  bindings: z.array(BindingSchema).optional(),
  speed_cuts: z.array(SpeedCutSchema).max(2).optional(),
  animate_on: z.number().int().min(1).max(12).optional(),
});
export type Shot = z.infer<typeof ShotSchema>;

// ───────────────────────────── sounds, markers, comps, project ─────────────────────────────

export const SoundSchema = z.strictObject({
  ...mixFields,
  id,
  name: z.string().optional(),
  src: z.string().min(1),
  start_ms: ms.default(0),
  anchor_shot_id: z.string().optional(),
  anchor_offset_ms: z.number().int().optional(),
  align: z.enum(["start", "peak"]).optional(),
  peak_ms: ms.optional(),
  trim_start_ms: ms.optional(),
  trim_end_ms: ms.optional(),
  volume: z.number().min(0).max(4).optional(),
  pan: z.number().min(-1).max(1).optional(),
  fade_in_ms: ms.optional(),
  fade_out_ms: ms.optional(),
  speed: z.number().min(0.5).max(2).optional(),
  loop: z.boolean().optional(),
  muted: z.boolean().optional(),
  category: z.string().optional(),
  duck_under_speech: z.strictObject({ target_volume: z.number().min(0).max(2), attack_ms: ms, release_ms: ms }).optional(),
  effects: AudioFxSchema.optional(),
  automation: AutomationSchema.optional(),
  moves: z.array(MoveSchema).optional(),
}).superRefine((s, ctx) => {
  for (const m of s.moves ?? []) if (m.prop !== "volume" && m.prop !== "pan") ctx.addIssue({ code: "custom", message: `sound "${s.id}": move "${m.id}" animates "${m.prop}", sounds only accept "volume" or "pan"` });
  if (s.align === "peak" && s.peak_ms === undefined) ctx.addIssue({ code: "custom", message: `sound "${s.id}": align "peak" needs peak_ms (add_sound computes it)` });
});
export type Sound = z.infer<typeof SoundSchema>;

export const MarkerSchema = z.strictObject({
  id, at_ms: ms, duration_ms: ms.optional(), label: z.string().optional(),
  color: z.enum(["yellow", "red", "orange", "green", "blue", "purple"]).default("yellow"),
});
export type Marker = z.infer<typeof MarkerSchema>;

export const StageSchema = z.strictObject({
  color_space:z.literal("bt709").optional(),
  width: z.number().int().min(16).max(8192),
  height: z.number().int().min(16).max(8192),
  fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]).default(30),
  background: z.string().default("#0B0D12"),
  safe_zone: z.enum(["tiktok", "reels", "shorts", "off"]).optional(),
});
export type Stage = z.infer<typeof StageSchema>;

export const CompSchema = z.strictObject({
  id, name: z.string().optional(),
  width: z.number().int().min(16).max(8192), height: z.number().int().min(16).max(8192),
  fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]).default(30),
  background: z.string().default("#00000000"),
  x: z.number().default(0), y: z.number().default(0),
  shots: z.array(ShotSchema).default([]),
  export_settings: z.array(z.strictObject({ size: z.number().positive(), format: z.enum(["png", "jpg", "webp"]) })).optional(),
  layout_guides: z.strictObject({ columns: z.number().int().positive().optional(), rows: z.number().int().positive().optional(), gutter: z.number().nonnegative().optional(), margin: z.number().nonnegative().optional() }).optional(),
  rendered_src: z.string().optional(),
});
export type Comp = z.infer<typeof CompSchema>;

export const CustomEffectSchema = z.strictObject({
  id: z.string().regex(/^cx_[a-z0-9_]+$/, "custom effect ids must look like cx_name"),
  name: z.string().optional(),
  glsl: z.string().min(10),
  controls: z.array(z.strictObject({
    name: z.string().regex(/^[a-z][a-z0-9_]*$/), type: z.enum(["float", "color", "vec2", "bool"]),
    default: z.union([z.number(), z.string(), z.boolean(), vec2]), min: z.number().optional(), max: z.number().optional(),
  })).max(16).default([]),
  maps: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)).max(3).default([]),
});
export type CustomEffect = z.infer<typeof CustomEffectSchema>;

export const ComponentPropSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  type: z.enum(["text", "image", "color", "visible", "number", "font", "choice"]),
  default: z.unknown(),
  options: z.array(z.string()).optional(),
  bind: z.array(z.strictObject({ item_id: z.string(), field: z.string() })).min(1),
});
export const ComponentDefSchema = z.strictObject({
  id, name: z.string(), root: z.lazy(() => ItemSchema), props: z.array(ComponentPropSchema).max(32).default([]),
});
export type ComponentDef = z.infer<typeof ComponentDefSchema>;

export const BrandSchema = z.strictObject({
  name: z.string().optional(),
  colors: z.record(z.string(), color).default({}),
  fonts: z.record(z.string(), z.string()).default({}),
  logo: z.string().optional(),
  source_url: z.string().optional(),
  motion: z.strictObject({ easing: EasingSchema.optional(), duration_ms: ms.optional(), stagger_ms: ms.optional(), energy: z.enum(["calm", "balanced", "snappy"]).optional() }).optional(),
});
export type Brand = z.infer<typeof BrandSchema>;

export const spliceTypes=["hard_cut","whip_throw","silhouette_flash","rack_focus_cut","slide_push","window_reveal","tile_flash_cut","flash_frame","glitch_cut","dissolve"] as const;
export const SpliceSchema=z.strictObject({
  id, to_shot_id:id, to_item_id:id.optional(),start_ms:ms.optional(),end_ms:ms.optional(),
  type:z.enum(spliceTypes),duration_ms:ms.default(300),
  straddle_bias:z.union([z.number().min(-1).max(1),z.strictObject({pre_frames:ms,post_frames:ms}),z.string().regex(/^-\d+f\/\+\d+f$/)]).optional(),
  direction_angle:z.number().default(0),blur_strength:z.number().nonnegative().default(1),
  speed_curve:z.union([EasingSchema,z.strictObject({out:EasingSchema,in:EasingSchema})]).optional(),
  flash_color:z.string().optional(),glow_radius:positivePx.default(24),
  target_track:z.enum(["background","foreground","all"]).default("all"),
  carry_velocity:z.boolean().default(true),window:z.enum(["slit","diagonal_band","iris","sliding_window"]).default("slit"),
  blend_space:z.enum(["oklab","linear"]).default("oklab"),
});
export type Splice=z.infer<typeof SpliceSchema>;
import { worldSchema } from "./world.js";
export const ProjectSchema = z.strictObject({
  version: z.enum(["0.2", "0.3"]),
  tokens: tokenSchema.default(() => ({ ...defaults })),
  macros: z.array(macroSchema).optional(),
  anchors: z.array(linkSchema).optional(),
  world:worldSchema.optional(),
  splices:z.array(SpliceSchema).optional(),
  space: spaceSchema.optional(),
  stage: StageSchema,
  shots: z.array(ShotSchema),
  comps: z.array(CompSchema).default([]),
  sounds: z.array(SoundSchema).default([]),
  loudness_master: loudnessSchema.optional(),
  markers: z.array(MarkerSchema).default([]),
  brand: BrandSchema.optional(),
  easing_presets: z.record(z.string(), EasingSchema).default({}),
  custom_effects: z.array(CustomEffectSchema).default([]),
  components: z.array(ComponentDefSchema).default([]),
});
export type Project = z.infer<typeof ProjectSchema>;

// ───────────────────────────── helpers ─────────────────────────────

export function childrenOf(it: Item): Item[] | undefined {
  return (it as BoxItem | GroupItem).children;
}

/** Walk every item (depth-first, including box/group children). */
export function walkItems(items: Item[], fn: (it: Item, parent: Item | null, depth: number) => void, parent: Item | null = null, depth = 0): void {
  for (const it of items) {
    fn(it, parent, depth);
    const kids = childrenOf(it);
    if (kids) walkItems(kids, fn, it, depth + 1);
  }
}

/** Every shot in the project: main timeline first, then each comp's shots. */
export function allShots(p: Project): Array<{ shot: Shot; comp: Comp | null }> {
  return [...p.shots.map((shot) => ({ shot, comp: null })), ...p.comps.flatMap((c) => c.shots.map((shot) => ({ shot, comp: c })))];
}

type AnyIssue = { code: string; path: PropertyKey[]; message: string; errors?: AnyIssue[][]; keys?: string[] };
/** Human-readable issues: unions are expanded to the closest-matching branch (deepest path, fewest issues). */
function flattenIssue(i: AnyIssue, prefix: PropertyKey[]): string[] {
  const at = [...prefix, ...i.path];
  if (i.code === "invalid_union" && i.errors?.length) {
    const scored = i.errors.map((branch) => ({ branch, depth: Math.max(0, ...branch.map((b) => b.path.length)), n: branch.length }));
    scored.sort((a, b) => b.depth - a.depth || a.n - b.n);
    const best = scored[0];
    if (best.depth > 0 || best.n === 1) return best.branch.flatMap((b) => flattenIssue(b, at));
    return [`${at.length ? at.join(".") + ": " : ""}${i.message} (matches none of ${i.errors.length} accepted shapes)`];
  }
  const msg = i.code === "unrecognized_keys" && i.keys ? `unknown key(s) ${i.keys.map((k) => `"${k}"`).join(", ")}` : i.message;
  return [`${at.length ? at.join(".") + ": " : ""}${msg}`];
}
export function formatZodError(err: z.ZodError): string {
  return [...new Set((err.issues as unknown as AnyIssue[]).flatMap((i) => flattenIssue(i, [])))].slice(0, 8).join("; ");
}

// ───────────────────────────── v0.1 → v0.2 migration ─────────────────────────────

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);

function migrateEase(e: unknown): unknown { return e; }

function migrateMove(m: Rec): Rec {
  const out: Rec = { ...m };
  if (out.prop === "radius") out.prop = "radius";
  out.ease = migrateEase(out.ease ?? "ease-in-out");
  return out;
}

function migrateItem(raw: Rec): Rec {
  const it: Rec = { ...raw };
  if (Array.isArray(it.moves)) it.moves = (it.moves as Rec[]).map(migrateMove);
  if (Array.isArray(it.children)) it.children = (it.children as Rec[]).map(migrateItem);
  switch (it.type) {
    case "video": {
      if (!it.pieces) {
        const piece: Rec = { src_in_ms: it.trim_start_ms ?? 0 };
        if (it.trim_end_ms !== undefined) piece.src_out_ms = it.trim_end_ms;
        if (it.speed !== undefined) piece.speed = it.speed;
        if (it.freeze_at_ms !== undefined) { piece.src_in_ms = it.freeze_at_ms; piece.hold_ms = Math.max(1, (it.end_ms as number) - (it.start_ms as number)); delete piece.src_out_ms; delete piece.speed; }
        it.pieces = [piece];
      }
      const audio: Rec = isRec(it.audio) ? { ...it.audio } : {};
      if (it.volume !== undefined) audio.volume = it.volume;
      if (it.muted !== undefined) audio.muted = it.muted;
      if (Object.keys(audio).length) it.audio = audio;
      for (const k of ["trim_start_ms", "trim_end_ms", "speed", "freeze_at_ms", "volume", "muted"]) delete it[k];
      break;
    }
    case "text": {
      if (Array.isArray(it.spans)) {
        let content = "";
        const styles: Rec[] = [];
        for (const s of it.spans as Rec[]) {
          const text = String(s.text ?? "");
          const style: Rec = {};
          if (s.color) style.color = s.color;
          if (s.weight) style.weight = s.weight;
          if (s.italic) style.italic = s.italic;
          if (s.bg) style.bg = s.bg;
          if (Object.keys(style).length && text.length) styles.push({ start: content.length, end: content.length + text.length, style });
          content += text;
        }
        it.content = content;
        if (styles.length) it.styles = styles;
        delete it.spans;
      }
      if (isRec(it.shadow)) {
        const s = it.shadow as Rec;
        it.shadows = [{ id: `${it.id}_shadow`, type: "drop", x: s.x, y: s.y, blur: s.blur, spread: 0, color: s.color, opacity: 1 }];
        delete it.shadow;
      }
      if (isRec(it.animate_by)) {
        const a = it.animate_by as Rec;
        const unit = a.unit === "char" ? "character" : a.unit === "whole" ? "none" : a.unit;
        const k: Rec = { duration_ms: a.duration_ms, stagger_mode: unit, stagger_delay_ms: a.stagger_ms, fade: true };
        if (a.effect === "slide_up") { k.slide_y = Math.round(Number(it.size) * 0.55); k.easing = a.ease ?? "snap"; }
        else if (a.effect === "pop") { k.scale_from = 0.4; k.easing = a.ease ?? "overshoot"; }
        else k.easing = a.ease ?? "ease-out";
        it.entrance = k;
        delete it.animate_by;
      }
      if (it.content === undefined) it.content = "";
      break;
    }
    case "shape": {
      const kind = it.kind;
      const stroke: Rec = {};
      if (it.stroke_color !== undefined) stroke.color = it.stroke_color;
      if (it.stroke_width !== undefined) stroke.width = it.stroke_width;
      delete it.stroke_color; delete it.stroke_width;
      if (kind === "svg_path") {
        it.type = "path";
        delete it.kind;
        it.d = it.d ?? "M0 0";
        if (it.draw_progress !== undefined) it.path_reveal = it.draw_progress;
        delete it.draw_progress; delete it.points;
        if (it.moves) for (const m of it.moves as Rec[]) if (m.prop === "draw_progress") m.prop = "path_reveal";
        stroke.cap = "round"; stroke.join = "round";
        stroke.width ??= 6; stroke.color ??= "#fff";
        it.stroke = stroke;
        break;
      }
      if (kind === "circle" || kind === "ring") it.kind = "ellipse";
      if (kind === "rect") it.kind = "rectangle";
      if (kind === "ring") delete it.fill;
      if (kind === "line" || kind === "arrow" || kind === "ring" || stroke.color !== undefined) {
        stroke.cap = "round"; stroke.join = "round";
        stroke.width ??= 6; stroke.color ??= "#fff";
        it.stroke = stroke;
      }
      delete it.d;
      break;
    }
    case "box": {
      if (it.clip_inside !== undefined) { it.clip_content = it.clip_inside; delete it.clip_inside; }
      if (isRec(it.layout) && (it.layout as Rec).enabled === undefined) it.layout = { enabled: true, ...(it.layout as Rec) };
      if (isRec(it.shadow)) {
        const s = it.shadow as Rec;
        it.shadows = [{ id: `${it.id}_shadow`, type: "drop", x: s.x, y: s.y, blur: s.blur, spread: s.spread ?? 0, color: s.color, opacity: 1 }];
        delete it.shadow;
      }
      if (typeof it.backdrop_blur === "number") { it.layer_fx = { ...(isRec(it.layer_fx) ? it.layer_fx : {}), backdrop_blur: it.backdrop_blur }; delete it.backdrop_blur; }
      break;
    }
  }
  return it;
}

function migrateCamera(c: unknown): Rec {
  const cam: Rec = isRec(c) ? { ...c } : {};
  const rest: Rec = isRec(cam.rest) ? { ...(cam.rest as Rec) } : {};
  if (rest.rotation_deg !== undefined) { rest.roll_deg = rest.rotation_deg; delete rest.rotation_deg; }
  const moves = (Array.isArray(cam.moves) ? cam.moves : []).map((m) => {
    const o: Rec = { ...(m as Rec) };
    if (o.to_rotation_deg !== undefined) { o.to_roll_deg = o.to_rotation_deg; delete o.to_rotation_deg; }
    return o;
  });
  return { rest, moves, cuts: Array.isArray(cam.cuts) ? cam.cuts : [] };
}

/** Upgrade any v0.1 project document to v0.2 (pure; v0.2 input is returned unchanged). */
export function migrateProject(data: unknown): unknown {
  if (!isRec(data) || data.version !== "0.1") return data;
  const p: Rec = { ...data, version: "0.2" };
  const stage: Rec = { ...(data.stage as Rec) };
  p.stage = stage;
  p.shots = ((data.shots as Rec[]) ?? []).map((s) => ({ ...s, camera: migrateCamera(s.camera), items: ((s.items as Rec[]) ?? []).map(migrateItem) }));
  p.sounds = ((data.sounds as Rec[]) ?? []).map((s) => ({ ...s, moves: Array.isArray(s.moves) ? (s.moves as Rec[]).map(migrateMove) : undefined }));
  return p;
}
