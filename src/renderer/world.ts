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
  readonly lens;
  private handoffs=new Map<string,{position:number[];velocity:number[];acceleration:number[]}>();
  constructor(readonly p:Project){
    this.stage=p.stage;
    const w=this.world=p.world;
    const tracks=new Map(w?.tracks.map(t=>[t.item_id,t]));
    // A rest is a flat segment of the lens curve. Resume from the held value,
    // never jump to where an invisible move would have taken the camera.
    let lens=w?.camera;
    if(w&&lens)for(const q of [...w.quiet].sort((a,b)=>a.start_ms-b.start_ms)){
      const {xy,scale,rotation,depth}=curve(lens,q.start_ms);
      const still={xy,scale,rotation,depth,tangent:[0,0] as Point};
      lens=[...lens.filter(k=>k.at_ms<q.start_ms),{...still,at_ms:q.start_ms},
        {...still,at_ms:q.end_ms},...lens.filter(k=>k.at_ms>q.end_ms)];
    }
    this.lens=lens;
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
    if(!this.world||shot.items.some(it=>!this.roots.has(it.id)))return shot.items;
    const quiet=this.quiet(time);
    const out:Item[]=[];
    const instant=Math.round(time);
    const include=(r:Root)=>{
      if(r.track&&(instant<r.first||instant>=r.last))return;
      if(quiet&&r.first>=quiet.start_ms&&gain[r.track?.attention??"primary"]>=.8&&
        r.item.plane!=="subject"&&(r.item.type!=="video"||r.item.plane==="front"||r.item.plane==="hud"))return;
      out.push(r.item);
    };
    // Binding an item must not change the painter's order.
    for(const it of shot.items)include(this.roots.get(it.id)!);
    for(const r of this.roots.values())if(r.track&&r.shot.items!==shot.items)include(r);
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
    const rest=hold?.start_ms??T;
    if(this.lens){
      const a=curve(this.lens,rest);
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
    const [x,y]=this.mark(id,which,T);
    const w=p.w??0,h=p.h??0;
    return project(localMatrix(p,w,h),x*w,y*h);
  }
  mark(id:string,which:Landmark,T:number){
    const v=this.roots.get(id)?.track?.anchors?.[which];
    let mark=home[which];
    if(v)mark=typeof v[0]==="number"?v as Point:curve((v as {at_ms:number,xy:Point}[]).map(k=>({...k,scale:1,depth:0,rotation:0})),T).xy;
    return mark;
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
    // Positions have one source: the stage, a landmark or a flying stack.
    // Paths then displace that source. Birth, impact, drift and release are
    // local contributions, so a later constraint cannot erase an exit.
    const point=(a:World["stacks"][number]["to"]):Point=>{
      if(Array.isArray(a))return [a[0]*w,a[1]*h];
      const to=this.landmark(a.item_id,a.anchor,T,this.absolute(a.item_id,T,ctx,beforeLens));
      return [to[0]+w*a.offset[0],to[1]+h*a.offset[1]];
    };
    let destination=e?.attach&&point(e.attach);
    const pin=e?.attach&&!Array.isArray(e.attach)?e.attach.own:"center";
    if(stack){
      const {stack:s,i}=stack,c=this.events.get(s.cause)!;
      const start=c.impact_ms-c.lead_ms+(s.stagger_ms??Math.round(c.settle_ms*.64))*i;
      if(T<start||(quiet&&start>=quiet.start_ms))p.opacity=0;
      const q=settle((T-start)/(c.settle_ms+c.lead_ms+c.tail_ms));
      const index=i-(s.items.length-1)/2,end=point(s.to);
      const pos=(j:number,n:number)=>(s.from[j]*(1-q)**2+2*q*(1-q)*s.via[j]+q*q*s.fan[j]*index)*n+q*q*end[j];
      p.rotation_deg+=s.spread_deg*(index*q-1+q);
      p.z+=w*(i*s.depth_step-.45*(1-q));
      destination=[pos(0,w),pos(1,h)];
    }
    if(e?.path){
      const a=curve(e.path,T);
      p.scale_x*=a.scale;p.scale_y*=a.scale;p.rotation_deg+=a.rotation;p.z+=a.depth*w;
      destination=[(destination?.[0]??0)+a.xy[0]*w,(destination?.[1]??0)+a.xy[1]*h];
    }
    if(e){
      if(e.attention==="texture"||e.attention==="memory")p.opacity*=gain[e.attention];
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
    }
    if(destination)shift(destination,own(pin));
    if(e){
      if(e.drift){
        let elapsed=T-r!.first;
        for(const q of this.world!.quiet)elapsed-=Math.max(0,Math.min(T,q.end_ms)-Math.max(r!.first,q.start_ms));
        p.x+=w*e.drift[0]*Math.sin(elapsed*.0016);p.y+=h*e.drift[1]*Math.sin(elapsed*.00137);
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
    if(e?.carry){
      const a=e.carry,edge=r!.first;
      const u=a.release_ms?clamp((T-edge)/a.release_ms,0,1):0;
      if(u<1){
        // Match the outgoing landmark and all rigid channels, not just x/y.
        // A quintic blend has zero first and second derivatives at both ends.
        const key=it.id+(beforeLens?"/lens":"/stage");
        let entry=this.handoffs.get(key);
        if(!entry){
          const sample=(at:number)=>{
            const b=this.absolute(a.from,at,ctx,beforeLens);
            return [...this.landmark(a.from,a.anchor,at,b),b.z,b.scale_x,b.scale_y,b.rotation_deg,b.rotation_x_deg,b.rotation_y_deg];
          };
          entry={position:sample(edge),...differential(sample,edge,-1)};
          this.handoffs.set(key,entry);
        }
        const dt=(T-edge)*.001,blend=u**3*(10-15*u+6*u*u);
        const join=(i:number,goal:number)=>lerp(entry.position[i]+dt*(entry.velocity[i]+
          (a.release_ms ? .5*dt*entry.acceleration[i]*(1-u)**2:0)),goal,blend);
        p.z=join(2,p.z);p.scale_x=join(3,p.scale_x);p.scale_y=join(4,p.scale_y);
        p.rotation_deg=join(5,p.rotation_deg);p.rotation_x_deg=join(6,p.rotation_x_deg);p.rotation_y_deg=join(7,p.rotation_y_deg);
        const target=own(a.anchor);
        shift([join(0,target[0]),join(1,target[1])],target);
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
    if(!active&&e.material==="emissive"&&e.attention!=="support")return;
    const room=this.world?.room;
    const w=p.w??0,h=p.h??(it.type==="text"?it.size:0);
    const at=project(m,w*.5,h*.5);
    const foot=e.anchors?.receiving_plane&&this.mark(it.id,"receiving_plane",T);
    const contact=foot&&project(m,w*foot[0],h*foot[1]);
    const span=(x:number,y:number)=>{const [a,b]=project(m,x,y);return Math.hypot(a-at[0],b-at[1])*2;};
    return {type:"worldLight",key:"world:"+it.id,p:{},u:{
      origin:at,extent:[span(w,h*.5),span(w*.5,h)],contact:contact??[-1,-1],
      weight:e.attention==="support"?gain.support:1,
      age:active?Math.max(-1,age):2,light:room?.light??[-.5,-.7],
      tint:parseColor(room?.temperature??"#fff3df"),reflect:[ "emissive","paper","matte","skin" ].indexOf(e.material),
      accent:parseColor(e.birth?.accent??"#00000000"),bloom:e.birth?.bloom??0,
    }};
  }
}
