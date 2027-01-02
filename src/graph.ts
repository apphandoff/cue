import {landmark,partHint} from "./vision/parts.js";
import { z } from "zod";
import { fail } from "./errors.js";
import { parseColor, srgbToLinear, type RGBA } from "./color.js";

// Validate JSON at the edge. These are also the objects in each immutable snapshot.
export const id = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/)
  .refine(s => !(s in Object.prototype) && s !== "prototype", "Reserved object name");
export const scalar = z.number().finite();
const positive = scalar.positive(), radius = scalar.nonnegative();
const pair = z.tuple([scalar, scalar]), size = z.tuple([positive, positive]);
const unit = scalar.min(0).max(1), uv = z.tuple([unit, unit]);
export const color = z.string().refine(s => {
  try { return parseColor(s).every(x => Number.isFinite(x) && x >= 0 && x <= 1) }
  catch { return false }
}, "Use an sRGB color such as #F4BD44.");
const limb = z.union([z.number().int(), z.string().regex(/^-?\d{1,128}$/)]);
export const literalTime = z.union([z.string(), z.tuple([limb, limb])]);
const phase = z.enum(["start", "end", "mid", "peak"]);
const marker=z.strictObject({
  clip:id.optional(),word:z.string().optional(),token:id.optional(),nth:z.int().positive().optional(),
  phase:phase.optional(),offset:literalTime.optional()
});
const anchor = z.strictObject({
  after:marker.optional(),min:literalTime.optional(),
  clip: id.optional(), word: z.string().min(1).optional(), token: z.string().min(1).optional(),
  pause: z.number().int().positive().optional(), transient: z.number().int().positive().optional(),
  nth: z.number().int().positive().optional(), phase: phase.optional(), offset: literalTime.optional()
});
export const instant = z.union([literalTime, anchor]);
export type Instant = z.infer<typeof instant>;
export type AnchorSelector = z.infer<typeof anchor>;
const windowFields = { at: instant.optional(), until: instant.optional() };
const pose = {
  position: pair.optional(), pivot: pair.optional(), scale: z.union([positive, size]).optional(),
  rotation: scalar.optional(), tilt: scalar.optional(), yaw: scalar.optional()
};
const light = {
  opacity: unit.optional(), blur: radius.optional(),
  glow: z.strictObject({ strength: radius, spread: positive }).optional()
};
const pigment=z.union([color,z.strictObject({gradient:z.tuple([color,color])}),z.strictObject({picture:id})]);
const paint = { fill: pigment.optional(), stroke: pigment.optional(), weight: radius.optional() };
export const selection = z.strictObject({...pose, ...paint, ...light});
export type Style = z.infer<typeof selection>;
const picture = {
  ...windowFields, ...pose, ...light,
  parent: id.optional(), camera: id.optional(), z: scalar.optional(),
  shadow: z.strictObject({offset: pair, blur: radius, color}).optional(),
  grade: z.strictObject({exposure: scalar.optional(), contrast: radius.optional(), saturation: radius.optional()})
    .refine(x => Object.keys(x).length > 0).optional(),
  grain: radius.optional(), grainSeed:z.int().optional(),
  mask: z.strictObject({source: z.string(), invert: z.boolean().optional()}).optional(),
  follow: z.strictObject({track:id, offset:z.union([pair,z.tuple([scalar,scalar,scalar])]).optional(),
    axes:z.enum(["translate","similarity"]).optional(),ref:instant.optional(),scene:id.optional(),view:id.optional()}).optional(),
  pin:z.strictObject({track:id,view:id.optional()}).optional(),
  view:id.optional(),
  behind: id.optional(),
  at_depth: z.strictObject({track:id,scene:id}).optional(),
  depth_occlusion: z.strictObject({subject:id,scene:id,band:radius}).optional()
};
const knots=z.array(z.tuple([literalTime,literalTime])).min(2);
const timeMap=z.union([knots,z.record(id,z.union([knots,z.strictObject({knots,audio:z.literal(false)})]))]);
const sound = {
  map:timeMap.optional(), audio:z.boolean().optional(),
  ...windowFields, asset: id, src: z.tuple([literalTime, literalTime]).optional(), rate: positive.optional(),
  gain: scalar.optional(), pan: scalar.min(-1).max(1).optional(),
  duck: id.optional(), reduction: radius.optional(),
  fade: z.tuple([literalTime, literalTime]).optional()
};
const rectangle = { width: positive.optional(), size: size.optional(), radius: radius.optional() };
const media = { ...rectangle, fit: z.enum(["cover", "contain"]).optional() };
const video = z.strictObject({ id, type: z.literal("video"), ...picture, ...sound, ...media,
  show:z.boolean().optional(), cutout: id.optional(), lock: z.strictObject({track:id, anchor:pair, strength:unit.optional(), zoom:positive.optional()}).optional() });
