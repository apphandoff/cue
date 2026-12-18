import { z } from "zod";
import { defOp, findShot, mustItem, obj, type OpCtx } from "./ops-core.js";
import { bindAnchor } from "./anchors.js";
import { linkSchema, macroSchema, safeName, type MacroSpec } from "./recipe.js";
import { tokenKey, tokenSchema, tokenValue, palette } from "./tokens.js";
import type { Project } from "./schema.js";

const shot = { type: "string" } as const;
const number = (value: number, min?: number, max?: number) => ({ type: "number" as const, default: value, min, max });
const builtin: MacroSpec[] = [
  {
    name: "flicker_stack",
    exposed_dials: {
      shot_id: shot, clips: {type:"array"}, cadence_frames:{type:"array",default:[2,3,2,4]},
      start_ms:number(0,0), duration_ms:{type:"number",min:1,required:false}, mask:{type:"object",required:false},
      reveals:{type:"array",required:false},grade:{type:"object",required:false},
      plane:{type:"string",options:["bg","behind_subject","subject","front","hud"],default:"behind_subject"},
      parent_id:{type:"string",required:false},
    },
    template: [
      {each:"beats", ops:[
        {op:"add_video", id:"{{it.id}}", shot_id:"{{shot_id}}", src:"{{it.src}}", start_ms:"{{it.start}}", end_ms:"{{it.end}}", src_in_ms:"{{it.in}}",speed:"{{it.speed}}",
          muted:true, plane:"{{plane}}", parent_id:"{{parent_id}}"},
        {when:"mask", op:"set_layer_mask", item_id:"{{it.id}}", mask:"{{mask}}"},
        {when:"reveals",op:"masks_and_reveals",item_id:"{{it.id}}","$spread":"{{it.reveal}}"},
        {when:"grade",op:"color_grade_and_looks",item_id:"{{it.id}}","$spread":"{{grade}}"},
      ]},
    ],
  },
  {
    name:"stagger_cards",
    exposed_dials:{
      shot_id:shot, items:{type:"array"}, layout:{type:"string",options:["line","grid","fan"],default:"fan"},
      stagger_ms:number(85,0), spread_angle:number(26), start_ms:number(0,0), duration_ms:number(228,1),
      width:{type:"number",min:1,required:false}, height:{type:"number",min:1,required:false},
      shadow:{type:"object",default:{type:"drop",x:0,y:14,blur:25,spread:0,color:"#120e0b",opacity:"$shadow_opacity"}},
      parent_id:{type:"string",required:false},
    },
    template:[
      {each:"cards",ops:[
        {op:"add_frame",shot_id:"{{shot_id}}",id:"{{it.id}}",parent_id:"{{parent_id}}",x:"{{it.x}}",y:"{{it.y}}",w:"{{it.w}}",h:"{{it.h}}",
          start_ms:"{{it.start}}",fill:"$surface",clip_content:true,plane:"front",layer_order:"{{index}}"},
        {op:"update_asset",item_id:"{{it.id}}",rotation_deg:"{{it.angle}}"},
        {op:"{{it.kind}}",shot_id:"{{shot_id}}",parent_id:"{{it.id}}",src:"{{it.src}}",x:"{{it.pad}}",y:"{{it.pad}}",w:"{{it.iw}}",h:"{{it.ih}}",
          start_ms:"{{it.start}}",fit:"cover",muted:"{{it.muted}}",src_in_ms:"{{it.in}}",speed:"{{it.speed}}"},
        {op:"add_animation",item_id:"{{it.id}}",prop:"y",from_delta:"{{it.rise}}",to_delta:0,start_ms:"{{it.start}}",duration_ms:"{{duration_ms}}",ease:"expo-out"},
        {op:"add_animation",item_id:"{{it.id}}",prop:"scale",from:0.62,to:1,start_ms:"{{it.start}}",duration_ms:"{{duration_ms}}",ease:"expo-out"},
        {op:"add_animation",item_id:"{{it.id}}",prop:"opacity",from:0,to:1,start_ms:"{{it.start}}",duration_ms:"{{duration_ms}}",ease:"expo-out"},
        {op:"add_shadow",item_id:"{{it.id}}","$spread":"{{shadow}}"},
      ]},
    ],
  },
  {
    name:"depth_headline",
    exposed_dials:{
      subject_id:shot,hero_text:{type:"text"},accent_text:{type:"text"},accent_color:{type:"color",default:"$accent"},
      hero_size:{type:"number",min:1,required:false},accent_size:{type:"number",min:1,required:false},
      hero_y:{type:"number",required:false},accent_y:{type:"number",required:false},
    },
    template:[
      {op:"update_item",item_id:"{{subject_id}}",set:{plane:"subject"}},
      {op:"add_text",shot_id:"{{shot_id}}",parent_id:"{{parent_id}}",id:"{{hero_id}}",content:"{{hero_text}}",plane:"behind_subject",
        w:"{{stage.width}}",y:"{{hero_y}}",font:"$font_hero",size:"{{hero_size}}",color:"$ink",align:"center",line_height:1,pin_to_range:"{{subject_id}}"},
      {op:"add_text",shot_id:"{{shot_id}}",parent_id:"{{parent_id}}",id:"{{accent_id}}",content:"{{accent_text}}",plane:"front",
        w:"{{stage.width}}",y:"{{accent_y}}",font:"$font_accent",italic:true,size:"{{accent_size}}",color:"{{accent_color}}",align:"center",line_height:1,pin_to_range:"{{subject_id}}"},
    ],
  },
];

