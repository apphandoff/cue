// cue v0.1 — project.json schema (Zod) + TS types.
// One spatial unit: canvas px. One time unit: integer ms, shot-local for items/moves/camera.
import { z } from "zod";

export const EASING_NAMES = [
  "linear", "ease-in", "ease-out", "ease-in-out",
  "snap", "snap-in", "snap-out", "overshoot", "hold",
] as const;

export const ANIM_PROPS = [
  "x", "y", "w", "h", "scale", "scale_x", "scale_y",
  "rotation_deg", "opacity", "radius", "blur", "draw_progress", "volume",
] as const;

export const TRANSITION_TYPES = [
  "cut", "crossfade", "dip_black", "dip_white",
  "slide_left", "slide_right", "slide_up", "slide_down",
  "wipe_left", "wipe_right", "wipe_up", "wipe_down",
  "whip_pan", "zoom_cut",
] as const;

const ms = z.number().int().nonnegative();
const id = z.string().min(1).regex(/^[A-Za-z0-9_\-.:]+$/, "ids may only contain letters, digits, _ - . :");

export const EasingSchema = z.union([
  z.enum(EASING_NAMES),
  z.tuple([z.number(), z.number(), z.number(), z.number()]),
]);
export type Easing = z.infer<typeof EasingSchema>;

export const AnimPropSchema = z.enum(ANIM_PROPS);
export type AnimProp = z.infer<typeof AnimPropSchema>;

export const MoveSchema = z.strictObject({
  id,
  prop: AnimPropSchema,
  start_ms: ms,
  end_ms: ms,
  from_delta: z.number().optional(),
  to_delta: z.number().optional(),
  to: z.number().optional(),
  pin: z.boolean().optional(),
  ease: EasingSchema,
}).superRefine((m, ctx) => {
  if (m.ease === "hold" ? m.end_ms < m.start_ms : m.end_ms <= m.start_ms) {
    ctx.addIssue({ code: "custom", message: `move "${m.id}": end_ms must be ${m.ease === "hold" ? ">=" : ">"} start_ms` });
  }
  if (m.pin && m.to === undefined) {
    ctx.addIssue({ code: "custom", message: `move "${m.id}": pin: true requires an absolute "to" value` });
  }
  if (!m.pin && m.to !== undefined) {
    ctx.addIssue({ code: "custom", message: `move "${m.id}": "to" is only valid with pin: true (use to_delta otherwise)` });
  }
});
export type Move = z.infer<typeof MoveSchema>;

export const TransitionSchema = z.strictObject({
  type: z.enum(TRANSITION_TYPES),
  duration_ms: ms,
}).superRefine((t, ctx) => {
  if (t.type !== "cut" && t.duration_ms <= 0) ctx.addIssue({ code: "custom", message: `transition "${t.type}" needs duration_ms > 0` });
});
export type Transition = z.infer<typeof TransitionSchema>;

export const CameraMoveSchema = z.strictObject({
  id,
  start_ms: ms,
  end_ms: ms,
  to_x: z.number().optional(),
  to_y: z.number().optional(),
  to_zoom: z.number().positive().optional(),
  to_rotation_deg: z.number().optional(),
  ease: EasingSchema,
}).superRefine((m, ctx) => {
  if (m.end_ms <= m.start_ms) ctx.addIssue({ code: "custom", message: `camera move "${m.id}": end_ms must be > start_ms` });
});
export type CameraMove = z.infer<typeof CameraMoveSchema>;

export const CameraRestSchema = z.strictObject({
  x: z.number().default(0),
  y: z.number().default(0),
  zoom: z.number().positive().default(1),
  rotation_deg: z.number().default(0),
});

export const CameraSchema = z.strictObject({
  rest: CameraRestSchema.default({ x: 0, y: 0, zoom: 1, rotation_deg: 0 }),
  moves: z.array(CameraMoveSchema).default([]),
});
export type Camera = z.infer<typeof CameraSchema>;

const PivotSchema = z.union([
  z.enum(["center", "top-left", "top-right", "bottom-left", "bottom-right", "top", "bottom", "left", "right"]),
  z.tuple([z.number(), z.number()]),
]);
export type Pivot = z.infer<typeof PivotSchema>;

const FitSchema = z.enum(["cover", "contain", "fill"]);
const CropSchema = z.strictObject({
  top: z.number().min(0).max(1).optional(),
  right: z.number().min(0).max(1).optional(),
  bottom: z.number().min(0).max(1).optional(),
  left: z.number().min(0).max(1).optional(),
});
const ShadowSchema = z.strictObject({ x: z.number(), y: z.number(), blur: z.number().nonnegative(), color: z.string() });
const BoxShadowSchema = z.strictObject({ x: z.number(), y: z.number(), blur: z.number().nonnegative(), spread: z.number().optional(), color: z.string() });

