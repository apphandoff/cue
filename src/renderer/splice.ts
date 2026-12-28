import { spliceTypes, walkItems, type Item, type Project, type Splice, type Shot, type Easing } from "../schema.js";
import { type ActiveShot, firstFrameAt, shotOffsets, clamp, ease } from "../math.js";
import { parseColor } from "../color.js";
import { timeline } from "./world.js";
import { differential } from "./trajectory.js";
import { viewMatrix } from "../optics.js";
import { project } from "./mat.js";
import type { SpliceScene } from "./types.js";

export function spliceFrames(t:Splice,fps:number) {
  const b=t.straddle_bias,n=Math.round(t.duration_ms*fps/1000);
  if(t.type==="hard_cut")return {pre:0,post:0};
  if(typeof b==="string"){
    const [pre,post]=b.match(/\d+/g)!.map(Number);
    return {pre,post};
  }
  if(typeof b==="object")return {pre:b.pre_frames,post:b.post_frames};
  if(b===undefined&&t.type==="silhouette_flash")return {pre:clamp(n,2,7),post:0};
  if(b===undefined&&t.type==="flash_frame")return {pre:Math.min(2,n),post:n>2?1:0};
  const pre=Math.round((1-(b??0))*n/2);
  return {pre,post:n-pre};
}

export function splicePoints(p:Project) {
  if(!p.splices?.length)return [];
  const offsets=shotOffsets(p);
  return p.splices.map(spec=>{
    const i=offsets.findIndex(r=>r.id===spec.to_shot_id);
    if(i<0||(!i&&!spec.to_item_id))throw new Error("missing incoming splice "+spec.id);
    const a=spec.to_item_id?i:i-1,b=i;
    let entry:Item|undefined;
    if(spec.to_item_id){
      walkItems(p.shots[i].items,it=>{if(it.id===spec.to_item_id)entry=it;});
      if(!entry)throw new Error("missing splice target "+spec.to_item_id);
    }
    const edge=offsets[b].start_ms+(entry?.start_ms??0);
    const cut=spec.start_ms??edge;
    return {spec,a,b,edge,cut,offsets,...spliceFrames(spec,p.stage.fps)};
  });
}

// Sample an authored subject first, then the requested media plane. A
// one-sided derivative never crosses the edit or borrows another shot's time.
function screenVelocity(p:Project,shot:Shot,offset:number,t:number,track:Splice["target_track"],side:-1|1) {
  const {width:w,height:h,fps}=p.stage,world=timeline(p);
  const T=t+offset,ctx={presets:p.easing_presets};
  const active=world.window(shot,T).filter(it=>{
    const local=world.local(it,T,t);
    return !it.hidden&&it.start_ms<=local&&it.end_ms>local&&(it.type==="video"||it.type==="image")&&
      (track==="all"||(track==="foreground")===["subject","front","hud"].includes(it.plane??"bg"));
  });
  const it=active.find(i=>i.plane==="subject")??active[0];
  return differential(time=>{
    const cam=world.camera(shot,time-offset,time,ctx);
    const pose=it&&world.pose(it,world.local(it,time,time-offset),time,cam,ctx);
    const [x,y]=it&&pose?world.landmark(it.id,"center",time,pose):[w*.5,h*.5];
    if(it?.pinned||it?.layer_depth_z===0)return [x,y];
    return project(viewMatrix(cam,w,h),x,y,pose?.z??0);
  },T,side).velocity.map(v=>v/fps);
}