export function macros(p: Project) { return [...builtin, ...p.macros ?? []]; }
type Dict = Record<string, unknown>;
function get(scope: Dict, key: string) {
  return key.split(".").reduce<unknown>((v,k) => v && typeof v === "object" && Object.hasOwn(v,k) ? (v as Dict)[k] : undefined,scope);
}
function fill(v: unknown, scope: Dict): unknown {
  if (typeof v === "string") {
    const expr = /^\{\{([\w.]+)\}\}$/.exec(v);
    if (expr) return structuredClone(get(scope,expr[1]));
    return v.replace(/\{\{([\w.]+)\}\}/g, (_, key) => {
      const value = get(scope,key);
      if (value === undefined) throw new Error("undefined macro value " + key);
      return String(value);
    });
  }
  if (Array.isArray(v)) return v.map(x => fill(x, scope));
  if (!v || typeof v !== "object") return v;
  const out: Dict = {};
  for (const [k,x] of Object.entries(v)) {
    const val = fill(x,scope);
    if (k === "$spread" && val && typeof val === "object") Object.assign(out,val);
    else if (val !== undefined) out[k] = val;
  }
  return out;
}
function expand(template: Dict[], scope: Dict, out: Dict[] = []): Dict[] {
  for (const step of template) {
    if (step.when && !get(scope, String(step.when))) continue;
    if (step.each) {
      const group = get(scope,String(step.each));
      if (!Array.isArray(group) || !Array.isArray(step.ops)) throw new Error("macro each needs an array and ops");
      group.forEach((it,index) => expand(step.ops as Dict[],{...scope,it,index},out));
    } else {
      const {when, ...rest} = step;
      out.push(fill(rest,scope) as Dict);
      if (out.length > 2000) throw new Error("macro expansion exceeds 2000 operations");
    }
  }
  return out;
}
function dialValues(spec: MacroSpec, dials: Dict): Dict {
  const result: Dict = {};
  for (const k in dials) if (!Object.hasOwn(spec.exposed_dials,k)) throw new Error("unknown macro dial " + k);
  for (const [k,d] of Object.entries(spec.exposed_dials)) {
    const v = dials[k] ?? d.default;
    if (v === undefined && d.required === false) continue;
    const type = ["color","text","media"].includes(d.type) ? "string" : d.type;
    if (v == null || (Array.isArray(v) ? "array" : typeof v) !== type || (d.options && !d.options.includes(String(v))) ||
        (typeof v === "number" && (v < (d.min ?? -Infinity) || v > (d.max ?? Infinity))))
      throw new Error("invalid or missing " + k + " (" + d.type + ")");
    result[k] = v;
  }
  return result;
}
function clip(x: unknown) {
  const c = z.strictObject({src:z.string().min(1),src_in_ms:z.number().nonnegative().default(0),
    speed:z.number().min(.1).max(16).optional()}).parse(typeof x==="string"?{src:x}:x);
  return {src:c.src,start:c.src_in_ms,speed:c.speed};
}