const baseFields = {
  id,
  start_ms: ms,
  end_ms: ms,
  x: z.number(),
  y: z.number(),
  w: z.number().positive().optional(),
  h: z.number().positive().optional(),
  scale_x: z.number().optional(),
  scale_y: z.number().optional(),
  rotation_deg: z.number().optional(),
  opacity: z.number().min(0).max(1).optional(),
  pivot: PivotSchema.optional(),
  blend_mode: z.enum(["normal", "multiply", "screen", "overlay"]).optional(),
  filters: z.strictObject({
    brightness: z.number().nonnegative().optional(),
    contrast: z.number().nonnegative().optional(),
    saturation: z.number().nonnegative().optional(),
    blur: z.number().nonnegative().optional(),
    grayscale: z.number().min(0).max(1).optional(),
  }).optional(),
  moves: z.array(MoveSchema).optional(),
};

export const VideoItemSchema = z.strictObject({
  ...baseFields,
  type: z.literal("video"),
  src: z.string().min(1),
  trim_start_ms: ms.optional(),
  trim_end_ms: ms.optional(),
  speed: z.number().min(0.25).max(4).optional(),
  fit: FitSchema.optional(),
  crop: CropSchema.optional(),
  flip_x: z.boolean().optional(),
  flip_y: z.boolean().optional(),
  freeze_at_ms: ms.optional(),
  muted: z.boolean().optional(),
  volume: z.number().min(0).max(2).optional(),
});

export const ImageItemSchema = z.strictObject({
  ...baseFields,
  type: z.literal("image"),
  src: z.string().min(1),
  fit: FitSchema.optional(),
  crop: CropSchema.optional(),
  flip_x: z.boolean().optional(),
  flip_y: z.boolean().optional(),
});

export const SpanSchema = z.strictObject({
  text: z.string(),
  color: z.string().optional(),
  weight: z.number().optional(),
  italic: z.boolean().optional(),
  bg: z.string().optional(),
});

export const TextItemSchema = z.strictObject({
  ...baseFields,
  type: z.literal("text"),
  content: z.string().optional(),
  spans: z.array(SpanSchema).optional(),
  font: z.string().optional(),
  font_url: z.string().optional(),
  size: z.number().positive(),
  weight: z.number().optional(),
  line_height: z.number().positive().optional(),
  letter_spacing: z.number().optional(),
  align: z.enum(["left", "center", "right"]).optional(),
  color: z.string(),
  pill_bg: z.strictObject({ color: z.string(), padding_x: z.number().nonnegative(), padding_y: z.number().nonnegative(), radius: z.number().nonnegative() }).optional(),
  shadow: ShadowSchema.optional(),
  animate_by: z.strictObject({
    unit: z.enum(["whole", "line", "word", "char"]),
    stagger_ms: ms,
    effect: z.enum(["fade", "slide_up", "pop"]),
    duration_ms: z.number().int().positive(),
    ease: EasingSchema.optional(),
  }).optional(),
}).superRefine((t, ctx) => {
  if ((t.content === undefined) === (t.spans === undefined)) {
    ctx.addIssue({ code: "custom", message: `text "${t.id}": set exactly one of "content" or "spans"` });
  }
});

export const CaptionWordSchema = z.strictObject({ text: z.string().min(1), start_ms: ms, end_ms: ms });

export const CaptionsItemSchema = z.strictObject({
  ...baseFields,
  type: z.literal("captions"),
  words: z.array(CaptionWordSchema),
  font: z.string().optional(),
  size: z.number().positive(),
  weight: z.number().optional(),
  color: z.string(),
  active_color: z.string(),
  active_bg: z.string().optional(),
  active_scale: z.number().positive().optional(),
  max_words_per_line: z.number().int().positive().optional(),
  max_lines: z.number().int().positive().optional(),
  safe_margin_x: z.number().nonnegative().optional(),
});

export const ShapeItemSchema = z.strictObject({
  ...baseFields,
  type: z.literal("shape"),
  kind: z.enum(["line", "arrow", "circle", "ring", "rect", "svg_path"]),
  points: z.array(z.tuple([z.number(), z.number()])).optional(),
  d: z.string().optional(),
  stroke_color: z.string().optional(),
  stroke_width: z.number().nonnegative().optional(),
  fill: z.string().optional(),
  draw_progress: z.number().min(0).max(1).optional(),
}).superRefine((s, ctx) => {
  if ((s.kind === "line" || s.kind === "arrow") && (!s.points || s.points.length < 2)) {
    ctx.addIssue({ code: "custom", message: `shape "${s.id}": kind "${s.kind}" needs at least 2 points` });
  }
  if (s.kind === "svg_path" && !s.d) ctx.addIssue({ code: "custom", message: `shape "${s.id}": svg_path needs "d"` });
});

export type VideoItem = z.infer<typeof VideoItemSchema>;
export type ImageItem = z.infer<typeof ImageItemSchema>;
export type TextItem = z.infer<typeof TextItemSchema>;
export type CaptionsItem = z.infer<typeof CaptionsItemSchema>;
export type ShapeItem = z.infer<typeof ShapeItemSchema>;
export type BoxItem = z.infer<typeof baseBox> & { children?: Item[] };
export type GroupItem = z.infer<typeof baseGroup> & { children: Item[] };
export type Item = VideoItem | ImageItem | TextItem | CaptionsItem | ShapeItem | BoxItem | GroupItem;
export type ItemType = Item["type"];

