import { z } from "zod";
import { cardSchema,diagramSchema } from "../graphics.js";
import { defOp,idArg,insertItem,msInt,refName,findShot } from "../ops-core.js";
import { stackFields } from "../schema.js";
import type { ReframeSchema } from "../optics.js";
import { IMAGE_EXT } from "../media/ffprobe.js";
import path from "node:path";
import {lookup,palette} from "../tokens.js";

const place={...stackFields,id:idArg.optional(),ref:refName,shot_id:idArg,parent_id:idArg.optional(),x:z.number().default(0),y:z.number().default(0),
  width:z.number().positive().optional(),height:z.number().positive().optional(),start_ms:msInt.default(0),end_ms:msInt.optional()};
type Source=string|{src:string;in_point:number;muted:boolean;reframe_crop?:z.infer<typeof ReframeSchema>};
defOp({
  name:"cards_shapes_and_graphics",group:"studio",doc:"Build an editable card or vector graphic. Points use local pixels. Use duration_ms 0 for a fixed progress dial. Animated charts stagger in list order.",
  schema:z.strictObject({...place,graphic:z.union([cardSchema,diagramSchema])}),
  async run(ctx,a){
    const {shot_id,parent_id,start_ms,graphic:g}=a;
    const shot=findShot(ctx.p,shot_id);
    const num=(v:number)=>typeof v==="string"?Number(lookup(palette(ctx.p.tokens),v)):v;
    const end_ms=a.end_ms??shot.duration_ms,w=num(a.width??ctx.p.stage.width),h=num(a.height??ctx.p.stage.height);
    const id=a.id??ctx.fresh(g.type);
    const base={id,x:a.x,y:a.y,w,h,start_ms,end_ms,plane:a.plane??(g.type==="viewfinder_hud"?"hud":"front"),layer_order:a.layer_order,layer_depth_z:a.layer_depth_z};
    const put=(item:Record<string,unknown>)=>insertItem(ctx,shot_id,{...base,...item},parent_id);
    const ops:Record<string,unknown>[]=[];
    const placeChild=(op:string,data:Record<string,unknown>)=>ops.push({op,shot_id,parent_id:id,id:ctx.fresh(id+"_part"),start_ms,...(op==="cut_clips"?{}:{end_ms}),...data});
    function source(s:Source,x:number,y:number,width:number,height:number,radius=0){
      const {src,in_point,muted}=typeof s==="string"?{src:s,in_point:0,muted:true}:s;
      const props={src,x,y,w:width,h:height,fit:"cover",...(radius?{mask:{shape:"rectangle",corner_radius:radius}}:{})};
      const reframe_crop=typeof s==="string"?undefined:s.reframe_crop;
      if(IMAGE_EXT.has(path.extname(src).toLowerCase())){
        if(reframe_crop)throw new Error("reframe_crop requires video");
        insertItem(ctx,shot_id,{type:"image",...props,start_ms,end_ms},id);
      }else placeChild("cut_clips",{action:"add",src,x,y,w:width,h:height,in_point,muted,reframe_crop,duration_ms:end_ms-start_ms});
    }
    function text(content:string,x:number,y:number,width:number,size:number,style:Record<string,unknown>={}){
      placeChild("text_and_captions",{content,x,y,max_width:width,font_size:size,auto_clear_stack:false,alignment:"center",vertical_alignment:"center",...style});
    }
    function shadows(level:number){
      const s="shadow" in g?g.shadow:undefined;
      const elevation=Math.min(w,h)*.035*level;
      return [{id:ctx.fresh("cast"),type:"drop",x:s?.offset_x??elevation*.3,y:s?.offset_y??elevation*1.4,blur:s?.blur_px??elevation*2.6,spread:0,
        color:s?.color??"#170f0c",opacity:s?.opacity??Math.min(.42,level*.28)}];
    }
    if(g.type==="collage_stack"){
      put({type:"group",children:[]});
      const N=g.clips.length,step=1-g.overlap,cw=w/(1+step*(N-1));
      g.clips.forEach((src,i)=>{
        const u=i/(N-1)-.5;
        const dy=h*.22*u*u;
        placeChild("cards_shapes_and_graphics",{x:i*cw*step,y:dy,width:cw,height:h*.9,
          graphic:{type:"photo_card",src,border_width:cw*.025,corner_radius:cw*.025,tilt_deg:u*g.spread_angle,
            shadow:{offset_x:0,offset_y:g.shadow_depth*8,blur_px:g.shadow_depth*26,opacity:.29}}});
      });
    }else if(g.type==="photo_card"||g.type==="polaroid_card"||g.type==="screen_window"){
      const pad=num(g.border_width),bar=g.type==="screen_window"&&g.top_bar?Math.min(h*.14,48):0;
      const bottom=g.type==="polaroid_card"?h*.19:0;
      put({type:"box",radius:g.corner_radius,fill:g.border_color,rotation_deg:g.tilt_deg,children:[],shadows:shadows(1),
        ...(g.type==="screen_window"&&g.glow_ring?{layer_fx:{glow:{color:g.glow_ring,radius:20,intensity:.6}}}:{})});
      source(g.src,pad,pad+bar,w-pad*2,h-pad*2-bottom-bar,Math.max(0,num(g.corner_radius)-pad));
      const media=ops.at(-1);
      if(media&&g.corner_radius)ops.push({op:"set_layer_mask",item_id:media.id,mask:{shape:"rectangle",corner_radius:Math.max(0,num(g.corner_radius)-pad)}});
      if(g.type==="polaroid_card"&&g.caption)text(g.caption,pad,h-pad-bottom/2,w-2*pad,bottom*.43,{font_family:"Fraunces",italic:true,color:g.caption_color});
      if(bar)for(let i=0;i<3;i++)insertItem(ctx,shot_id,{type:"shape",kind:"ellipse",fill:["#fd6958","#e5ad41","#4cb57a"][i],x:pad+(i+.5)*bar*.58,y:pad+.18*bar,w:.32*bar,h:.32*bar,start_ms,end_ms},id);
    }else if(g.type==="archival_document"){
      put({type:"box",radius:2,fill:g.paper_color,rotation_deg:g.tilt_deg,children:[],shadows:shadows(g.elevation)});
      const pad=w*.08;
      if(g.title)text(g.title,pad,h*.10,w-2*pad,h*.065,{color:"#272019",font_family:"Fraunces",font_weight:730,alignment:"left"});
      if(g.src)source(g.src,pad,h*.21,w-2*pad,h*(g.body?.34:.68));
      if(g.body)text(g.body,pad,g.src?h*.61:h*.24,w-pad*2,h*.038,{color:"#41372b",font_family:"Fraunces",font_weight:440,line_height:1.28,alignment:"left",vertical_alignment:"top"});
      insertItem(ctx,shot_id,{type:"shape",kind:"rectangle",diagram:{type:"paper_wear",fiber:g.fiber,wear:g.wear},w,h,start_ms,end_ms},id);
    }else if(g.type==="hook_card"||g.type==="label_pill"){
      const pill=g.type==="label_pill";
      put({type:"box",children:[],fill:g.fill_color,radius:pill?h/2:g.corner_radius,
        ...(pill?{opacity:g.opacity,border_color:g.border_color,border_width:g.border_color?1:0}:{shadows:shadows(.68)})});
      const pad=pill?h*.34:num(g.padding),style=g.text_style;
      const icon=pill&&g.icon;
      let x=pad;
      if(icon&&icon.includes(":")){
        placeChild("add_icon",{icon,x,y:h*.26,w:h*.48,h:h*.48,color:style?.color??"$ink"});x+=h*.66;
      }
      text((icon&&!icon.includes(":")?icon+" ":"")+g.text,x,h*.5,w-x-pad,style?.font_size??Math.min(h*.46,(w-2*pad)/Math.max(2,g.text.length*.54)),
        {font_family:style?.font_family,font_weight:style?.font_weight,italic:style?.italic,color:style?.color??"$ink"});
    }else {
      if(g.type==="bar_chart"&&g.labels.length!==g.values.length)throw new Error("one label for each value");
      if(g.type==="icon_grid"&&(g.active_count>g.total_count||/<\s*(?!\/?(?:svg|g|path|circle|polygon|ellipse|rect|line|polyline)\b)|\bon\w+\s*=|href|url\s*\(|style\s*=|&/i.test(g.icon_svg)))
        throw new Error("supply inline icon geometry only and a valid active_count");
      if(g.type==="ranking_list"&&g.active_index>=g.items.length)throw new Error("active_index outside list");
      if(g.type==="checklist"&&g.checked_indices.some(i=>i>=g.items.length))throw new Error("checked index outside list");
      put({type:"shape",kind:"rectangle",diagram:g,pinned:g.type==="viewfinder_hud",
        rotation_deg:g.type==="verdict_stamp"?g.rotation_deg:undefined,
        blend_mode:g.type==="highlighter_sweep"?g.blend_mode:undefined,
        draw_progress:"draw_progress" in g?g.draw_progress:1});
    }
    if(ops.length)await ctx.expand!(ops);
    return id;
  }
});
