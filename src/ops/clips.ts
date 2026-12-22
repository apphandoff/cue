import { z } from "zod";
import { defOp, idArg, msInt, refName, cloneWithFreshIds, insertItem, mustItem, findShot, mustType, percent, pixels, surfaceSize, type OpCtx } from "../ops-core.js";
import { BLEND_MODES, EasingSchema, stackFields, type Piece, type VideoItem, type Item } from "../schema.js";
import { ease, clamp, shotOffsets, monotoneCubic } from "../math.js";
import { closePieces, remapItem, remapShot, sliceItem, piecesDuration, splitPieces } from "./time.js";
import { rippleCut } from "./av.js";
import {ReframeSchema as crop} from "../optics.js";

const speed = z.number().min(0.1).max(16);
const unit = z.number().min(0).max(1);
const range = z.strictObject({t:msInt,speed,ease:EasingSchema.optional()});
const layout = {
  ...stackFields,opacity:unit.optional(),visible:z.boolean().optional(),
  blend_mode:z.enum([...BLEND_MODES,"soft_light","add"]).optional(),
};
const blur = z.strictObject({blur_radius:z.number().min(0).max(256).default(44),dim_brightness:z.number().min(0).max(2).default(0.56),desaturate:unit.default(0.28)});
const timing = {
  in_point:msInt.optional(),out_point:msInt.optional(),speed:speed.optional(),reverse:z.boolean().optional(),
  freeze_frame:z.strictObject({at_ms:msInt,duration_ms:msInt.positive()}).optional(),
  speed_ramp:z.array(range).min(2).optional(),
  loop_mode:z.enum(["none","repeat","ping_pong"]).optional(),loop_count:z.number().int().positive().max(1000).optional(),
  duration_ms:msInt.positive().optional(),time_offset:z.number().int().optional(),
};
const composition = {
  fit_mode:z.enum(["cover","contain","fill","blurred_bg_fit"]).optional(),blurred_bg_dials:blur.optional(),
  reframe_crop:crop.optional(),auto_normalize:z.boolean().optional(),muted:z.boolean().optional(),
};
const clipSchema = z.strictObject({src:idArg,id:idArg.optional(),...timing,...composition,...layout});
type Clip = z.infer<typeof clipSchema>;
const source = z.union([idArg,clipSchema]);
const owner = {ref:refName,id:idArg.optional(),shot_id:idArg,parent_id:idArg.optional(),start_ms:msInt.optional()};
const pos = {x:z.number().optional(),y:z.number().optional(),w:z.number().positive().optional(),h:z.number().positive().optional()};
const dimension=z.union([z.number().positive(),percent.refine(v=>parseFloat(v)>0)]);
const edge=z.union([z.number().nonnegative(),percent]);
const clips = z.discriminatedUnion("action", [
  z.strictObject({action:z.literal("add"),...owner,...pos,...clipSchema.shape}),
  z.strictObject({action:z.literal("edit"),item_id:idArg,...timing,...layout,...composition,...pos,slip_source:z.number().int().optional()}),
  z.strictObject({action:z.literal("split_at"),ref:refName,item_id:idArg,at_ms:msInt.optional(),frame:msInt.optional()}),
  z.strictObject({action:z.literal("ripple_delete"),item_id:idArg}),
  z.strictObject({action:z.literal("insert_gap"),...owner,duration_ms:msInt.positive(),color:z.string().default("#000000")}),
  z.strictObject({action:z.literal("concat_clips"),...owner,clips:z.array(source).min(1),auto_normalize:z.boolean().default(true)}),
  z.strictObject({action:z.literal("split_screen"),...owner,clips:z.array(source).min(2).max(4),layout:z.enum(["top_bottom","left_right","grid_2x2","three_panel"]),
    divider_width:z.number().nonnegative().default(0),divider_color:z.string().default("$ink"),duration_ms:msInt.positive().optional(),...layout}),
  z.strictObject({action:z.literal("pip_window"),...owner,...clipSchema.shape,x:z.number().default(0),y:z.number().default(0),width:dimension,height:dimension,
    corner_radius:z.number().nonnegative().default(0),border_width:z.union([edge,z.tuple([edge,edge,edge,edge])]).default(0)
      .describe("Pixels or percentages of the window, uniform or [top,right,bottom,left]."),border_color:z.string().default("$ink"),
    shadow:z.strictObject({x:z.number(),y:z.number(),blur:z.number().nonnegative(),opacity:unit,color:z.string()}).optional(),
    inner_pan_x:z.number().min(-1).max(1).optional(),inner_pan_y:z.number().min(-1).max(1).optional()}),
  z.strictObject({action:z.literal("group_layers"),ref:refName,id:idArg.optional(),item_ids:z.array(idArg).min(1),name:z.string().optional()}),
  z.strictObject({action:z.literal("duplicate_layer"),ref:refName,id:idArg.optional(),item_id:idArg,time_offset:z.number().int().default(0),
    position_offset:z.tuple([z.number(),z.number()]).default([0,0]),scale_offset:z.number().default(0),...layout}),
]);

