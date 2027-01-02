import {focus} from "./optical.js";
import {Relationships,overlaps,splitComponent} from "./relationships.js";
import {add,rat,ZERO,cmp,contains,decimal,frame,intersect,literal,max,min,mul,sub,tick,value,type Range,type Rat} from "./clock.js";
import {getNode,layout,address,type Address} from "./direct.js";
import {resolve,audioArtifact,pending} from "./anchors.js";
import {linear,mediaNode,visible,optical,type Optic,type Instant,type Channel,type Node,type Visual,type Style} from "./graph.js";
import {fail} from "./errors.js";
import {mapOccurrence,audioSpans,sourceAt,mapLinear,type Occurrence} from "./editorial.js";
import {curve,scalarSegment,validateEase,type Numeric,type Ease} from "./kinematics/curve.js";
import {sampleAt,streamRange,type Pair} from "./media/index.js";
import {HZ,validateAudio,type AudioSpan} from "./sound/index.js";
import {outline} from "./geometry.js";
import {bounds,type Layout} from "./ink/index.js";
import type {Project,Part} from "./project.js";
import {hash} from "./io.js";
import {indexDistributions} from "./distribution.js";

type ResolvedKey={at:Rat;value:Numeric};
export interface Driver {id:string;keys:ResolvedKey[];ease:Ease;target:Address;component?:number;color:boolean}
export interface Contribution {
  order:number; id:string; target:string; mode:NonNullable<Channel["mode"]>;
  value:Numeric; result:Numeric; component?:number; slot?:string; event?:string;
}
const effects=["shadow.blur","shadow.offset","shadow.color","grade.exposure","grade.saturation","grade.contrast","glow.strength","glow.spread"];
const angles=["yaw","tilt","rotation"];
export const animatable=(n:Node,part=false)=>{
  if(n.type==="distribute_collection")return n.rule==="orbit"?["phase","sweep","rx","ry","rz"]:
    n.rule==="ellipse"?["phase","sweep","rx","ry","tilt"]:[];
  if(n.type==="depth_blur")return ["gain","focus","limit"];
  if(n.type==="world_light")return ["color","power","reach","softness","ambient",n.pos?"pos":"direction"];
  if(n.type==="transition")return n.keep?["expand","mix","tint"]:[];
  if(n.type==="camera")return ["position","focal",...angles,"shutter"];
  const sound=["gain","pan"];
  if(n.type==="audio")return sound;
  if(!visible(n))return [];
  const keys=["position","scale","opacity","blur",...angles,...effects.filter(key=>key.startsWith("glow.")||!part)];
  if(!part&&(n.type==="text"||n.type==="shape"))keys.push("extrusion");
  if(!part)keys.push("z","grain","follow.offset");
  if(n.type==="text"||n.type==="shape")keys.push("fill","stroke","weight");
  if(n.type==="shape"){
    keys.push("trim");
    if(!n.size&&!["rect","rectangle","ellipse"].includes(n.geometry))keys.push("width");
  }
  if(!part&&n.type==="video")keys.push("lock.strength","lock.zoom","lock.anchor",...sound);
  return keys;
}
const paint=(key:string)=>["fill","stroke","shadow.color","tint","color"].includes(key);
export function easeOf(input:Channel["ease"]):Ease{
  if(!input)return "smooth";
  if(input==="hermite")return {call:"hermite",args:[0,0]};
  if(typeof input==="string")return input;
  if("hermite" in input)return {call:"hermite",args:input.hermite};
  return "spring" in input?{call:"spring",args:input.spring}:{call:"bezier",args:input.bezier};
}
function checkKey(n:Node,key:string,x:Channel["keys"][number]["value"],delta=false) {
  const bad=()=>fail("key_invalid","The key does not match the target property's shape or range.",{node:n.id,address:key,observed:x});
  if(typeof x==="object"&&!Array.isArray(x)){
    if(n.type!=="depth_blur"||key!=="focus"||!n.scene||delta)bad();
    return;
  }
  if(paint(key)){if(typeof x!=="string")bad();return}
  const dim=key==="position"&&n.type==="camera"||key==="pos"||key==="direction"?3:["position","follow.offset","lock.anchor","shadow.offset","trim"].includes(key)?2:1;
  if(key==="follow.offset"&&Array.isArray(x)&&x.length===3&&x.every(Number.isFinite))return;
  if(dim>1?(!Array.isArray(x)||x.length!==dim):(typeof x!=="number"&&!(key==="scale"&&Array.isArray(x)&&x.length===2)))bad();
  if(!(Array.isArray(x)?x:[x]).every(Number.isFinite))bad();
  if(delta)return;
  if(Array.isArray(x)&&key==="trim"&&(x[0]<0||x[0]>x[1]||x[1]>1))bad();
  if(Array.isArray(x)&&key==="scale"&&x.some(v=>v<=0))bad();
  if(typeof x==="number") {
    if((n.type==="depth_blur"&&key==="gain"||["power","ambient","limit","softness"].includes(key))&&x<0||
       ["focus","reach","width","scale","focal","glow.spread","lock.zoom"].includes(key)&&x<=0||
       ["rx","ry","rz","extrusion","blur","shadow.blur","weight","grade.contrast","grade.saturation","grain","glow.strength"].includes(key)&&x<0||
       ["mix","lock.strength","opacity"].includes(key)&&(x<0||x>1)||key==="shutter"&&(x<0||x>360)||key==="pan"&&Math.abs(x)>1)bad();
  }
}
function interpolate({keys,ease}:Driver,at:Rat):Numeric {
  const right=keys.findIndex(k=>cmp(k.at,at)>=0);
  if(right<0)return keys.at(-1)!.value;
  if(!right||!cmp(keys[right].at,at))return keys[right].value;
  const a=keys[right-1],b=keys[right];
  return curve(a.value,b.value,value(sub(at,a.at)),value(sub(b.at,a.at)),ease);
}
const replace=(n:Channel)=>(n.mode??"replace")==="replace";
function blend(base:Numeric,x:Numeric,mode:Channel["mode"]):Numeric {
  if(!mode||mode==="replace")return x;
  const apply=(a:number,b:number)=>mode==="add"?a+b:a*b;
  if(typeof base==="number")return typeof x==="number"?apply(base,x):x.map(v=>apply(base,v));
  if(typeof x!=="number"&&base.length!==x.length)fail("value_shape","Driver and base dimensions disagree.");
  return base.map((a,i)=>apply(a,typeof x==="number"?x:x[i]));
}
function combine(base:()=>Numeric,x:Numeric,mode:Channel["mode"],component?:number):Numeric {
  if(component==null)return !mode||mode==="replace"?x:blend(base(),x,mode);
  const v=base();
  if(typeof v==="number"||component>=v.length||typeof x!=="number")
    fail("value_shape","Choose a scalar expression for a vector component.");
  return v.map((a,i)=>i===component?blend(a,x,mode) as number:a);
}
type BoundChannel=Channel & {rank?:number};
export class Session {
  readonly list:Node[];
  readonly optics:Optic[];
  readonly children=new Map<string,Visual[]>();
  readonly parts=new Map<string,Part[]>();
  readonly writers=new Map<string,BoundChannel[]>();
  readonly relationships:Relationships;
  readonly distributions:ReturnType<typeof indexDistributions>;
  readonly cache=new Map<string,unknown>();
  private resolving=new Set<string>();
  constructor(readonly dir:string,readonly p:Project) {
    this.list=p.order.map(id=>getNode(p,id));
    this.optics=this.list.filter(optical);
    this.distributions=indexDistributions(p);
    const push=<T>(m:Map<string,T[]>,key:string,x:T)=>{if(!m.has(key))m.set(key,[]);m.get(key)!.push(x)};
    for(const item of this.list) {
      if(visible(item))push(this.children,item.parent??"",item);
      if(item.type==="motion")for(const n of this.channels(item)) {
        const {path,component}=splitComponent(n.target),a=address(p,path),target=getNode(p,a.owner);
        if(!animatable(target,!!a.part).includes(a.field))
          fail("driver_target","Unknown or non-animatable target.",{node:n.id,address:n.target});
        const source=a.part?.style??target;
        if(a.field.includes(".")&&!Object.hasOwn(source,a.field.split(".")[0]))
          fail("driver_target","Author the effect or attachment before driving it.",{node:n.id,address:n.target});
        const key=a.part?"@"+a.part.id:a.owner;
        if(replace(n)&&this.writers.get(key)?.some(w=>replace(w)&&overlaps(w.target,n.target)))fail("multiple_writers","Use at most one replacement per property.",{address:n.target});
        push(this.writers,key,n);
        const shape=(v:unknown)=>Array.isArray(v)?v.length:1;
        for(const k of n.keys) {
          if(component!=null){
            if(typeof k.value!=="number")fail("key_invalid","Use a scalar key for a component.",{node:n.id,address:n.target});
          }else checkKey(target,a.field,k.value,!replace(n));
          if(shape(k.value)!==shape(n.keys[0].value))fail("value_shape","Channel key dimensions must agree.",{node:n.id});
        }
        validateEase(easeOf(n.ease),paint(a.field)?4:shape(n.keys[0].value));
      }
    }
    for(const stack of this.writers.values())stack.sort((a,b)=>Number(replace(b))-Number(replace(a)));
    for(const part of Object.values(p.parts))push(this.parts,part.owner,part);
    this.relationships=new Relationships(this);
  }
  cached<T>(key:string,fn:()=>T):T {
    if(this.cache.has(key))return this.cache.get(key) as T;
    if(this.resolving.has(key))fail("dependency_cycle","Circular timing or placement dependency.",{address:key});
    this.resolving.add(key);
    try{const result=fn();this.cache.set(key,result);return result}
    finally{this.resolving.delete(key)}
  }
  time(t:Instant):Rat{return this.cached("time/"+JSON.stringify(t),()=>resolve(this,t))}
  event(id:string){
    return this.cached("event/"+id,()=>{
      const n=getNode(this.p,id);
      if(n.type!=="event")fail("event_required","Expected an event.",{node:id});
      const fps=this.p.format.fps,peak=literal(n.peak??ZERO,fps),release=literal(n.release??ZERO,fps);
      if(cmp(peak,ZERO)<0||cmp(peak,release)>0)
        fail("event_order","Event durations must satisfy 0 <= peak <= release.",{node:id,observed:{peak,release}});
      const start=this.time(n.at);
      return {start,peak:add(start,peak),release:add(start,release)};
    });
  }
  channels(n:Channel):BoundChannel[] {
    if(n.targets)return n.targets.map((target,rank)=>({...n,target,rank}));
    const {owner,field}=address(this.p,n.target),target=getNode(this.p,owner);
    if(target.type==="collection")
      return target.slots.map(({ref},rank)=>({...n,target:ref+"."+field,rank}));
    if(n.stagger!==undefined)fail("collection_required","Stagger takes a collection target.",{node:n.id});
    return [n];
  }
  window(id:string):Range {
    return this.cached("window/"+id,():Range=>{
      const n=getNode(this.p,id);
      if(mediaNode(n)){const o=this.occurrence(id);return [o.at,o.end]}
      if(n.type==="event"){const {start,release}=this.event(id);return [start,release]}
      if(!visible(n))fail("window_required","Only visible objects and audio have start and end times.",{node:id});
      const base=n.parent?this.window(n.parent):this.p.format.range;
      const view=n.type==="compose.video"?intersect(base,this.window(n.clip)):base;
      if(!view)fail("outside_project","The live view does not intersect the source.",{node:id});
      const start=n.at!==undefined?this.time(n.at):view[0], end=n.until!==undefined?this.time(n.until):view[1];
      if(cmp(start,end)>=0)fail("time_window","An object must end after its start.",{node:id,project:[start,end]});
      return [start,end];
    });
  }
  live(n:Visual):Range|undefined {
    const own=intersect(this.window(n.id),this.p.format.range);
    if(!own||!n.parent)return own;
    const parent=this.live(getNode(this.p,n.parent) as Visual);
    return parent&&intersect(own,parent);
  }
  occurrence(id:string):Occurrence {
    return this.cached("occ/"+id,()=>{
      const n=getNode(this.p,id);
      if(!mediaNode(n))fail("occurrence_required","Choose a video or audio occurrence.",{node:id});
      const asset=this.p.assets[n.asset];
      if(!asset)fail("asset_missing","Unregistered media.",{node:id,observed:n.asset});
      const stream=n.type==="video"?asset.video:asset.audio;
      if(!stream)fail("stream_missing","Missing requested media stream.",{node:id,observed:n.asset});
      const limit=streamRange(asset,stream),fps=this.p.format.fps;
      const source=n.src?n.src.map(t=>literal(t,fps)) as Range:limit;
      if(n.map&&(n.rate!=null||n.src))fail("map_conflict","A map replaces src and rate. Edit the map instead.",{node:id,address:id+".map"});
      const entries=n.map&&(Array.isArray(n.map)?{main:n.map}:n.map);
      // Named segment order comes from occurrence-local times, even after
      // canonical JSON serialization has sorted the object keys.
      const segments=entries&&Object.entries(entries).map(([id,part])=>({
        id,muted:!Array.isArray(part),
        knots:(Array.isArray(part)?part:part.knots).map(([t,s])=>({local:literal(t,fps),source:literal(s,fps)}))
      })).sort((a,b)=>cmp(a.knots[0].local,b.knots[0].local));
      const audio=n.audio!==false;
      if(n.audio&&!asset.audio)fail("stream_missing","Source has no audio.",{node:id});
      const parent=n.type==="video"&&n.parent?this.window(n.parent):this.p.format.range;
      const at=n.at===undefined?parent[0]:this.time(n.at),until=n.until===undefined?undefined:this.time(n.until);
      let sync:Rat|undefined;
      if(n.type==="audio"&&n.sync!==undefined){
        if(typeof n.sync==="string"||Array.isArray(n.sync))sync=literal(n.sync,fps);
        else {
          if(n.sync.clip!==n.asset||segments)fail("sync_range","Choose a source transient from this sound without a map.",{node:id});
          const key="transient:"+id,digest=this.p.bindings[key]?.[0];
          if(!digest)pending(key,id,source);
          const markers=audioArtifact(this,this.p.artifacts[digest]).transients;
          const m=markers[n.sync.transient-1];
          if(!m)fail("transient_missing","No such source onset.",{node:id,requestId:key},3);
          sync=rat(m.sample,HZ);
        }
      }
      return mapOccurrence({id,asset,source,limit,at,until,sync,segments,rate:decimal(String(n.rate??1)),audio});
    });
  }
  layout(id:string):Layout {
    return this.cached("layout/"+id,()=>{
      const n=getNode(this.p,id);
      if(n.type!=="text")fail("text_required","Select a text node.",{node:id});
      return layout(this.p,n);
    });
  }
  driver(n:BoundChannel):Driver {
    return this.cached("motion/"+n.id+"/"+n.target,()=>{
      const {path,component}=splitComponent(n.target),target=address(this.p,path),fps=this.p.format.fps;
      const event=n.event?this.event(n.event):undefined;
      const origin=event?.start??(n.at!==undefined?this.time(n.at):undefined);
      const delay=add(literal(n.offset??ZERO,fps),mul(literal(n.stagger??ZERO,fps),[n.rank??0,1]));
      const keys=n.keys.map(({at,from,value:x})=>{
        const phase=typeof at==="string"&&/^on_(peak|release)([+-].+)?$/.exec(at);
        let time:Rat;
        if(from!==undefined){
          const delta=sub(this.time(at),this.time(from));
          time=origin?add(origin,delta):delta;
        }else if(phase){
          if(!event)fail("event_required","Set the channel event to use a linked phase.",{node:n.id,observed:at});
          time=add(phase[1]==="peak"?event.peak:event.release,literal(phase[2]??ZERO,fps));
        }else time=origin?add(origin,literal(at,fps)):this.time(at);
        const instant=add(time,delay);
        if(typeof x==="object"&&!Array.isArray(x)){
          const lens=getNode(this.p,target.owner);
          if(lens.type!=="depth_blur"||!lens.scene)fail("depth_required","Focus keys need a scene.",{node:n.id});
          const scene=getNode(this.p,lens.scene);
          if(scene.type!=="reconstruct")fail("depth_required","Focus keys need a reconstruction.",{node:n.id});
          const [start,end]=intersect(this.window(scene.clip),this.p.format.range)??this.p.format.range;
          const t=max(start,min(instant,frame(tick(end,fps)-1,fps)));
          return {at:instant,value:focus(this.at(t),{...lens,focus:x},lens.scene)};
        }
        return {at:instant,value:typeof x==="string"?linear(x):x};
      });
      for(let i=1;i<keys.length;i++)if(cmp(keys[i-1].at,keys[i].at)>=0)
        fail("key_order","Key times must increase after resolving anchors.",{node:n.id,observed:keys.slice(i-1,i+1).map((key,j)=>({...key,id:n.keys[i+j-1].id??i+j-1}))});
      return {id:n.id,keys,target,ease:easeOf(n.ease),component,color:paint(target.field)};
    });
  }
  base(n:Node,field:string,part?:Part):Numeric {
    const [key,sub]=field.split("."),source=(part?.style??n) as Record<string,unknown>;
    const item=source[key],v=sub?(item as Record<string,unknown>)?.[sub]:item;
    if(typeof v==="number"||Array.isArray(v))return v;
    if(typeof v==="string"&&paint(field))return linear(v);
    if(paint(field)){
      if(v)fail("value_shape","Layer colors over a solid base.",{node:n.id,address:field});
      return linear(field==="fill"||field==="tint"?"#ffffff":"#000000");
    }
    if(field==="position"){
      if(n.type==="camera")return [0,0,0];
      if(visible(n)&&!part&&!n.follow&&!n.pin&&!n.at_depth&&!this.distributions.has(n.id)){
        let size:Pair|undefined;
        for(let item:Node=n;visible(item);){
          if(item.camera||item.at_depth||item.depth_occlusion)return [0,0];
          if(!item.parent)break;
          item=getNode(this.p,item.parent);
          if(item.type==="group"){size??=item.size;if(item.mode==="plate")break}
        }
        const [w,h]=size??this.p.format.size;
        return [w/2,h/2];
      }
      return [0,0];
    }
    if(field==="follow.offset")return visible(n)&&n.follow?.scene?[0,0,0]:[0,0];
    if(field==="trim")return [0,1];
    if(field==="width"&&n.type==="shape")return this.cached("width/"+n.id,()=>bounds(outline(this.at(this.p.format.range[0]),n)).width);
    if(field==="sweep")return 360;
    if(field==="focal")return this.p.format.size[0];
    if(["opacity","scale","lock.zoom","lock.strength","grade.contrast","grade.saturation"].includes(field))return 1;
    return 0;
  }
  private control(id:string,k:"gain"|"pan",initial:number) {
    const writers=this.writers.get(id)?.filter(w=>w.target===id+"."+k);
    if(!writers?.length)return initial;
    return this.cached("control/"+id+"/"+k,()=>{
      const controls=writers.map(w=>{
        const d=this.driver(w);
        const keys=d.keys.map(x=>({at:value(mul(x.at,[HZ,1])),value:x.value as number}));
        const last=keys[keys.length-1];
        const segments=keys.slice(1).map((b,i)=>{
          const a=keys[i];
          return scalarSegment(a.value,b.value,(b.at-a.at)/HZ,d.ease);
        });
        let i=0;
        return (sample:number)=>{
          // Reuse the current segment during playback. Range renders and join
          // checks can seek in either direction without accumulating time drift.
          if(sample<=keys[0].at)return keys[0].value;
          if(sample>=last.at)return last.value;
          while(sample>keys[i+1].at)i++;
          while(sample<keys[i].at)i--;
          return segments[i]((sample-keys[i].at)/HZ);
        };
      });
      return (sample:number)=>{
        let v=initial;
        for(let i=0;i<controls.length;i++){
          const x=controls[i](sample),mode=writers[i].mode;
          v=mode==="add"?v+x:mode==="multiply"?v*x:x;
        }
        return v;
      };
    });
  }
  spans():AudioSpan[] {
    const spans:AudioSpan[]=[];
    for(const n of this.list)if(mediaNode(n)) {
      const occ=this.occurrence(n.id);
      if(!occ.audio)continue;
      const fade=n.fade?.map(t=>tick(literal(t,this.p.format.fps))) as Pair|undefined;
      // A video inside a plate contributes synchronized audio only while its
      // ancestors are live. Clip in rational time before either sample rounding.
      let play=occ;
      if(n.type==="video"&&n.parent) {
        const window=this.live(n);
        if(!window)continue;
        play={...occ,pieces:occ.pieces.flatMap(piece=>{
          const out=intersect(piece.out,window);
          return out?[{...piece,out,source:out.map(t=>mapLinear(t,piece.out,piece.source)) as Range}]:[];
        })};
      }
      spans.push(...audioSpans(play,{gain:this.control(n.id,"gain",n.gain??0),pan:this.control(n.id,"pan",n.pan??0),
        duck:n.duck,reduction:n.reduction,fade}));
    }
    validateAudio(spans);
    return spans;
  }
  soundKey(range:Range) {
    const spans=this.spans().map(({path,...span})=>span);
    const channels=this.list.filter(n=>n.type==="motion"&&/\.(gain|pan)$/.test(n.target)&&mediaNode(getNode(this.p,n.target.split(".")[0]))) as Channel[];
    return hash({spans,channels:channels.map(n=>[n.target,this.driver(n).keys,n.ease,n.mode]),bases:this.list.filter(mediaNode).map(n=>[n.gain,n.pan]),range});
  }
  at(t:Rat){return new Evaluation(this,t)}
}
export class Evaluation {
  private cache=new Map<string,unknown>();
  private active=new Set<string>();
  constructor(readonly session:Session,readonly t:Rat,private samples=new Map<string,Evaluation>()){}
  // A whole evaluation shares its time samples, including nested reads.
  sample(t:Rat){
    const key=t.join("/");
    let frame=this.samples.get(key);
    if(!frame){
      if(this.samples.size>=2048)fail("expression_limit","Too many distinct nested sample times.",{project:t});
      frame=new Evaluation(this.session,t,this.samples);
      this.samples.set(key,frame);
    }
    return frame;
  }
  get p(){return this.session.p}
  get format(){return this.p.format}
  memo<T>(key:string,fn:()=>T):T{
    if(this.cache.has(key))return this.cache.get(key) as T;
    if(this.active.has(key))fail("dependency_cycle","Circular frame dependency.",{observed:[...this.active,key]});
    this.active.add(key);
    try {const v=fn();this.cache.set(key,v);return v}finally{this.active.delete(key)}
  }
  property(n:Node,field:string,part?:Part,trace?:Contribution[]):Numeric {
    const key=part?"@"+part.id:n.id,s=this.session;
    return this.memo("property/"+key+"."+field,()=>{
      let result:Numeric|undefined;
      const base=()=>result??(n.type==="depth_blur"&&field==="focus"
        ?focus(this,n,(n.scene??n.camera)!):s.base(n,field,part));
      const stack=s.relationships.bindings.get(key+"."+field)??[];
      const motions=s.writers.get(key)?.filter(w=>s.driver(w).target.field===field)??[];
      for(const replacePhase of [true,false]){
        for(const w of motions)if(replace(w)===replacePhase){
          const d=s.driver(w),x=interpolate(d,this.t);
          result=combine(base,x,w.mode,d.component);
          trace?.push({order:trace.length,id:w.id,target:w.target,event:w.event,component:d.component,mode:w.mode??"replace",value:x,result});
        }
        for(const {relation,slot,component} of stack){
          if(((relation.mode??"replace")==="replace")!==replacePhase)continue;
          const x=s.relationships.run(this,relation.id,slot);
          result=combine(base,x,relation.mode,component);
          trace?.push({order:trace.length,id:relation.id,target:relation.target,component,slot:slot.key,
            mode:relation.mode??"replace",value:x,result});
        }
      }
      const v=field==="opacity"?Math.min(1,Math.max(0,base() as number)):base();
      if(!paint(field))checkKey(n,field,v as number);
      return v;
    });
  }
  private values<T extends Node|Style>(input:T,n:Node,part?:Part):T {
    const key=part?"@"+part.id:n.id,s=this.session,writers=s.writers.get(key),targets=s.relationships.targets.get(key);
    if(!writers&&!targets)return input;
    const fields=new Set(targets);
    for(const w of writers??[])fields.add(s.driver(w).target.field);
    const out={...input} as Record<string,unknown>;
    for(const path of fields){
      const [field,subfield]=path.split("."),x=this.property(n,path,part);
      const v=paint(path)?{linear:x}:x;
      if(subfield)out[field]={...out[field] as object,[subfield]:v};
      else out[field]=v;
    }
    return out as T;
  }
  node(id:string){return this.memo("node/"+id,()=>{const n=getNode(this.p,id);return this.values(n,n)})}
  visual(id:string) {
    const n=this.node(id);
    if(!visible(n))fail("picture_required","Choose a picture object.",{node:id});
    return n;
  }
  style(part:Part){return this.memo("part/"+part.id,()=>this.values(part.style,getNode(this.p,part.owner),part))}
  source(id:string){
    const o=this.session.occurrence(id);
    return sampleAt(this.session.dir,o.asset,sourceAt(o,this.t).source);
  }
  activeAt(id:string) {
    const n=this.node(id),range=visible(n)?this.session.live(n):this.session.window(id);
    return !!range&&contains(range,this.t);
  }
}
