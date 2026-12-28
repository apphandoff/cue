import { clamp, ease, lerp, seededShuffle, type CameraPose, type EvalCtx, type Pose } from "../math.js";
import type { Item, Reveal, StudioMotion } from "../schema.js";
import { revealShapes } from "../optics.js";
import { inv3, type M4 } from "./mat.js";

import type { FxScene, KinState } from "./types.js";

import type { PathKey } from "../world.js";

// Normalize a damped response and subtract its residual end slope so it
// actually rests. No implicit pop when a shot window closes mid-curve.
export function settle(u:number){
  const q=clamp(u,0,1),k=7.5;
  return (1-(1+k*q)*Math.exp(-k*q)-k*k*Math.exp(-k)*q*q*(q-1))/(1-(1+k)*Math.exp(-k));
}
export function curve(keys:readonly PathKey[], t:number):PathKey {
  const first=keys[0],last=keys[keys.length-1];
  if(t<=first.at_ms)return first;
  if(t>=last.at_ms)return last;
  let j=1;
  while(t>keys[j].at_ms)j++;
  const a=keys[j-1],b=keys[j],dt=b.at_ms-a.at_ms,u=(t-a.at_ms)/dt;
  if(b.ease){
    const q=b.ease==="settle"?settle(u):b.ease==="launch"?u**3:u*u*(3-2*u);
    return {at_ms:t,xy:[lerp(a.xy[0],b.xy[0],q),lerp(a.xy[1],b.xy[1],q)],
      scale:Math.exp(lerp(Math.log(a.scale),Math.log(b.scale),q)),rotation:lerp(a.rotation,b.rotation,q),depth:lerp(a.depth,b.depth,q)};
  }
  // Centred derivatives use the actual sample spacing. Tangents are stage
  // units/second, independent of output resolution and timeline frame rate.
  const lane=(read:(key:PathKey)=>number,axis?:number)=>{
    const velocity=(i:number)=>{
      if(axis!==undefined&&keys[i].tangent)return keys[i].tangent![axis]/1000;
      if(!i||i===keys.length-1)return 0;
      const l=keys[i-1],r=keys[i+1],m=keys[i];
      const left=(read(m)-read(l))/(m.at_ms-l.at_ms),right=(read(r)-read(m))/(r.at_ms-m.at_ms);
      return left*right>0?2*left*right/(left+right):0;
    };
    return lerp(read(a),read(b),u*u*(3-2*u))+dt*u*(1-u)*((1-u)*velocity(j-1)-u*velocity(j));
  };
  return {at_ms:t,xy:[lane(k=>k.xy[0],0),lane(k=>k.xy[1],1)],
    scale:Math.exp(lane(k=>Math.log(k.scale))),rotation:lane(k=>k.rotation),depth:lane(k=>k.depth)};
}
export function differential(fn:(t:number)=>number[], t:number,side:-1|0|1=0){
  const h=.25,b=fn(t),a=fn(t+(side||-1)*h),c=fn(t+(side?2*side:1)*h);
  const left=side?[]:fn(t-2*h),right=side?[]:fn(t+2*h);
  const velocity=b.map((v,i)=>(side?side*(-3*v+4*a[i]-c[i]):(4*(c[i]-a[i])+left[i]-right[i])*.5)*500/h);
  const acceleration=b.map((v,i)=>(side?v-2*a[i]+c[i]:a[i]-2*v+c[i])*1e6/(h*h));
  return {velocity,acceleration};
}

export interface KineticLike {
  type?: string; fade?: boolean; blur_from?: number; blur_to?: number; slide_x?: number; slide_y?: number;
  scale_from?: number; scale_to?: number; rotate_from?: number; mask_sweep?: boolean; mask_direction?: string;
}

/** Per-type defaults, overridden by explicit dials. `size` is the unit's font size / item size scale for distances. */
export function kineticDials(k: KineticLike, size = 100) {
  const t = k.type;
  const d = { fade: true, slide_x: 0, slide_y: 0, scale_from: 1, scale_to: 1, rotate_from: 0, blur_from: 0, blur_to: 0, mask: false, dir: "left" };
  const u = Math.max(24, size);
  switch (t) {
    case "slide": d.slide_x = -u * 0.9; break;
    case "scale": d.scale_from = 0.6; break;
    case "pop": d.scale_from = 0.3; break;
    case "blur": d.blur_from = 24; break;
    case "rise": d.slide_y = u * 0.6; break;
    case "drop": d.slide_y = -u * 0.6; break;
    case "spin": d.rotate_from = -180; d.scale_from = 0.5; break;
    case "mask-sweep": d.mask = true; d.fade = false; break;
    case "rack-focus": d.blur_from = 30; d.scale_from = 1.12; break;
  }
  if (k.fade !== undefined) d.fade = k.fade;
  if (k.slide_x !== undefined) d.slide_x = k.slide_x;
  if (k.slide_y !== undefined) d.slide_y = k.slide_y;
  if (k.scale_from !== undefined) d.scale_from = k.scale_from;
  if (k.scale_to !== undefined) d.scale_to = k.scale_to;
  if (k.rotate_from !== undefined) d.rotate_from = k.rotate_from;
  if (k.blur_from !== undefined) d.blur_from = k.blur_from;
  if (k.blur_to !== undefined) d.blur_to = k.blur_to;
  if (k.mask_sweep !== undefined) d.mask = k.mask_sweep;
  if (k.mask_direction) d.dir = k.mask_direction;
  return d;
}

