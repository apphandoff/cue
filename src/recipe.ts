import { z } from "zod";

export const safeName = z.string().regex(/^[A-Za-z0-9][\w-]{0,95}$/);
export const slotSchema = z.strictObject({
  name: safeName,
  type: z.enum(["video", "footage", "image", "audio", "media", "font", "lut", "text", "color", "number", "video[]", "media[]", "text[]"]),
  bind: z.array(z.strictObject({
    item_id: z.string().optional(), shot_id: z.string().optional(), sound_id: z.string().optional(), token: z.string().optional(),
    field: z.string().optional(), index: z.number().int().nonnegative().optional(),
  })).min(1),
});
export const spaceSchema = z.strictObject({
  name: safeName, typed_slots: z.array(slotSchema), dial_defaults: z.record(z.string(), z.unknown()).default({}),
  unbound: z.array(z.string()).default([]),
});

export const macroSchema = z.strictObject({
  name: safeName,
  exposed_dials: z.record(safeName, z.strictObject({
    type: z.enum(["string", "number", "boolean", "color", "object", "array", "text", "media"]),
    default: z.unknown().optional(), options: z.array(z.string()).optional(),
    min: z.number().optional(), max: z.number().optional(), required: z.boolean().optional(),
  })),
  template: z.array(z.record(z.string(), z.unknown())).min(1).max(200),
});
export type MacroSpec = z.infer<typeof macroSchema>;
export type Slot = z.infer<typeof slotSchema>;

export const anchorFields = {
  anchor: z.union([z.string(), z.strictObject({ start: z.string().optional(), end: z.string().optional() })]).optional(),
  anchor_lock: z.string().optional(),
  pin_to_range: z.string().optional(),
};
export const linkSchema = z.strictObject({
  target_id: z.string(), ...anchorFields, offset_ms: z.number().optional(), tail_ms: z.number().optional()
});