export function activeSplice(p:Project,T:number):{layers:ActiveShot[];splice:SpliceScene}|undefined{
  const {width:w,height:h,fps}=p.stage,dt=1000/fps;
  for(const {spec:s,a,b,edge,cut,offsets,pre,post} of splicePoints(p)){
    const k=Math.round(T/dt)-firstFrameAt(cut,fps);
    const delayed=cut!==edge&&Math.round(T)>=Math.min(cut,edge)&&Math.round(T)<Math.max(cut,edge);
    if(!delayed&&(k< -pre||k>=post))continue;
    const after=k>=0,kind=delayed&&(k< -pre||k>=post)?"hard_cut":s.type;
    const layer=(i:number,inc:boolean):ActiveShot=>{
      const shot=p.shots[i],start_ms=offsets[i].start_ms;
      const lo=inc?edge-start_ms:0,hi=inc?shot.duration_ms-1:Math.max(0,(firstFrameAt(edge,fps)-1)*dt-start_ms);
      return {shot:inc&&a===b?{...shot,id:shot.id+"~next"}:shot,index:i,start_ms,local_ms:clamp(T-start_ms,lo,hi)};
    };
    const layers=[layer(a,false),layer(b,true)];
    const angle=s.direction_angle*Math.PI/180;
    const dir=[Math.cos(angle),Math.sin(angle)];
    const custom=s.speed_curve;
    const pair=custom&&typeof custom==="object"&&"out" in custom?custom:undefined;
    const outCurve=pair?.out??(custom as Easing|undefined)??"quint_in";
    const inCurve=pair?.in??(custom as Easing|undefined)??"expo_out";
    const q=(curve:Easing,v:number,n:number)=>ease(curve,v/Math.max(1,n),Math.max(1,n)*dt,p.easing_presets);
    const overall=clamp((k+pre+0.5)/Math.max(1,pre+post),0,1);
    const prog=custom?(pair?(overall<=.5?.5*q(pair.out,overall*2,1):.5+.5*q(pair.in,(overall-.5)*2,1)):q(custom as Easing,overall,1)):overall;
    let shift=[0,0],velocity=[0,0];
    let energy=after?1-q(inCurve,k,post):q(outCurve,k+pre,pre);
    if(kind==="whip_throw"){
      const length=.44*(Math.abs(dir[0])*w+Math.abs(dir[1])*h);
      const out=screenVelocity(p,layers[0].shot,offsets[a].start_ms,Math.max(0,edge-offsets[a].start_ms-.001),s.target_track,-1);
      const inc=screenVelocity(p,layers[1].shot,offsets[b].start_ms,edge-offsets[b].start_ms,s.target_track,1);
      const approach=(j:number)=>q(outCurve,pre+j,pre);
      const release=(j:number)=>1-q(inCurve,j,post);
      const carry=dir.map((v,i)=>v*length*(approach(-1)-approach(-2))+out[i]-inc[i]);
      const initial=dir.map((v,i)=>s.carry_velocity&&pre>=2&&post&&Math.abs(1-release(1))>1e-6?carry[i]/(1-release(1)):v*length);
      const translate=(j:number)=>dir.map((v,i)=>j<0?v*length*approach(j):-initial[i]*release(j));
      shift=translate(k);
      const left=translate(k<0?k-1:k),right=translate(k<0?k:k+1);
      velocity=right.map((n,i)=>n-left[i]);
    }
    if(kind==="silhouette_flash")energy=Math.sin(Math.PI*(k+pre+.55)/(pre+.2))**.45;
    if(kind==="flash_frame")energy=Math.sin(Math.PI*overall);
    // The velocity calculation needs both poses. A shutter, flash or rack
    // samples just one side. Never request the hidden side's UHD keyframe
    // dependencies, fonts and mattes just to throw those pixels away.
    const currentOnly=["whip_throw","glitch_cut","flash_frame","rack_focus_cut","hard_cut"].includes(kind);
    return {layers:currentOnly?[layers[after?1:0]]:layers,splice:{kind,track:s.target_track,after,u:{
      kind:spliceTypes.indexOf(kind),progress:prog,dir,offset:shift,velocity,
      after:+after,energy:clamp(energy,0,1),blur:s.blur_strength,flash:parseColor(s.flash_color??"#ffffff"),
      dip:+!!s.flash_color,glow:s.glow_radius,perceptual:+(s.blend_space==="oklab"),
      window:["slit","diagonal_band","iris","sliding_window"].indexOf(s.window),
      seed:k+pre,span:pre+post,
    }}};
  }
}
