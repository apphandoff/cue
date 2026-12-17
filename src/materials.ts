import { z } from "zod";
const n=z.number(),pos=n.positive(),size=n.nonnegative(),unit=n.min(0).max(1),signed=n.min(-1).max(1),ms=size.int(),color=z.string().min(1);
const rgb=z.tuple([n,n,n]);
const stops=z.array(z.union([color,z.strictObject({color,position:unit})])).min(2).max(8);
const curve=z.array(z.tuple([unit,unit])).min(2).max(32);
const path=z.union([n,z.array(z.strictObject({t:ms,v:n})).min(2)]);
export const presets=["none","teal_warm_skin","split_tone_film","high_contrast_bw","silver_gelatin","warm_amber","deep_crushed","vintage_faded","cinema_kodak","custom_cube_lut"] as const;
const range=z.tuple([unit,unit]);
export const LookSchema=z.strictObject({
  look_preset:z.enum(presets).default("none"),look_strength:unit.default(1),custom_cube_lut:z.string().optional(),
  exposure:n.min(-3).max(3).default(0),contrast:size.default(1),contrast_pivot:unit.default(.5),
  shadows:signed.default(0),highlights:signed.default(0),whites:signed.default(0),blacks:signed.default(0),
  saturation:size.default(1),vibrance:signed.default(0),temperature:signed.default(0),tint:signed.default(0),gamma:pos.default(1),
  lift_gamma_gain:z.strictObject({lift:rgb.default([0,0,0]),gamma:z.tuple([pos,pos,pos]).default([1,1,1]),gain:rgb.default([1,1,1])}).optional(),
  tone_curve:z.strictObject({master:curve.optional(),r:curve.optional(),g:curve.optional(),b:curve.optional()}).optional(),
  color_ramp_lut:stops.max(5).optional(),blend_space:z.enum(["oklab","linear"]).default("oklab"),
  skin_protect:unit.default(0),hue_shift:n.default(0),
  hsl_qualifier:z.strictObject({hue:z.tuple([n,n]).default([0,360]),saturation:range.default([0,1]),luminance:range.default([0,1]),softness:unit.default(.05),invert:z.boolean().default(false)}).optional(),
  power_window:z.strictObject({shape:z.enum(["ellipse","rectangle","linear_gradient"]),x:path.default(.5),y:path.default(.5),
    width:pos.default(.7),height:pos.default(.7),angle_deg:n.default(0),feather:unit.default(.35),invert:z.boolean().default(false)}).optional(),
  vignette:z.strictObject({intensity:unit,size:unit.default(.6),softness:unit.default(.4),roundness:unit.default(.7),
    color:color.default("#000000"),center_x:n.default(.5),center_y:n.default(.5)}).optional(),
  halation:z.strictObject({amount:size,radius:pos.default(12),threshold:unit.default(.75)}).optional(),
});
export type Look=z.infer<typeof LookSchema>;

