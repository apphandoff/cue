import { cameraAt, clamp, lerp, poseAt, shotOffsets, type CameraPose, type EvalCtx, type Pose } from "../math.js";
import type { Project, Item, Shot } from "../schema.js";
import type { Entity, Landmark, World, Cause } from "../world.js";
import { animatePose, curve, differential, settle } from "./trajectory.js";
import { viewMatrix } from "../optics.js";
import { localMatrix, project, inv3, type M4 } from "./mat.js";
import { parseColor } from "../color.js";
import type { FxScene } from "./types.js";

type Point = [number,number];
const home:Record<Landmark,Point>={
  center:[.5,.5],head:[.5,.2],hand:[.7,.55],eye_line:[.5,.3],
  horizon:[.5,.5],baseline:[.5,1],receiving_plane:[.5,1],
};
const gain={primary:1,support:.82,texture:.36,memory:.17};
const cache=new WeakMap<Project,Timeline>();
type Root={item:Item,offset:number,first:number,last:number,track?:Entity,shot:Shot};
export function timeline(p:Project){
  let w=cache.get(p);
  if(!w){w=new Timeline(p);cache.set(p,w);}
  return w;
}

// Each window samples the same random-access function. No integrator is
// advanced by rendering: seeking, preroll and playing through must agree.
export class Timeline {
  roots=new Map<string,Root>();
  events=new Map<string,Cause>();
  stacks=new Map<string,{stack:World["stacks"][number],i:number}>();
  readonly stage;
  readonly world;
  constructor(readonly p:Project){
    this.stage=p.stage;
    const w=this.world=p.world;
    const tracks=new Map(w?.tracks.map(t=>[t.item_id,t]));
    for(const c of w?.causes??[])this.events.set(c.id,c);
    for(const stack of w?.stacks??[])stack.items.forEach((key,i)=>this.stacks.set(key,{stack,i}));
    const offsets=shotOffsets(p);
    p.shots.forEach((shot,i)=>{
      for(const it of shot.items){
        const track=tracks.get(it.id);
        const first=track?.start_ms??offsets[i].start_ms+it.start_ms;
        const offset=first-it.start_ms,last=track?.end_ms??offset+it.end_ms;
        if(first>=last)throw Error("empty entity lifetime "+it.id);
        const item=track?.end_ms===undefined?it:{...it,end_ms:last-offset};
        this.roots.set(it.id,{item,first,last,offset,track,shot});
      }
    });
  }
  quiet(t:number){return this.world?.quiet.find(q=>t>=q.start_ms&&t<q.end_ms);}
  // Spliced shots can sample a different local time. Tracked layers stay on
  // the master clock and are included once in each overlapping view.
  window(shot:Shot,time:number){
    if(!this.world)return shot.items;
    const out=shot.items.filter(it=>!this.roots.get(it.id)?.track);
    const quiet=this.quiet(time);
    for(const r of this.roots.values()){
      if(!r.track||Math.round(time)<r.first||Math.round(time)>=r.last)continue;
      if(quiet&&r.first>=quiet.start_ms&&r.item.plane!=="subject"&&gain[r.track.attention]>=.8)continue;
      out.push(r.item);
    }
    // Stable ordering within a plane follows the declared stack, even if
    // its members were added in a different order.
    const positions=new Map(out.map((it,i)=>[it.id,i]));
    for(const s of this.world.stacks){
      const indices=s.items.map(id=>positions.get(id)).filter((n):n is number=>n!==undefined);
      const cards=indices.map(i=>out[i]);
      indices.sort((a,b)=>a-b).forEach((idx,i)=>out[idx]=cards[i]);
    }
    return out;
  }
  local(it:Item,t:number,fallback:number){
    const r=this.roots.get(it.id);
    return r?.track?t-r.offset:fallback;
  }
  impulse(t:number,at?:Point){
    let x=0,y=0,pulse=0;
    if(!this.quiet(t))for(const c of this.events.values()){
      const elapsed=t-c.impact_ms,duration=c.settle_ms+c.tail_ms;
      if(!c.mass||elapsed<0||elapsed>=duration||this.quiet(c.impact_ms))continue;
      const u=elapsed/c.settle_ms;
      const fall=at?Math.exp(-3*((at[0]-c.origin[0])**2+(at[1]-c.origin[1])**2)):1;
      const f=Math.tanh(c.mass*.45)*fall*(1-elapsed/duration)**2;
      const envelope=f*4*u*Math.exp(-3*u);
      const v=envelope*Math.cos(u*5.6);
      const length=Math.hypot(...c.direction)||1;
      x+=c.direction[0]/length*v;y+=c.direction[1]/length*v;pulse+=envelope;
    }
    return {x:Math.tanh(x),y:Math.tanh(y),pulse:Math.tanh(pulse)};
  }
  camera(shot:Shot,t:number,T:number,ctx:EvalCtx={}){
    const hold=this.quiet(T);
    const cam=cameraAt(shot,hold?Math.max(0,t+hold.start_ms-T):t,this.stage,ctx);
    if(!this.world)return cam;
    const quiet=this.quiet(T);
    const rest=quiet?.start_ms??T;
    if(this.world.camera){
      const a=curve(this.world.camera,rest);
      cam.x+=a.xy[0]*this.stage.width;cam.y+=a.xy[1]*this.stage.height;
      cam.zoom*=a.scale;cam.roll_deg+=a.rotation;cam.distance-=a.depth*this.stage.width;
    }
    const aim=this.world.aim;
    if(aim){
      // Invert the homography at the target's depth. This preserves the eye
      // line through a dolly, orbit or lens change without hand-tuned pans.
      const {width:w,height:h}=this.stage;
      const p=this.absolute(aim.item_id,rest,ctx,true);
      const [x,y]=this.landmark(aim.item_id,aim.anchor,rest,p);
      const m=viewMatrix({...cam,x:0,y:0},w,h);
      const a=inv3([m[0],m[4],m[8]*p.z+m[12],m[1],m[5],m[9]*p.z+m[13],m[3],m[7],m[11]*p.z+m[15]]);
      const sx=w*aim.screen[0],sy=h*aim.screen[1],d=a[6]*sx+a[7]*sy+a[8];
      if(Math.abs(d)<1e-8)throw Error("camera target lies outside the projection");
      cam.x+=x-(a[0]*sx+a[1]*sy+a[2])/d;
      cam.y+=y-(a[3]*sx+a[4]*sy+a[5])/d;
    }
    const shock=this.impulse(T),k=this.world.room?.recoil??.5;
    cam.x+=shock.x*this.stage.width*.035*k;cam.y+=shock.y*this.stage.height*.028*k;
    cam.zoom*=1+shock.pulse*.063*k;
    return cam;
  }
  landmark(id:string,which:Landmark,T:number,p:Pose){
    const v=this.roots.get(id)?.track?.anchors?.[which];
    let mark=home[which];
    if(v)mark=typeof v[0]==="number"?v as Point:curve((v as {at_ms:number,xy:Point}[]).map(k=>({...k,scale:1,depth:0,rotation:0})),T).xy;
    const w=p.w??0,h=p.h??0;
    return project(localMatrix(p,w,h),mark[0]*w,mark[1]*h);
  }
  absolute(id:string,T:number,ctx:EvalCtx={},beforeLens=false):Pose{
    const r=this.roots.get(id)!,t=T-r.offset;
    return this.pose(r.item,t,T,beforeLens?cameraAt(r.shot,t,this.stage,ctx):this.camera(r.shot,t,T,ctx),ctx,beforeLens);
  }
  state(id:string,T:number){
    const p=this.absolute(id,T);
    return {pose:p,...differential(t=>{
      const a=this.absolute(id,t);
      return [a.x,a.y,a.z,a.scale_x,a.scale_y,a.rotation_deg];
    },T,T===this.roots.get(id)!.first?1:0)};
  }
  pose(it:Item,t:number,T:number,cam:CameraPose,ctx:EvalCtx,beforeLens=false):Pose{
    const {width:w,height:h}=this.stage;
    const p=animatePose(poseAt(it,t,ctx),it,t,cam,ctx,w,h);
    const r=this.roots.get(it.id);
    const e=r?.track,stack=this.stacks.get(it.id);
    if(!e&&!stack)return p;
    const shift=(a:Point,b:Point)=>{p.x+=a[0]-b[0];p.y+=a[1]-b[1];};
    const own=(which:Landmark)=>this.landmark(it.id,which,T,p);
    const quiet=this.quiet(T);
    if(e){
      // An opaque supporting surface yields luminance, never optical density.
      if(e.material!=="paper"||e.attention==="memory"||e.attention==="texture")p.opacity*=gain[e.attention];
      if(e.attach){
        const a=e.attach;
        const to=this.landmark(a.item_id,a.anchor,T,this.absolute(a.item_id,T,ctx,beforeLens));
        shift([to[0]+w*a.offset[0],to[1]+h*a.offset[1]],own(a.own));
      }
      if(e.path){
        const a=curve(e.path,T);
        p.scale_x*=a.scale;p.scale_y*=a.scale;p.rotation_deg+=a.rotation;p.z+=a.depth*w;
        shift([a.xy[0]*w,a.xy[1]*h],own("center"));
      }
      if(e.drift){
        const u=((quiet?.start_ms??T)-r!.first)*.001;
        p.x+=w*e.drift[0]*Math.sin(u*1.6);p.y+=h*e.drift[1]*Math.sin(u*1.37);
      }
      if(e.birth){
        const b=e.birth,c=this.events.get(b.cause)!;
        const elapsed=T-c.impact_ms;
        if(elapsed< -c.lead_ms||(quiet&&c.impact_ms>=quiet.start_ms))p.opacity=0;
        else{
          const lead=clamp(1+elapsed/Math.max(1,c.lead_ms),0,1);
          const fraction=clamp(elapsed/c.settle_ms,0,1);
          const scale=elapsed<0?lerp(b.from_scale,1+b.overshoot,lead**3)-b.from_scale*b.anticipate*Math.sin(Math.PI*lead):1+b.overshoot*(1-settle(fraction));
          p.scale_x*=scale;p.scale_y*=scale;
        }
      }
      if(e.release){
        const c=this.events.get(e.release.cause)!;
        const v=clamp((T-c.impact_ms)/(c.settle_ms+c.tail_ms),0,1)**3;
        p.x+=w*e.release.travel[0]*v;p.y+=h*e.release.travel[1]*v;p.z+=e.release.depth*w*v;
        if(v===1)p.opacity=0;
      }
      if(e.receive){
        const m=own("center"),f=this.impulse(T,[m[0]/w,m[1]/h]);
        p.x+=w*f.x*.026*e.receive;p.y+=h*f.y*.024*e.receive;
        p.rotation_deg+=f.x*3*e.receive;
      }
    }
    if(stack){
      const {stack:s,i}=stack,c=this.events.get(s.cause)!;
      const delay=s.stagger_ms??Math.round(c.settle_ms*.64);
      const dt=T-c.impact_ms+c.lead_ms-delay*i;
      if(dt<0||(quiet&&T-dt>=quiet.start_ms))p.opacity=0;
      const q=settle(clamp(dt/(c.settle_ms+c.lead_ms+c.tail_ms),0,1));
      const index=i-(s.items.length-1)/2;
      const pos=(j:number)=>s.from[j]*(1-q)**2+2*q*(1-q)*s.via[j]+q*q*(s.to[j]+s.fan[j]*index);
      p.rotation_deg+=s.spread_deg*(index*q-1+q);
      p.z+=w*(i*s.depth_step-.45*(1-q));
      shift([pos(0)*w,pos(1)*h],own("center"));
    }
    if(e?.carry){
      const a=e.carry,edge=r!.first;
      const u=a.release_ms?clamp((T-edge)/a.release_ms,0,1):0;
      if(u<1){
        const prev=(at:number)=>this.landmark(a.from,a.anchor,at,this.absolute(a.from,at,ctx,beforeLens));
        const at=prev(edge),vel=differential(prev,edge,-1).velocity;
        const target=own(a.anchor);
        const blend=u*u*(3-2*u);
        shift([0,1].map(i=>lerp(at[i]+vel[i]*(T-edge)*.001,target[i],blend)) as Point,target);
      }
    }
    return p;
  }
  lighting(it:Item,p:Pose,T:number,m:M4):FxScene|undefined{
    const e=this.roots.get(it.id)?.track;
    if(!e)return;
    const c=e.birth&&this.events.get(e.birth.cause);
    const age=c?(T-c.impact_ms)/(c.settle_ms+c.tail_ms):2;
    const active=age<1&&c&&T>=c.impact_ms-c.lead_ms&&!this.quiet(T);
    if(!active&&e.material==="emissive")return;
    const room=this.world?.room;
    const w=p.w??0,h=p.h??(it.type==="text"?it.size:0);
    const at=project(m,w*.5,h*.5);
    const foot=e.anchors?.receiving_plane;
    const contact=foot&&typeof foot[0]==="number"?project(m,w*foot[0],h*Number(foot[1])):undefined;
    return {type:"worldLight",key:"world:"+it.id,p:{},u:{
      origin:at,extent:[w*Math.abs(p.scale_x),h*Math.abs(p.scale_y)],contact:contact??[-1,-1],
      weight:e.material==="paper"&&e.attention==="support"?gain.support:1,
      age:active?Math.max(-1,age):2,light:room?.light??[-.5,-.7],
      tint:parseColor(room?.temperature??"#fff3df"),reflect:[ "emissive","paper","matte","skin" ].indexOf(e.material),
      accent:parseColor(e.birth?.accent??"#00000000"),bloom:e.birth?.bloom??0,
    }};
  }
}