// Integrate speed, not source timestamps. Each segment ends on an output-frame
// boundary and has an exact duration even when its source endpoints round to ms.
export function rampPieces(keys:NonNullable<Clip["speed_ramp"]>,fps:number,lo:number,hi:number,reverse=false):Piece[] {
  if (keys[0].t!==0 || keys.some((k,i)=>i && k.t<=keys[i-1].t)) throw new Error("speed_ramp must start at 0 with increasing t");
  const points=keys.map(k=>({t:k.t,v:k.speed}));
  const result:Piece[]=[];
  let cursor=reverse?hi:lo;
  const span=keys.at(-1)!.t;
  let j=0;
  const velocity = (t:number)=>{
    while(j<keys.length-2 && keys[j+1].t<t) j++;
    const a=keys[j],b=keys[j+1];
    return clamp(!a.ease || a.ease==="monotone_spline" ? monotoneCubic(points,t)
      : a.speed+(b.speed-a.speed)*ease(a.ease,(t-a.t)/(b.t-a.t),b.t-a.t),0.1,16);
  };
  for (let i=0,t=0;t<span;i++){
    const end=Math.min(span,(i+1)*1000/fps),dt=end-t;
    const delta=dt*(velocity(t)+4*velocity(t+dt/2)+velocity(end))/6;
    const next=cursor+(reverse?-delta:delta);
    if (next<lo-0.51 || next>hi+0.51) throw new Error("speed ramp exceeds available source");
    const a=Math.round(cursor), b=Math.round(next);
    if (b!==a) {
      const sp=Math.abs(b-a)/dt;
      result.push({src_in_ms:Math.min(a,b),src_out_ms:Math.max(a,b),speed:clamp(sp,0.1,16),reversed:reverse,ramp:true});
    }
    cursor=next; t=end;
  }
  return result;
}