const seed=ms.default(1),drift_speed=n.default(1);
export const grounds=["solid","linear_gradient","studio_vignette","paper_dot_grid","dark_ruled","textured_color","dark_mesh","starfield","cloud_stage","gradient_scrim","rule_of_thirds_grid"] as const;
export const groundSchema=z.discriminatedUnion("type",[
  z.strictObject({type:z.literal("solid"),color}),
  z.strictObject({type:z.literal("linear_gradient"),stops,angle_deg:n.default(90),blend_space:z.enum(["oklab","linear"]).default("oklab")}),
  z.strictObject({type:z.literal("studio_vignette"),center_color:color,edge_color:color,center_x:n.default(.5),center_y:n.default(.5),radius_x:pos.default(.7),radius_y:pos.default(.6)}),
  z.strictObject({type:z.literal("paper_dot_grid"),color:color.default("#ebdfca"),dot_spacing_px:pos.default(24),dot_size_px:pos.default(1.6),dot_opacity:unit.default(.22),seed}),
  z.strictObject({type:z.literal("dark_ruled"),color:color.default("#242425"),line_spacing_px:pos.default(38),line_opacity:unit.default(.12),vignette_strength:unit.default(.3),seed}),
  z.strictObject({type:z.literal("textured_color"),color,noise:unit.default(.05),mottle:unit.default(.18),speckle:unit.default(.07),seed}),
  z.strictObject({type:z.literal("dark_mesh"),color:color.default("#14161f"),spacing_px:pos.default(42),opacity:unit.default(.12),vignette_strength:unit.default(.4)}),
  z.strictObject({type:z.literal("starfield"),color:color.default("#0c1430"),star_count:ms.min(1).max(8000).default(450),drift_speed,seed}),
  z.strictObject({type:z.literal("cloud_stage"),tint:color.default("#8ea9be"),cloud_density:unit.default(.48),drift_speed,seed}),
  z.strictObject({type:z.literal("gradient_scrim"),edge:z.enum(["bottom","top","left","right"]).default("bottom"),height_pct:n.positive().max(100).default(38),color:color.default("#040506"),max_opacity:unit.default(.82)}),
  z.strictObject({type:z.literal("rule_of_thirds_grid"),line_width_px:pos.default(1),color:color.default("#ffffff"),opacity:unit.default(.34)}),
]);
export type Ground=z.infer<typeof groundSchema>;
const radius_px=size,angle_deg=n.default(0),amount_px=size,center_x=n.default(.5),center_y=n.default(.5);
export const surfaceSchema=z.discriminatedUnion("type",[
  z.strictObject({type:z.literal("film_grain"),stock:z.enum(["daylight","tungsten","kodak-5219","kodak-5207","fuji-eterna","ilford-hp5","kodak-tri-x"]).default("daylight"),
    size:pos.default(1.25),intensity:unit.default(.24),fps_rate:pos.default(24),monochrome:z.boolean().default(true),seed}),
  z.strictObject({type:z.literal("halftone"),dot_pitch_px:pos.default(5),angle_deg:n.default(45),strength:unit.default(.65),shape:z.enum(["dot","line"]).default("dot")}),
  z.strictObject({type:z.literal("texture_overlay"),texture:z.enum(["cloth_weave","paper_fiber","film_dust","custom"]),texture_image:z.string().optional(),blend_mode:z.enum(["multiply","overlay"]).default("multiply"),opacity:unit.default(.28),scale:pos.default(1),fps_cycle:size.default(12),seed}),
  z.strictObject({type:z.literal("stop_motion_boil"),hold_frames:ms.min(1).default(3),jitter_px:size.default(1.5),seed}),
  z.strictObject({type:z.literal("anti_banding_dither"),strength:unit.default(1)}),
  z.strictObject({type:z.literal("gaussian_blur"),radius_px}),
  z.strictObject({type:z.literal("directional_blur"),radius_px,angle_deg}),
  z.strictObject({type:z.literal("radial_blur"),mode:z.enum(["zoom","spin"]).default("zoom"),radius_px,center_x,center_y}),
  z.strictObject({type:z.literal("depth_of_field"),focus_plane:n.default(0),blur_amount:size.default(24),bokeh_shape:z.enum(["spherical","anamorphic","vintage","portrait"]).default("spherical")}),
  z.strictObject({type:z.literal("bloom"),threshold:unit.default(.7),radius_px:pos.default(30),intensity:size.default(.6),tint:color.default("#ffffff"),dispersion:unit.default(0)}),
  z.strictObject({type:z.literal("chromatic_aberration"),amount_px,radial:z.boolean().default(true),angle_deg}),
  z.strictObject({type:z.literal("lens_distortion"),k1:n.default(-.1),k2:n.default(.03),scale:pos.default(1)}),
  z.strictObject({type:z.literal("fisheye"),amount:signed}),
  z.strictObject({type:z.literal("crt_screen"),barrel_warp:signed.default(.12),scanline_opacity:unit.default(.3),scanline_pitch:pos.default(3),flicker_hz:size.default(13),phosphor_glow:size.default(.32)}),
  z.strictObject({type:z.literal("rgb_split"),amount_px,angle_deg,speed:n.default(0)}),
  z.strictObject({type:z.literal("digital_glitch"),amount:unit.default(.6),block_size:pos.default(22),rgb_shift:size.default(10),scanlines:unit.default(.12),speed:n.default(15),seed}),
  z.strictObject({type:z.literal("light_leak"),color:color.default("#ff7b39"),direction:n.default(0),intensity:size.default(.38),pulse_speed:n.default(1)}),
  z.strictObject({type:z.literal("displace"),amount_px,scale:pos.default(3),speed:n.default(1),angle_deg,map_item_id:z.string().optional(),seed}),
  z.strictObject({type:z.literal("glass_refraction"),pattern:z.enum(["ribbed","frosted","ripple","pebble"]).default("ribbed"),refraction:size.default(24),blur:size.default(3),scale:pos.default(24),highlight:size.default(.25)}),
]);
export type Surface=z.infer<typeof surfaceSchema>;
export const studioMaterial={
  look:LookSchema.optional(),surfaces:z.array(surfaceSchema).max(48).optional(),
};