const view=z.strictObject({id,type:z.literal("compose.video"),...picture,clip:id,...media});
const image = z.strictObject({id, type:z.literal("image"), ...picture, asset:id, ...media});
const text = z.strictObject({id, type:z.literal("text"), ...picture, ...paint, text:z.string().min(1),extrusion:radius.optional(),
  features:z.record(id,z.union([z.boolean(),z.int()])).optional(),
  font:id.optional(), width:positive.optional(), size:positive.optional(), tracking:scalar.optional(), leading:positive.optional(),
  align:z.enum(["left","center","right"]).optional(),
  spans:z.array(z.strictObject({range:z.tuple([z.int().nonnegative(),z.int().positive()]),
    font:id.optional(),fill:color.optional()})).optional()});
const shape = z.strictObject({id, type:z.literal("shape"), ...picture, ...paint, ...rectangle,
  geometry:z.string().min(1),extrusion:radius.optional(),trim:z.tuple([unit,unit]).refine(([a,b])=>a<=b,"Use increasing arc fractions.").optional()});
const group = z.strictObject({id, type:z.literal("group"), ...picture,
  mode:z.enum(["canvas","plate","unbound"]).optional(), size:size.optional(), width:positive.optional()});
const camera = z.strictObject({id, type:z.literal("camera"), focal:positive.optional(), position:z.tuple([scalar,scalar,scalar]).optional(),
  rotation:scalar.optional(), tilt:scalar.optional(), yaw:scalar.optional(), shutter:scalar.min(0).max(360).optional()});
const audio = z.strictObject({id, type:z.literal("audio"), ...sound, sync:z.union([literalTime,z.strictObject({clip:id,transient:z.int().positive()})]).optional()});
const track = z.strictObject({id, type:z.literal("track"), clip:id, part:z.string().refine(p=>p==="point"||p==="plane"||!!landmark(p),partHint),
  ref:instant.optional(), mirrored:z.boolean().optional(), seed:uv.optional(),
  corners:z.tuple([uv,uv,uv,uv]).optional()});
const reconstruct = z.strictObject({id,type:z.literal("reconstruct"),clip:id,ref:instant.optional(),
  mode:z.literal("relative").optional(),motion:z.literal("fixed").optional(),subject:id.optional(),focal:positive.optional(),
  region:z.tuple([unit,unit,positive,positive]).refine(([x,y,w,h])=>x+w<=1&&y+h<=1,"Keep the reference region within source UV.").optional()});
const matte = z.strictObject({id, type:z.literal("matte"), clip:id, ref:instant.optional(), seed:uv.optional(),
  provider:z.literal("rvm").optional()});
const slope=z.union([scalar,z.array(scalar).min(2).max(4)]);
export const mode=z.enum(["replace","add","multiply"]);
const ease = z.union([z.enum(["linear","smooth","out","step","hermite"]),
  z.strictObject({hermite:z.tuple([slope,slope])}),
  z.strictObject({bezier:z.tuple([unit,scalar,unit,scalar])}),
  z.strictObject({spring:z.tuple([positive,radius,scalar])})]);
const event = z.strictObject({id,type:z.literal("event"),at:instant,peak:literalTime.optional(),release:literalTime.optional()});
const slot = z.strictObject({key:id,ref:id,inherited:z.array(id).optional()});
const collection = z.strictObject({id,type:z.literal("collection"),slots:z.array(slot).min(1),
  defaults:z.record(id,z.json()).default({})});
const vector = z.union([pair,z.tuple([scalar,scalar,scalar])]);
const rules = {
  line:["start","step"], grid:["start","columns","cell"], path:["path"],
  ellipse:["center","rx","ry","phase","sweep","tilt"], orbit:["center","rx","ry","rz","phase","sweep"]
};
const distribute = z.strictObject({id,type:z.literal("distribute_collection"),items:z.string().regex(/^[A-Za-z_][\w-]*(?:\.(?:words|chars))?$/),
  rule:z.enum(["line","grid","path","ellipse","orbit"]),facing:z.enum(["fixed","camera","tangent"]).optional(),
  start:vector.optional(), step:vector.optional(), columns:z.number().int().positive().optional(), cell:pair.optional(),
  path:z.string().min(1).optional(), center:vector.optional(), phase:scalar.optional(), sweep:scalar.optional(),
  rx:radius.optional(), ry:radius.optional(), rz:radius.optional(), tilt:scalar.optional()
}).superRefine((n,ctx)=>{
  const allowed=rules[n.rule];
  for(const key of Object.keys(n))if(!["id","type","items","rule","facing",...allowed].includes(key))
    ctx.addIssue({code:"custom",path:[key],message:"Unexpected parameter for "+n.rule+"."});
  for(const key of allowed)if(!["start","center","phase","sweep","tilt"].includes(key)&&!Object.hasOwn(n,key))
    ctx.addIssue({code:"custom",path:[key],message:"Missing "+key+" for "+n.rule+"."});
});
const optics={id,target:id,scene:id.optional(),camera:id.optional()};
const xyz=z.tuple([scalar,scalar,scalar]);
const focusSample=z.union([z.strictObject({track:id}),z.strictObject({background:id})]);
const lens=z.strictObject({...optics,type:z.literal("depth_blur"),gain:radius,limit:radius,
  focus:z.union([positive,id,focusSample,z.strictObject({object:id})])});
