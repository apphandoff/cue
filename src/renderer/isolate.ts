import type { VideoItem, ImageItem, Isolation } from "../schema.js";
import { isolationModes, isolationStyles } from "../schema.js";
import { type EvalCtx, ease, lerp, videoSourceAt, clamp } from "../math.js";
import { inv3, type M4 } from "./mat.js";
import { parseColor } from "../color.js";
import type { FxScene, NodeScene } from "./types.js";
import type { MediaCtx } from "./scene.js";

type Media=VideoItem|ImageItem;
const rad=(angle:number)=>angle*Math.PI/180;
const dir=(degrees:number)=>[Math.cos(rad(degrees)),Math.sin(rad(degrees))];
export function mediaClock(it:Media,t:number,fps:number) {
  const c=it.cutout;
  return c?Math.max(it.start_ms,t-(c.echo_index??0)*c.echo_delay_frames*1000/fps):t;
}
function angle(keys:Isolation["open_angle"],ms:number,ctx:EvalCtx){
  if(!Array.isArray(keys))return keys??0;
  if(ms<=keys[0].t)return keys[0].v;
  const i=keys.findIndex(k=>k.t>=ms);
  if(i<0)return keys.at(-1)!.v;
  const a=keys[i-1],b=keys[i],d=b.t-a.t;
  return lerp(a.v,b.v,ease(a.ease??"settle",(ms-a.t)/d,d,ctx.presets));
}
export function isolate(it:Media,t:number,fps:number,media:MediaCtx,ctx:EvalCtx,mat:M4,vis:NodeScene[],prefix:string,W:number,H:number,light?:FxScene) {
  const c=it.cutout!;
  const tc=mediaClock(it,t,fps),source=it.type==="video"?videoSourceAt(it,tc).src_ms:0;
  const range=c.time_range;
  if(range&&(source<range[0]*1000||source>=range[1]*1000))return;
  const aux:Record<string,NodeScene[]>={},refs:Record<string,string>={};
  function add(key:string,url:string){
    const node=structuredClone(vis.find(n=>n.k==="media")!);
    node.ch=[node.ch![0]];
    node.ch[0].at!.src=url;
    delete node.ch[0].st!.filter;
    aux[key]=[node];refs[key]=prefix+":"+key;
  }
  const index=isolationModes.indexOf(c.mode);
  if(it.type==="video"){
    if(index<2){
      if(!media.matteFrame)throw new Error("missing native matte source for "+it.id);
      add("mask",media.matteFrame(it,source));
    }else if(c.temporal_smooth){
      for(const [name,delta] of [["prev",-1],["next",1]] as const){
        const at=clamp(tc+delta*1000/fps,it.start_ms,it.end_ms-.01);
        const q=videoSourceAt(it,at);
        const current=videoSourceAt(it,tc);
        const pick=q.piece===current.piece||it.pieces[q.piece]?.ramp?q:current;
        add(name,media.videoFrame(it,pick.src_ms,pick.piece));
      }
    }
  }
  const f=c.interior_fill??"#4e1619",texture=typeof f==="object"&&"src" in f;
  if(texture)add("inside",media.url(media.asset(f.src)));
  const colors=typeof f==="string"?[f,f]:texture?["#000","#000"]:f.colors;
  const local=inv3([mat[0],mat[4],mat[12],mat[1],mat[5],mat[13],mat[3],mat[7],mat[15]]);
  const split=c.split_mask,shadow=c.drop_shadow,wrap=c.light_wrap,glow=c.silhouette_dials,halo=c.halo_dials;
  const hinge=c.hinge_pivot??[0,.5],echo=c.echo_index??0;
  const fx:FxScene={key:"isolate",type:"studioCut",p:refs,u:{
    mode:index, style:isolationStyles.indexOf(c.style),
    light:light?.u?.light??[-.5,-.7],contact:light?.u?.contact??[-1,-1],extent:light?.u?.extent??[W,H],
    keyColor:parseColor(c.key_color??"#00ff00"),threshold:c.threshold??[0,0,.602,.10,.45,.22][index],
    softness:c.softness,invert:+c.invert,smooth:refs.prev?c.temporal_smooth:0,
    edge:[c.edge_choke,c.edge_feather,+c.halo_clean,0],
    fill:parseColor(glow?.fill_color??"#fff"),glow:parseColor(glow?.glow_color??"#eeeaff"),
    bloom:[glow?.glow_radius??24,glow?.glow_intensity??1],
    halo:parseColor(halo?.halo_color??"#ee6032"),brush:[halo?.halo_width_px??10,halo?.brush_roughness??.45],
    wrap:[wrap?.radius_px??0,wrap?.intensity??0],
    shadow:parseColor(shadow?.color??"#000"),shade:[...dir(shadow?.angle??0).map(x=>x*(shadow?.distance_px??0)),shadow?.blur_px??0,shadow?.opacity??0],
    tint:parseColor(echo&&c.tint_color?c.tint_color:"#ffffff00"),opacity:c.opacity_falloff**echo,
    inv:[local[0],local[3],local[6],local[1],local[4],local[7],local[2],local[5],local[8]],
    forward:[mat[0],mat[1],mat[3],mat[4],mat[5],mat[7],mat[12],mat[13],mat[15]],size:[it.w??W,it.h??H],
    line:split?["straight","curved","zigzag"].indexOf(split.line)+1:0,
    seam:[...split?.at??[.5,.5],...dir(split?.angle_deg??0)],wave:[split?.amplitude??0,split?.frequency??1],
    pivot:hinge,open:dir(angle(c.open_angle,t-it.start_ms,ctx)),
    ao:[c.edge_ao_shadow?.width_px??0,c.edge_ao_shadow?.opacity??0],
    gradient:dir(typeof f==="object"&&"angle_deg" in f?f.angle_deg:90),
    innerA:parseColor(colors[0]),innerB:parseColor(colors[1]),textureFill:+texture,
  }};
  return {aux,fx};
}