// Iteration domains are data, separate from the operations that consume them.
function layout(ctx: OpCtx, name: string, d: Dict) {
  const {width: W,height: H,fps} = ctx.p.stage;
  const start = Number(d.start_ms ?? 0);
  d.stage = ctx.p.stage;
  if (name === "flicker_stack") {
    const s = findShot(ctx.p,String(d.shot_id));
    const end = Math.min(s.duration_ms,start + Number(d.duration_ms ?? s.duration_ms));
    const cadence = z.array(z.number().int().positive()).min(1).parse(d.cadence_frames);
    const clips = z.array(z.unknown()).min(1).parse(d.clips).map(clip);
    const reveals=d.reveals?z.array(z.record(z.string(),z.unknown())).min(1).parse(d.reveals):[];
    const beats = [];
    for (let i=0, frame=0, a=start; a<end; i++) {
      const c = clips[i%clips.length];
      frame += cadence[i%cadence.length];
      const b = Math.min(end,start + Math.round(frame * 1000/fps));
      beats.push({id:ctx.fresh("beat"),start:a,end:b,src:c.src,in:Math.round(c.start),speed:c.speed,reveal:reveals[i%reveals.length]});
      c.start += (b-a)*(c.speed??1); a=b;
      if (i > 2000) throw new Error("too many flicker cuts");
    }
    d.beats = beats;
  } else if (name === "stagger_cards") {
    const items = z.array(z.unknown()).min(2).max(6).parse(d.items).map(clip);
    const fan = d.layout === "fan", grid = d.layout === "grid";
    const cols = grid ? Math.ceil(Math.sqrt(items.length)) : items.length;
    const rows = Math.ceil(items.length/cols);
    const w = Number(d.width ?? (fan ? W*0.4 : W*0.86/cols)), h = Number(d.height ?? Math.min(w*1.3,H*0.8/rows));
    d.cards = items.map((c,i) => {
      const u = i/(items.length-1) - 0.5;
      const x = (W-w)/2 + (fan ? u*W*0.48 : (i%cols-(cols-1)/2)*(w+W*0.018));
      const y = (H-h)/2 + (fan ? u*u*h*0.38 : (Math.floor(i/cols)-(rows-1)/2)*(h+H*0.018));
      const pad = w*0.025, image = /\.(?:png|webp|jpe?g|avif|svg)$/i.test(c.src);
      if(image&&(c.speed!==undefined||c.start))throw new Error("source timing requires a video card");
      return {id:ctx.fresh("card"),speed:c.speed,kind:image?"add_image":"add_video",muted:image?undefined:true,in:image?undefined:c.start,src:c.src,
        start:start + Math.round(i*Number(d.stagger_ms)),w,h,x,y,angle:fan ? u*Number(d.spread_angle) : 0,rise:h*0.55,pad,iw:w-2*pad,ih:h-2*pad};
    });
  } else if (name === "depth_headline") {
    const l = mustItem(ctx.p,String(d.subject_id));
    Object.assign(d,{shot_id:l.shot.id,parent_id:l.parent?.id,hero_id:ctx.fresh("hero"),accent_id:ctx.fresh("accent")});
    d.hero_size ??= Math.min(W*0.32,1.9*W/String(d.hero_text).length);
    d.accent_size ??= W*0.145;
    d.hero_y ??= H*0.17; d.accent_y ??= H*0.65;
  }
}

defOp({ name:"set_token", group:"style", doc:"Change a live project token. Key may begin with $.",
  schema:z.strictObject({key:tokenKey,value:tokenValue}),
  run(ctx,a) {
    ctx.p.tokens = palette({...ctx.p.tokens,[a.key]:a.value});
    for (const s of ctx.p.shots) ctx.modified.add(s.id);
  },
});
defOp({ name:"swap_theme", group:"style", doc:"Atomically replace any set of live tokens.",
  schema:z.strictObject({tokens:tokenSchema}),
  run(ctx,a) {
    ctx.p.tokens = palette({...ctx.p.tokens,...a.tokens});
    for (const s of ctx.p.shots) ctx.modified.add(s.id);
  },
});
defOp({ name:"set_anchor", group:"time", doc:"Bind a layer, move, effect or sound to @marker, item.start / .end ±Nf or ±Nms. Omit binding to detach.",
  schema:linkSchema.omit({offset_ms:true,tail_ms:true}),
  run(ctx,a) { bindAnchor(ctx.p,a); },
});
defOp({ name:"define_macro", group:"macros", doc:"Register a JSON recipe. Use {{dial}} references, {each,ops} loops, {{it}}, {{index}} and optional when.",
  schema:macroSchema, run(ctx,spec) {
    if (builtin.some(m => m.name === spec.name)) throw new Error("reserved starter macro");
    ctx.p.macros = [...(ctx.p.macros ?? []).filter(m => m.name !== spec.name),spec];
  },
});
defOp({ name:"apply_macro", group:"macros", doc:"Expand a recipe into editable operations in this transaction.",
  schema:z.strictObject({name:safeName,dials:obj.default({})}),
  async run(ctx,a) {
    const spec = macros(ctx.p).find(m => m.name === a.name);
    if (!spec) throw new Error("unknown macro " + a.name);
    const d = dialValues(spec,a.dials);
    layout(ctx,spec.name,d);
    const ops = expand(spec.template,d);
    if (!ops.length) throw new Error("empty macro expansion");
    await ctx.expand!(ops);
    ctx.info.expanded = ops.length;
  },
});