function layer(it:Item,a:z.infer<z.ZodObject<typeof layout>>) {
  for (const k of ["opacity","plane","layer_order","layer_depth_z"] as const) if (a[k]!==undefined) Object.assign(it,{[k]:a[k]});
  if (a.visible!==undefined) it.hidden=!a.visible;
  if (a.blend_mode) it.blend_mode=a.blend_mode==="add"?"linear-dodge":a.blend_mode==="soft_light"?"soft-light":a.blend_mode;
}
const asClip = (c:string|Clip):Clip => typeof c==="string"?{src:c}:c;
async function configure(ctx:OpCtx,v:VideoItem,a:Partial<Clip>,creating=false) {
  const src=await ctx.oracle.probe(v.src);
  if (src.kind!=="video") throw new Error("expected a decodable video "+v.src);
  if (a.auto_normalize===false) {v.w=src.width;v.h=src.height;v.fit="fill";delete v.blurred_bg_dials;}
  if (a.auto_normalize===true) {
    if(!creating){
      v.w="w" in a?Number(a.w):ctx.p.stage.width;
      v.h="h" in a?Number(a.h):ctx.p.stage.height;
      v.fit="cover";delete v.blurred_bg_dials;
    }
    v.w??=ctx.p.stage.width;v.h??=ctx.p.stage.height;v.fit??="cover";
    ctx.info.normalized={width:v.w,height:v.h,fps:ctx.p.stage.fps,sample_rate:48000};
  }
  const retime=creating || Object.keys(timing).some(k=>k in a);
  const previous=retime?v.pieces[0]?.loop:undefined;
  const mode=a.loop_mode??previous?.mode??(a.loop_count?"repeat":"none");
  if(a.loop_count && mode==="none")throw new Error("loop_count requires repeat or ping_pong");
  let passes=2;
  // Rebuild from the first surviving pass, including partial cycles left by
  // a cut. A stored copy of the original would lose subsequent slip edits.
  if(previous){
    passes=new Set(v.pieces.map(pc=>pc.loop?.pass)).size;
    v.pieces=v.pieces.filter(pc=>pc.loop?.pass===previous.pass);
    for(const pc of v.pieces)delete pc.loop;
  }
  if (creating || a.in_point!==undefined || a.out_point!==undefined || a.speed_ramp || a.speed!==undefined || a.reverse!==undefined) {
    const first=v.pieces[0];
    const lo=a.in_point??(first?Math.min(...v.pieces.map(pc=>pc.src_in_ms)):0);
    const hi=a.out_point??(first?Math.max(...v.pieces.map(pc=>pc.src_out_ms??(pc.hold_ms?pc.src_in_ms:src.duration_ms))):src.duration_ms);
    if (hi<=lo || hi>src.duration_ms) throw new Error("source trim outside "+v.src);
    if (a.speed_ramp && a.speed!==undefined) throw new Error("choose speed or speed_ramp");
    v.pieces=a.speed_ramp ? rampPieces(a.speed_ramp,ctx.p.stage.fps,lo,hi,a.reverse??first?.reversed) :
      [{src_in_ms:lo,src_out_ms:hi,speed:a.speed??first?.speed??1,reversed:a.reverse??first?.reversed}];
  }
  if (a.freeze_frame) {
    const {at_ms,duration_ms}=a.freeze_frame;
    if (at_ms>=src.duration_ms) throw new Error("freeze_frame outside source");
    v.pieces=[{src_in_ms:at_ms,hold_ms:duration_ms}];
  }
  if (a.time_offset) {
    if (a.time_offset>0) {
      const first=v.pieces[0];
      v.pieces.unshift({hold_ms:a.time_offset,src_in_ms:first.reversed?first.src_out_ms!:first.src_in_ms});
    } else v.pieces=splitPieces(v.pieces,-a.time_offset)[1];
    if (!v.pieces.length) throw new Error("time_offset consumes entire clip");
  }
  if (mode!=="none") {
    closePieces(v);
    const pcs=v.pieces, dur=piecesDuration(pcs);
    const count=a.loop_count??(a.duration_ms ? Math.ceil(a.duration_ms/dur-1e-9):passes);
    if (count*pcs.length>8192) throw new Error("loop exceeds piece limit");
    v.pieces=Array.from({length:count},(_,pass)=>{
      const reversed=mode==="ping_pong"&&pass%2===1;
      return (reversed?[...pcs].reverse():pcs).map(pc=>({
        ...pc,loop:{pass,mode},...(reversed&&!pc.hold_ms?{reversed:!pc.reversed}:{}),
      }));
    }).flat();
  }
  if (a.duration_ms && a.duration_ms<piecesDuration(v.pieces)) v.pieces=splitPieces(v.pieces,a.duration_ms)[0];
  if (a.muted!==undefined) (v.audio??={}).muted=a.muted;
  if (a.fit_mode || a.blurred_bg_dials) {
    if (a.fit_mode==="blurred_bg_fit" || a.blurred_bg_dials) {
      v.fit="contain";v.blurred_bg_dials=a.blurred_bg_dials??blur.parse({});
    } else {v.fit=a.fit_mode;delete v.blurred_bg_dials;}
  }
  if (a.reframe_crop) v.reframe_crop=a.reframe_crop;
  layer(v,a);
  if (retime) v.end_ms=v.start_ms+Math.round(piecesDuration(v.pieces));
}