/** State at eased entrance progress p (0 = start state, 1 = rest). Exits pass 1 - q. */
export function kinState(d: ReturnType<typeof kineticDials>, p: number): KinState {
  const c = Math.max(0, Math.min(1, p));
  const s: KinState = {
    o: d.fade ? c : 1,
    tx: d.slide_x * (1 - p), ty: d.slide_y * (1 - p),
    s: d.scale_from + (d.scale_to - d.scale_from) * p,
    r: d.rotate_from * (1 - p),
    b: Math.max(0, d.blur_from + (d.blur_to - d.blur_from) * c),
  };
  if (d.mask) {
    const h = ((1 - c) * 100).toFixed(3) + "%";
    s.clip = d.dir === "right" ? `inset(0 0 0 ${h})` : d.dir === "up" ? `inset(${h} 0 0 0)` : d.dir === "down" ? `inset(0 0 ${h} 0)` : `inset(0 ${h} 0 0)`;
  }
  return s;
}

export const IDENTITY_KIN: KinState = { o: 1, tx: 0, ty: 0, s: 1, r: 0, b: 0 };

/** CSS for a kinetic state on an inline-block unit / wrapper. */
export function kinCss(s: KinState): Record<string, string> {
  const st: Record<string, string> = {};
  st.opacity = String(+s.o.toFixed(4));
  const tf: string[] = [];
  if (s.tx || s.ty) tf.push(`translate(${s.tx.toFixed(2)}px,${s.ty.toFixed(2)}px)`);
  if (s.r) tf.push(`rotate(${s.r.toFixed(3)}deg)`);
  if (s.s !== 1) tf.push(`scale(${s.s.toFixed(4)})`);
  st.transform = tf.join(" ") || "none";
  st.filter = s.b > 0.01 ? `blur(${s.b.toFixed(2)}px)` : "none";
  st["clip-path"] = s.clip ?? "none";
  if (s.glow) st["text-shadow"] = s.glow;
  return st;
}

export function combineKin(a: KinState, b: KinState): KinState {
  return { o: a.o * b.o, tx: a.tx + b.tx, ty: a.ty + b.ty, s: a.s * b.s, r: a.r + b.r, b: a.b + b.b, clip: b.clip ?? a.clip, glow: b.glow ?? a.glow };
}

