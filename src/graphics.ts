import {z} from "zod";

const n=z.number(),positive=n.positive(),unit=n.min(0).max(1),count=n.int().nonnegative(),color=z.string().min(1);
const text=z.string(),accent_color=color.default("$accent"),stroke_width=positive.default(3),ink=color.default("$ink");
const shadow=z.strictObject({offset_x:n.default(0),offset_y:n.default(14),blur_px:n.nonnegative().default(32),color:color.default("#101011"),opacity:unit.default(.3)});
const font=z.strictObject({font_family:text.default("Inter"),font_weight:n.min(100).max(900).default(640),font_size:positive.optional(),italic:z.boolean().default(false),color:ink});
const src=z.union([text,z.strictObject({src:text,in_point:count.default(0),muted:z.boolean().default(true),
  reframe_crop:z.strictObject({focus_x:unit.default(.5),focus_y:unit.default(.5),zoom:n.min(1).default(1)}).optional()})]);
const photo={src,border_width:n.nonnegative().default(10),border_color:color.default("#fbf6ed"),corner_radius:n.nonnegative().default(12),tilt_deg:n.default(0),shadow:shadow.optional()};
const items=z.array(text.min(1)).min(1).max(100),points=z.array(z.tuple([n,n])).min(2).max(1000);
const stagger_ms=count.default(90),draw_progress=unit.default(1),duration_ms=count.default(420);
const shape={color:ink,stroke_width};
const plot={...shape,draw_progress,duration_ms};
export const diagramSchema=z.discriminatedUnion("type",[
  z.strictObject({type:z.literal("verdict_stamp"),text,rotation_deg:n.default(-9),color:color.default("#c23822"),border_style:z.enum(["solid","dashed","double"]).default("double"),distressed:z.boolean().default(true)}),
  z.strictObject({type:z.literal("ranking_list"),items,active_index:count.default(0),highlight_color:accent_color,progressive_reveal:z.boolean().default(false),stagger_ms,...plot}),
  z.strictObject({type:z.literal("viewfinder_hud"),rec_dot_color:color.default("#fc3039"),blink_rate:n.nonnegative().default(1.5),corner_brackets:z.boolean().default(true),label_text:text.default("REC"),timecode:z.boolean().default(true),...shape}),
  z.strictObject({type:z.literal("arrow_path"),points,head_style:z.enum(["open","filled","none","barbed"]).default("open"),dash_pattern:z.array(positive).optional(),...plot}),
  z.strictObject({type:z.literal("focus_box"),style:z.enum(["solid","dashed","corner_brackets"]).default("corner_brackets"),flicker:z.boolean().default(false),...plot}),
  z.strictObject({type:z.literal("highlighter_sweep"),color:color.default("#facc2a"),blend_mode:z.enum(["multiply","screen"]).default("multiply"),rough_edge:z.union([z.boolean(),unit]).default(true),sweep_progress:unit.default(1),duration_ms}),
  z.strictObject({type:z.literal("redaction_bar"),color:color.default("#121214"),height_px:positive.optional(),reveal_progress:unit.default(1),duration_ms}),
  z.strictObject({type:z.literal("hand_drawn_mark"),mark:z.enum(["circle","underline","cross_out","checkmark"]),roughness:unit.default(.38),...plot}),
  z.strictObject({type:z.literal("basic_shapes"),shape:z.enum(["rectangle","circle","hollow_ring","diamond","hairline_divider"]),fill:color.optional(),stroke:z.strictObject({color,width_px:positive}).optional(),corner_radius:n.nonnegative().default(0),dash:z.array(positive).optional(),draw_progress,duration_ms:count.default(0)}),
  z.strictObject({type:z.literal("bar_chart"),values:z.array(n.nonnegative()).min(1).max(100),labels:items,accent_color,orientation:z.enum(["horizontal","vertical"]).default("vertical"),stagger_ms,draw_progress,duration_ms,color:ink}),
  z.strictObject({type:z.literal("line_chart"),points,glow:n.nonnegative().default(0),highlight_dot:z.boolean().default(true),threshold_line:n.optional(),step:z.boolean().default(false),stagger_ms:count.default(0),...plot}),
  z.strictObject({type:z.literal("icon_grid"),total_count:count.min(1).max(1000),active_count:count,columns:count.min(1).optional(),icon_svg:text.min(1),accent_color,stagger_ms,draw_progress,duration_ms}),
  z.strictObject({type:z.literal("checklist"),items,checked_indices:z.array(count),accent_color,stagger_ms,...plot}),
  z.strictObject({type:z.literal("versus_split"),labels:z.tuple([text,text]),colors:z.tuple([color,color]).default(["#24414c","#d35433"]),tilt_deg:n.default(0),divider_width:n.nonnegative().default(3),stagger_ms,draw_progress,duration_ms,color:ink}),
  z.strictObject({type:z.literal("paper_wear"),wear:unit,fiber:unit}),
]);
export type Diagram=z.infer<typeof diagramSchema>;
export const cardSchema=z.discriminatedUnion("type",[
  z.strictObject({type:z.literal("photo_card"),...photo}),
  z.strictObject({type:z.literal("polaroid_card"),...photo,caption:text.optional(),caption_color:color.default("#2c2419")}),
  z.strictObject({type:z.literal("archival_document"),src:src.optional(),title:text.optional(),body:text.optional(),paper_color:color.default("#e9d9b7"),
    elevation:n.nonnegative().default(1),tilt_deg:n.default(-2),fiber:unit.default(.28),wear:unit.default(.45),shadow:shadow.optional()}),
  z.strictObject({type:z.literal("screen_window"),...photo,glow_ring:color.optional(),top_bar:z.boolean().default(true)}),
  z.strictObject({type:z.literal("collage_stack"),clips:z.array(src).min(2).max(6),spread_angle:n.default(28),overlap:unit.default(.68),shadow_depth:n.nonnegative().default(1)}),
  z.strictObject({type:z.literal("hook_card"),text,fill_color:color.default("$bg"),corner_radius:n.nonnegative().default(18),padding:n.nonnegative().default(24),shadow:shadow.optional(),text_style:font.optional()}),
  z.strictObject({type:z.literal("label_pill"),text,icon:text.optional(),fill_color:color.default("$bg"),border_color:color.optional(),opacity:unit.default(1),text_style:font.optional()}),
]);