const shape = (ctx:OpCtx,shot_id:string,parent_id:string|undefined,id:string,start_ms:number,end_ms:number,x:number,y:number,w:number,h:number,fill:string) =>
  insertItem(ctx,shot_id,{id,type:"shape",kind:"rectangle",start_ms,end_ms,x,y,w,h,fill},parent_id);
defOp({
  name:"cut_clips", group:"studio", doc:"Add, retime, trim, reframe, split, ripple, concatenate, group or lay out mixed video sources. All times are ms.",
  schema:clips,
  async run(ctx,a) {
    if (a.action==="group_layers") {
      const id=a.id??ctx.fresh("group");
      await ctx.expand!([{op:"group_assets",id,item_ids:a.item_ids,name:a.name}]);return id;
    }
    if ("item_id" in a) {
      const l=mustItem(ctx.p,a.item_id), it=l.item;
      ctx.modified.add(l.shot.id);
      if (a.action==="split_at") {
        const t=a.at_ms??(a.frame!==undefined?Math.round(a.frame*1000/ctx.p.stage.fps):-1);
        if (t<=it.start_ms||t>=it.end_ms) throw new Error("split_at requires a time or frame inside layer");
        const [left,right]=sliceItem(it,t,0,ctx.fresh);
        l.siblings.splice(l.index,1,left!,right!);return right!.id;
      }
      if (a.action==="ripple_delete") {
        l.siblings.splice(l.index,1);
        if (it.end_ms-it.start_ms>=l.shot.duration_ms) {
          await ctx.expand!([{op:"remove_shot",shot_id:l.shot.id}]);return;
        }
        rippleCut(ctx,l.shot,[[it.start_ms,it.end_ms]]);return;
      }
      if (a.action==="duplicate_layer") {
        const copy=cloneWithFreshIds(it,ctx.fresh);
        if (a.id) copy.id=a.id;
        remapItem(copy,t=>t+a.time_offset);copy.x+=a.position_offset[0];copy.y+=a.position_offset[1];
        copy.scale_x=(copy.scale_x??1)+a.scale_offset;copy.scale_y=(copy.scale_y??1)+a.scale_offset;
        layer(copy,a);l.siblings.splice(l.index+1,0,copy);return copy.id;
      }
      const v=mustType(ctx.p,it.id,"video").item;
      for(const k of ["x","y","w","h"] as const) if(a[k]!==undefined) v[k]=a[k]!;
      await configure(ctx,v,a);
      if (a.slip_source) for (const pc of v.pieces) {
        pc.src_in_ms+=a.slip_source;
        if(pc.src_out_ms!==undefined) pc.src_out_ms+=a.slip_source;
        if (pc.src_in_ms<0 || (pc.src_out_ms??pc.src_in_ms)>(await ctx.oracle.probe(v.src)).duration_ms) throw new Error("slip_source outside source");
      }
      return v.id;
    }
    const shot=findShot(ctx.p,a.shot_id),start=a.start_ms??0;
    const {width:W,height:H}=surfaceSize(ctx.p,a.parent_id);
    const id=a.id??ctx.fresh(a.action), parent=a.parent_id;
    if (a.action==="insert_gap") {
      const d=a.duration_ms;
      if (start>shot.duration_ms) throw new Error("gap outside shot");
      const crossing=shot.items.filter(it=>it.start_ms<start&&it.end_ms>start);
      for(const it of crossing) {
        const [head,tail]=sliceItem(it,start,0,ctx.fresh);
        shot.items.splice(shot.items.indexOf(it),1,head!,tail!);
      }
      const old=shotOffsets(ctx.p).find(r=>r.id===shot.id);
      if(old){
        const at=old.start_ms+start;
        for(const m of ctx.p.markers)if(m.at_ms>=at)m.at_ms+=d;
        for(const sound of ctx.p.sounds){
          if(sound.anchor_shot_id===shot.id && (sound.anchor_offset_ms??0)>=start)sound.anchor_offset_ms=(sound.anchor_offset_ms??0)+d;
          if(!sound.anchor_shot_id&&sound.start_ms>=at)sound.start_ms+=d;
        }
      }
      const headEnd=shot.items.filter(it=>it.end_ms===start);
      remapShot(shot,t=>t<start?t:t+d,shot.duration_ms+d);
      for(const it of headEnd) it.end_ms=start;
      return shape(ctx,shot.id,parent,id,start,start+d,0,0,W,H,a.color);
    }
    const add = async (c:Clip, key:string,t:number,bounds:{x:number;y:number;w:number;h:number},parent_id=parent) => {
      const v:VideoItem={...bounds,type:"video",src:c.src,id:key,start_ms:t,end_ms:shot.duration_ms,pieces:[],fit:"cover"};
      await configure(ctx,v,c,true);
      if (a.action==="concat_clips") shot.duration_ms=Math.max(shot.duration_ms,v.end_ms);
      v.end_ms=Math.min(shot.duration_ms,v.end_ms);
      if (v.end_ms<=v.start_ms) throw new Error("no visible duration in shot");
      insertItem(ctx,shot.id,v,parent_id);
      return v;
    };
    if (a.action==="add") return (await add(a,id,start,{x:a.x??0,y:a.y??0,w:a.w??W,h:a.h??H})).id;
    if (a.action==="concat_clips") {
      let t=start;const ids=[];
      for(const entry of a.clips) {
        const c=asClip(entry);
        const v=await add({auto_normalize:a.auto_normalize,...c},c.id??(ids.length?ctx.fresh("clip"):id),t,{x:0,y:0,w:W,h:H});
        ids.push(v.id);t=v.end_ms;
      }
      ctx.info.ids=ids;return ids[0];
    }
    const isPip=a.action==="pip_window";
    const w=isPip?pixels(a.width,W):W,h=isPip?pixels(a.height,H):H;
    const box:Item={id,type:"box",x:isPip?a.x:0,y:isPip?a.y:0,w,h,start_ms:start,end_ms:Math.min(shot.duration_ms,start+(a.duration_ms??shot.duration_ms)),
      children:[],clip_content:true,radius:isPip?a.corner_radius:0,fill:isPip?a.border_color:a.divider_color};
    layer(box,a);
    if(isPip && a.shadow) box.shadows=[{...a.shadow,type:"drop",spread:0,id:ctx.fresh("shadow")}];
    insertItem(ctx,shot.id,box,parent);
    if (isPip) {
      const b=a.border_width;
      const [top,right,bottom,left]=(Array.isArray(b)?b:[b,b,b,b]).map((v,i)=>pixels(v,i%2?w:h));
      if(top+bottom>=h||left+right>=w)throw new Error("border covers inset");
      const reframe_crop={...crop.parse(a.reframe_crop??{}),...(a.inner_pan_x!==undefined?{focus_x:(1+a.inner_pan_x)/2}:{}),...(a.inner_pan_y!==undefined?{focus_y:(1+a.inner_pan_y)/2}:{})};
      const v=await add({...a,reframe_crop,plane:undefined,opacity:undefined,blend_mode:undefined},ctx.fresh("inset"),start,
        {x:left,y:top,w:w-left-right,h:h-top-bottom},id);
      if(a.corner_radius) v.mask={shape:"rectangle",corner_radius:Math.max(0,a.corner_radius-Math.min(top,right,bottom,left))};
      box.end_ms=v.end_ms;
    } else {
      const rows=a.layout==="three_panel"?3:a.layout==="left_right"?1:2, cols=a.layout==="grid_2x2"||a.layout==="left_right"?2:1;
      if(a.clips.length!==rows*cols)throw new Error("split_screen requires "+rows*cols+" clips");
      const gap=a.divider_width,tw=(w-gap*(cols-1))/cols,th=(h-gap*(rows-1))/rows;
      for(const [i,entry] of a.clips.entries()) {
        const c=asClip(entry);
        await add({duration_ms:a.duration_ms,...c},c.id??ctx.fresh("panel"),start,{x:(i%cols)*(tw+gap),y:Math.floor(i/cols)*(th+gap),w:tw,h:th},id);
      }
    }
    return id;
  },
});