const radians=(a:number)=>a*Math.PI/180;
const direction={left:180,right:0,up:-90,down:90,center:0,custom_angle:0};
const jitter=(i:number)=>{const a=Math.sin(i*115.317+9.713)*43758.5453;return 2*(a-Math.floor(a))-1;};
type Clock = Pick<Item,"start_ms"|"end_ms">;
export function timing(m:StudioMotion,item:Clock,t:number,ctx:EvalCtx,i=m.index,n=m.count) {
  const d=m.duration_ms,order=m.stagger_order;
  let rank=i;
  if(order==="reverse")rank=n-1-i;
  if(order==="center_out")rank=Math.floor(Math.abs(i-(n-1)*0.5));
  if(order==="random")rank=seededShuffle(n,m.seed)[i];
  const offset=rank*m.stagger_delay_ms;
  const span=(order==="center_out"?Math.floor((n-1)/2):n-1)*m.stagger_delay_ms;
  const from=m.phase==="out"?item.end_ms-d-m.delay_ms-span:item.start_ms+m.delay_ms;
  const elapsed=Math.max(0,t-from-offset),step=m.stop_motion_boil;
  const k=step?Math.floor(elapsed*step.hold_fps/1000+1e-7):0;
  const clock=(step?k*1000/step.hold_fps:elapsed)/d;
  const loop=m.phase==="hold_loop";
  const u=loop?0.5-0.5*Math.cos(2*Math.PI*clock):clamp(clock,0,1);
  const response=(q:number)=>{
    let v=ease(m.speed_curve,q,d,ctx.presets);
    if(m.spring_bounce){
      const {stiffness,damping,overshoot}=m.spring_bounce;
      const r=ease({spring:{stiffness,damping}},q,d);
      v=r>1?1+(r-1)*overshoot:r;
    }
    return v;
  };
  let p=response(u);
  // A cubic correction removes the transient's terminal velocity. The hold
  // is sampled through the entire entrance, so its velocity passes through.
  if(m.seamless_hold_handoff&&m.phase==="in"&&u>0&&u<1){
    const slope=(response(1)-response(0.9999))*10000;
    p-=slope*u*u*(u-1);
  }
  if(m.phase==="out") p=1-p;
  return {p,u,clock,k,rank,loop};
}
export function perUnit(m:StudioMotion){
  return m.move==="typewriter"||m.unit==="word"||m.unit==="character";
}
export function motion(m:StudioMotion,it:Clock,t:number,w:number,h:number,ctx:EvalCtx,i=m.index,n=m.count) {
  const {p,clock,k,rank,loop}=timing(m,it,t,ctx,i,n);
  const s:KinState={...IDENTITY_KIN};
  const a=radians(m.direction==="custom_angle"?m.direction_angle??0:direction[m.direction]);
  const dx=Math.cos(a),dy=Math.sin(a),len=Math.hypot(dx*w,dy*h);
  const dist=typeof m.distance==="string"?parseFloat(m.distance)*len/100:m.distance;
  const d=m.from_to_values??{},kind=m.move;
  const scale=kind==="slam"?1.6:kind==="scale_pop"?0.65:1;
  s.s=lerp(d.scale_from??scale,d.scale_to??1,p);
  s.r=lerp(d.rotate_from??(kind==="rotate_swing"?-24:0),d.rotate_to??0,p);
  s.b=Math.max(0,lerp(d.blur_from??(kind==="rack_focus"?16:kind==="blur"?24:0),d.blur_to??0,p));
  const fade=["fade","blur","scale_pop","slam","rotate_swing","slide","flip_3d","glitch_snap"].includes(kind);
  s.o=clamp(lerp(d.opacity_from??(fade?0:1),d.opacity_to??1,p),0,1);
  let travel=0,flip=0,z=0;
  if(kind==="slide") travel=(dist??Math.min(160,len*0.65))*(1-p);
  if(kind==="slam"&&m.micro_shake){
    const shock=Math.max(clock-0.45,0);
    travel=m.micro_shake*Math.sin(shock*32)*Math.exp(-shock*6)*(clock<1?1:0);
  }
  if(kind==="flip_3d")flip=90*(1-p);
  if(kind==="wave_float")travel=(dist??8)*Math.sin(2*Math.PI*(m.cycles??1)*(loop?clock:p)+rank*0.36)*(loop?1:Math.sin(Math.PI*p));
  if(kind==="blink_flicker")s.o*=(!loop&&p>=1)||Math.cos(2*Math.PI*(m.cycles??3)*(loop?clock:p))>=0?1:0;
  if(kind==="arc_fan"){
    const offset=n===1?0.5:i/(n-1)-0.5,theta=offset*(m.spread_angle??44)*p;
    const r=dist??Math.max(w,h)*0.95;
    s.tx+=r*Math.sin(radians(theta));s.ty+=r*(1-Math.cos(radians(theta)));
    s.r+=theta;z=i*1.2*p;
  }
  if(kind==="typewriter")s.o*=p>=(i+1)/n-1e-8?1:0;
  s.tx+=dx*travel;s.ty+=dy*travel;
  if(m.stop_motion_boil){
    s.tx+=m.stop_motion_boil.jitter_px*jitter(m.seed+k*3);
    s.ty+=m.stop_motion_boil.jitter_px*jitter(m.seed+k*3+1);
  }
  return {s,flip,z,p};
}
export function animatePose(pose:Pose,it:Item,t:number,cam:CameraPose,ctx:EvalCtx,W:number,H:number) {
  if(it.layer_depth_z) {
    const scale=1-Math.pow(2,clamp(-it.layer_depth_z,-4,4));
    pose.x+=cam.x*scale;pose.y+=cam.y*scale;
  }
  for(const m of it.motions??[]){
    if(it.type==="text"&&perUnit(m))continue;
    const {s,z,flip}=motion(m,it,t,pose.w??W,pose.h??H,ctx);
    pose.x+=s.tx;pose.y+=s.ty;pose.z+=z;
    pose.scale_x*=s.s;pose.scale_y*=s.s;
    pose.rotation_deg+=s.r;
    if(m.axis==="x")pose.rotation_x_deg+=flip;else pose.rotation_y_deg+=flip;
    pose.opacity*=s.o;pose.blur+=s.b;
  }
  return pose;
}
export function pathProgress(it:Item,t:number,ctx:EvalCtx){
  let result=1;
  for(const m of it.motions??[])if(m.move==="path_draw")result*=clamp(timing(m,it,t,ctx).p,0,1);
  return result;
}