const lamp=z.strictObject({...optics,type:z.literal("world_light"),space:z.enum(["view","subject","world"]).default("view"),
  anchor:id.optional(),pos:xyz.optional(),direction:xyz.optional(),color:color.default("#ffffff"),power:radius,
  reach:positive.default(1),softness:radius.default(0),ambient:radius.default(0),shadows:z.enum(["visible","none"]).default("none")});
const transition=z.strictObject({id,type:z.literal("transition"),a:id,b:id,at:instant,until:instant,
  keep:z.string().optional(),expand:scalar.optional(),tint:color.optional(),mix:unit.optional()});
const field=z.strictObject({id,type:z.literal("field"),items:id,expression:z.string().min(1).max(8192)});
const relation=z.strictObject({id,type:z.literal("property_relationship"),target:z.string().min(3),
  mode:mode.optional(),expression:z.string().min(1).max(8192)});
const key = z.strictObject({id:id.optional(), at:instant, from:instant.optional(), value:z.union([scalar,z.array(scalar).min(2).max(3),color,focusSample])});
export const channel = z.strictObject({id, type:z.literal("motion"), target:z.string().min(3), targets:z.array(z.string()).min(1).max(2048).optional(),mode:mode.optional(), keys:z.array(key).min(2),
  event:id.optional(), at:instant.optional(), offset:literalTime.optional(), stagger:literalTime.optional(), ease:ease.optional()})
  .refine(n=>!n.event||n.at===undefined,"Choose either an event or an explicit channel origin.");
const use=z.strictObject({id,type:z.literal("use"),tool:z.string().regex(/^[A-Za-z_][\w-]*@[1-9]\d*$/),args:z.record(id,z.json())});
export const nodeSchema = z.discriminatedUnion("type",[video,audio,image,view,text,shape,group,camera,track,matte,reconstruct,event,collection,distribute,channel,transition,field,relation,use,lens,lamp]);
export type Node = z.infer<typeof nodeSchema>;
export type NodeOf<T extends Node["type"]> = Extract<Node,{type:T}>;
export type Optic = NodeOf<"world_light"|"depth_blur">;
export const optical=(n:Node):n is Optic=>n.type==="world_light"||n.type==="depth_blur";
export const focusID=(focus:NodeOf<"depth_blur">["focus"])=>typeof focus==="number"?undefined:
  typeof focus==="string"?focus:"track" in focus?focus.track:"background" in focus?focus.background:focus.object;
export type Visual = NodeOf<"video"|"compose.video"|"image"|"text"|"shape"|"group">;
export type Evidence = NodeOf<"track"|"matte"|"reconstruct">;
export type Channel = NodeOf<"motion">;
export const visible = (n:Node):n is Visual => ["video","compose.video","image","text","shape","group"].includes(n.type);
export const evidence = (n:Node):n is Evidence => n.type==="track" || n.type==="matte" || n.type==="reconstruct";
export const mediaNode = (n:Node):n is NodeOf<"audio"|"video"> => n.type==="video" || n.type==="audio";

export function checkedNode(raw:Record<string,unknown>,node:string):Node {
  if(raw.type==="reconstruct"){
    if(raw.motion!==undefined&&raw.motion!=="fixed")
      fail("pose_missing","Reconstruction provides view depth only. A moving camera has no solved world pose.",{
        node,address:node+".motion",observed:raw.motion,
        repair:'Omit motion and use view space. Specify motion="fixed" only for a stationary camera.'});
    if(raw.mode!==undefined&&raw.mode!=="relative")
      fail("calibration_missing","Monocular reconstruction has no metric calibration.",{
        node,address:node+".mode",observed:raw.mode,repair:'Use mode="relative" and distances in u.'});
  }
  return checked(nodeSchema,raw,"object_invalid",node);
}

export function checked<S extends z.ZodType>(schema:S, input:unknown, code:string, node?:string):z.output<S> {
  // Avoid compiling a new validator for each constructor on a cold CLI apply.
  const result = schema.safeParse(input,{jitless:true});
  if (result.success) return result.data;
  const first = result.error.issues[0], path = [node,...first.path].filter(k => k!==undefined).join(".");
  fail(first.code==="unrecognized_keys" ? "unknown_field" : code, first.message,
    {node,address:path,observed:first.code==="unrecognized_keys"?first.keys:undefined});
}
export function fields(n:Node, part=false) {
  const shape = part ? selection.shape : nodeSchema.options.find(o => o.shape.type.value===n.type)!.shape;
  return Object.keys(shape).filter(f=>f!=="id"&&f!=="type");
}
export function linear(s:string):RGBA {
  const [r,g,b,a]=parseColor(s);
  return [srgbToLinear(r),srgbToLinear(g),srgbToLinear(b),a];
}
