import { z } from "zod";

const unit=z.number().min(0).max(1),px=z.number(),length=px.nonnegative(),ms=length.int(),positive=px.positive();
const font_weight=px.min(100).max(900);
const glow=z.strictObject({color:z.string(),radius_px:length,intensity:length.default(1)});
const border=z.strictObject({color:z.string(),width_px:length});
export const textGradient=z.strictObject({
  type:z.enum(["linear","radial"]).default("linear"),angle_deg:px.default(90),
  stops:z.array(z.union([z.string(),z.strictObject({position:unit,color:z.string()})])).min(2).max(16)
});
const voice={
  font_family:z.string().optional(),weight:font_weight.optional(),italic:z.boolean().optional(),
  size:positive.optional(),stretch:z.union([positive,z.tuple([positive,positive])]).optional(),
  color:z.string().optional(),gradient:textGradient.optional(),glow:glow.optional(),
};
const sweep=z.strictObject({start_ms:ms.default(0),duration_ms:ms.positive().default(200),color:z.string(),
  direction_angle:px.default(0),softness:unit.default(.18)});
const letter=z.union([px,z.string().regex(/^-?(?:\d+(?:\.\d*)?|\.\d+)(em|px)$/)]);
export const TypeDesign=z.strictObject({
  stretch_x:positive.default(1),stretch_y:positive.default(1),
  letter_spacing:letter.default(0),
  vertical_alignment:z.enum(["top","center","bottom","baseline"]).default("top"),
  gradient_fill:textGradient.optional(),outline:border.optional(),
  drop_shadow:z.strictObject({offset_x:px,offset_y:px,blur_px:length,color:z.string(),opacity:unit.default(1)}).optional(),
  outer_glow:glow.optional(),background_box:z.strictObject({
    shape:z.enum(["none","pill","rounded_card","full_bar"]),padding_x:length.default(18),padding_y:length.default(10),
    corner_radius:length.default(14),fill_color:z.string().default("#151515"),opacity:unit.default(1),border:border.optional(),
  }).optional(),
  texture_overlay:z.strictObject({type:z.enum(["paper","grain","halftone"]),opacity:unit.default(.18),size:positive.default(3)}).optional(),
  inline_spans:z.array(z.strictObject({word_index:ms,end_index:ms.optional(),...voice})).optional(),
  two_tier_lockup:z.strictObject({hero:z.string().min(1),overlap_px:px.default(0),offset_x:px.default(0),offset_y:px.default(0),...voice}).optional(),
  fixed_slot_layout:z.boolean().default(true),shared_word_lock:z.union([z.boolean(),z.string()]).default(false),
  ink_bounds_align:z.boolean().default(true),
  auto_clear_stack:z.union([z.boolean(),z.strictObject({group:z.string().default("default"),min_gap_px:length.default(6)})]).default(true),
  word_timings:z.array(z.tuple([ms,ms])).optional(),
  active_word_style:z.strictObject({
    color:z.string().optional(),scale_bump:positive.optional(),glow:glow.optional(),
    highlight_pill:z.strictObject({color:z.string(),padding_x:length.default(8),padding_y:length.default(6),corner_radius:length.default(12),slide_ms:ms.default(150)}).optional(),
  }).optional(),
  inactive_word_opacity:unit.default(.42),reveal_words:z.boolean().default(false),
  wipe_highlight:sweep.extend({unit:z.enum(["line","word"]).default("line")}).optional(),
  light_veil_reveal:sweep.optional(),
  number_counter:z.strictObject({start_val:px,end_val:px,prefix:z.string().default(""),suffix:z.string().default(""),decimals:ms.max(12).default(0),comma_format:z.boolean().default(true),
    duration_ms:ms.positive().optional(),start_ms:ms.default(0)}).optional(),
});
export type Design=z.infer<typeof TypeDesign>;
export const typeInput=TypeDesign.extend({
  content:z.string().default(""),font_family:z.string().default("Inter"),font_weight:font_weight.default(600),italic:z.boolean().default(false),
  text_case:z.enum(["as_is","lowercase","uppercase","title_case"]).default("as_is"),
  font_size:z.union([positive,z.string().regex(/^\d*\.?\d+%$/)]).default(80),
  line_height:positive.default(1.08),alignment:z.enum(["left","center","right"]).default("left"),
  max_width:positive.optional(),color:z.string().default("$ink"),placement_plane:z.enum(["front","hud","behind_subject"]).default("front"),
});
export function wordsOf(s:string){return s.trim().split(/\s+/u).filter(Boolean);}