export function revealFx(r:Reveal,t:number,ctx:EvalCtx,m:M4,w:number,h:number,key="reveal"):FxScene{
  const g=r.geometry_dials??{},fade=r.edge_fade??{};
  const shape=r.shape;
  const count=g.strip_count??6;
  const n=shape==="multi_panel_grid"?count*count:shape.endsWith("_strips")?count:1;
  let progress:number[]=[r.reveal_progress];
  if(r.duration_ms) {
    const d=r.duration_ms;
    progress=Array.from({length:r.strip_stagger_ms?Math.min(n,128):1},(_,i)=>{
      const elapsed=t-(r.start_ms??0)-i*r.strip_stagger_ms;
      return clamp(lerp(r.from??0,r.reveal_progress,ease(r.speed_curve,elapsed/d,d,ctx.presets)),0,1);
    });
  }
  const dir=r.travel_direction;
  const a=radians(g.angle_deg??(shape==="diagonal_band"?-35:0));
  const b=radians(dir==="custom_angle"?r.travel_angle??0:dir==="center_out"?0:direction[dir]);
  const inv=inv3([m[0],m[4],m[12],m[1],m[5],m[13],m[3],m[7],m[15]]);
  const W=g.width??w,H=g.height??(shape==="letterbox_bars"?h*0.75:h);
  return {key,type:"studioReveal",p:{},u:{
    inv:[inv[0],inv[3],inv[6],inv[1],inv[4],inv[7],inv[2],inv[5],inv[8]],
    shape:revealShapes.indexOf(shape),box:[(g.x??(w-W)/2)+W/2,(g.y??(h-H)/2)+H/2,W,H],
    rot:[Math.cos(a),Math.sin(a)],dir:[Math.cos(b),Math.sin(b)],centerOut:+(dir==="center_out"),
    extent:[w,h],fade:[fade.left??0,fade.right??0,fade.top??0,fade.bottom??0],
    edge:[g.corner_radius??0,r.feather_px,r.expand_px,+r.invert],strips:[count,g.strip_gap_px??0],
    poly:g.points?.flat()??[0,0],vertices:g.points?.length??0,
    progress,steps:progress.length,
  }};
}
export function motionFx(it:Item,t:number,ctx:EvalCtx,mat:M4,w:number,h:number) {
  const stack:FxScene[]=[];
  for(const m of it.motions??[]){
    const kind=m.move;
    if(kind==="glitch_snap"){
      const p=clamp(timing(m,it,t,ctx).p,0,1);
      if(p<1)stack.push({key:"snap",type:"studioGlitch",p:{},u:{amount:1-p,rgb:16,block:24,scan:0.15,seed:m.seed,speed:24}});
    }
    if(kind==="wipe"||kind==="split_reveal"||kind==="tile_flash"||
       (kind==="path_draw"&&it.type!=="shape"&&it.type!=="path")||(kind==="typewriter"&&it.type!=="text")){
      const shape=kind==="tile_flash"?"multi_panel_grid":kind==="split_reveal"?m.split_shape??"rectangle":"rectangle";
      const p=clamp(timing(m,it,t,ctx).p,0,1);
      const f=revealFx({shape,reveal_progress:p,travel_direction:kind==="split_reveal"||m.direction==="center"?"center_out":m.direction,
        travel_angle:m.direction_angle,feather_px:m.feather_px??0,strip_stagger_ms:0,speed_curve:m.speed_curve,
        expand_px:0,invert:false,lock_to_screen:false},t,ctx,mat,w,h,"motion");
      if(kind==="split_reveal"&&shape.endsWith("_strips")&&m.stagger_delay_ms){
        const progress=Array.from({length:6},(_,i)=>clamp(timing(m,it,t,ctx,i,6).p,0,1));
        Object.assign(f.u!,{steps:6,progress});
        if(progress.some(q=>q<1))stack.push(f);
        continue;
      }
      if(kind==="tile_flash"){
        const ranks=seededShuffle(36,m.seed);
        Object.assign(f.u!,{steps:36,progress:ranks.map(rank=>clamp((p*40-rank)/5,0,1))});
      }
      if(p<1)stack.push(f);
    }
  }
  return stack;
}