const baseBox = z.strictObject({
  ...baseFields,
  type: z.literal("box"),
  fill: z.string().optional(),
  radius: z.number().nonnegative().optional(),
  border_width: z.number().nonnegative().optional(),
  border_color: z.string().optional(),
  shadow: BoxShadowSchema.optional(),
  backdrop_blur: z.number().nonnegative().optional(),
  clip_inside: z.boolean().optional(),
  layout: z.strictObject({
    direction: z.enum(["row", "column"]),
    gap: z.number().nonnegative().optional(),
    padding: z.number().nonnegative().optional(),
    align: z.enum(["start", "center", "end"]).optional(),
    justify: z.enum(["start", "center", "end", "space-between"]).optional(),
  }).optional(),
});
const baseGroup = z.strictObject({ ...baseFields, type: z.literal("group") });

export const ItemSchema: z.ZodType<Item> = z.lazy(() =>
  z.discriminatedUnion("type", [
    VideoItemSchema,
    ImageItemSchema,
    TextItemSchema,
    CaptionsItemSchema,
    ShapeItemSchema,
    baseBox.extend({ children: z.array(ItemSchema).optional() }),
    baseGroup.extend({ children: z.array(ItemSchema) }),
  ]).superRefine((it, ctx) => {
    if (it.end_ms <= it.start_ms) ctx.addIssue({ code: "custom", message: `item "${it.id}": end_ms must be > start_ms` });
  }),
) as unknown as z.ZodType<Item>;

export const ShotSchema = z.strictObject({
  id,
  duration_ms: z.number().int().positive(),
  background: z.string().optional(),
  camera: CameraSchema.default({ rest: { x: 0, y: 0, zoom: 1, rotation_deg: 0 }, moves: [] }),
  transition_in: TransitionSchema.optional(),
  transition_out: TransitionSchema.optional(),
  items: z.array(ItemSchema).default([]),
});
export type Shot = z.infer<typeof ShotSchema>;

export const SoundSchema = z.strictObject({
  id,
  src: z.string().min(1),
  start_ms: ms,
  trim_start_ms: ms.optional(),
  trim_end_ms: ms.optional(),
  volume: z.number().min(0).max(2).optional(),
  fade_in_ms: ms.optional(),
  fade_out_ms: ms.optional(),
  speed: z.number().min(0.5).max(2).optional(),
  loop: z.boolean().optional(),
  duck_under_speech: z.strictObject({
    target_volume: z.number().min(0).max(2),
    attack_ms: ms,
    release_ms: ms,
  }).optional(),
  moves: z.array(MoveSchema).optional(),
}).superRefine((s, ctx) => {
  for (const m of s.moves ?? []) {
    if (m.prop !== "volume") ctx.addIssue({ code: "custom", message: `sound "${s.id}": move "${m.id}" animates "${m.prop}", but sounds only accept prop "volume"` });
  }
});
export type Sound = z.infer<typeof SoundSchema>;

export const StageSchema = z.strictObject({
  width: z.number().int().positive().max(8192),
  height: z.number().int().positive().max(8192),
  fps: z.union([z.literal(24), z.literal(30), z.literal(60)]).default(30),
  background: z.string().default("#0B0D12"),
});

export const ProjectSchema = z.strictObject({
  version: z.literal("0.1"),
  stage: StageSchema,
  shots: z.array(ShotSchema),
  sounds: z.array(SoundSchema).default([]),
});
export type Project = z.infer<typeof ProjectSchema>;
export type Stage = Project["stage"];

/** Rest value of an animatable prop on an item (what lanes add their deltas to). */
export function restValue(item: Item | Sound, prop: AnimProp): number {
  const a = item as Record<string, unknown>;
  const num = (k: string, d: number) => (typeof a[k] === "number" ? (a[k] as number) : d);
  switch (prop) {
    case "x": return num("x", 0);
    case "y": return num("y", 0);
    case "w": return num("w", 0);
    case "h": return num("h", 0);
    case "scale": return 1;
    case "scale_x": return num("scale_x", 1);
    case "scale_y": return num("scale_y", 1);
    case "rotation_deg": return num("rotation_deg", 0);
    case "opacity": return num("opacity", 1);
    case "radius": return num("radius", 0);
    case "blur": return typeof (a.filters as Record<string, unknown> | undefined)?.blur === "number" ? ((a.filters as Record<string, number>).blur) : 0;
    case "draw_progress": return num("draw_progress", 1);
    case "volume": return num("volume", 1);
  }
}

/** Walk every item (depth-first, including box/group children). */
export function walkItems(items: Item[], fn: (it: Item, parent: Item | null, depth: number) => void, parent: Item | null = null, depth = 0): void {
  for (const it of items) {
    fn(it, parent, depth);
    const kids = (it as BoxItem | GroupItem).children;
    if (kids) walkItems(kids, fn, it, depth + 1);
  }
}

export function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.length ? i.path.join(".") + ": " : ""}${i.message}`).join("; ");
}
