import {add,ZERO,cmp,contains,decimal,intersect,literal,mul,sub,tick,value,type Range,type Rat} from "./clock.js";
import {getNode,layout,address,type Address} from "./direct.js";
import {resolve} from "./anchors.js";
import {linear,mediaNode,visible,type Instant,type Channel,type Node,type Visual,type Style} from "./graph.js";
import {fail} from "./errors.js";
import {mapOccurrence,audioSpans,sourceAt,mapLinear,type Occurrence} from "./editorial.js";
import {curve,scalarSegment,validateEase,type Numeric,type Ease} from "./kinematics/curve.js";
import {sampleAt,streamRange,type Pair} from "./media/index.js";
import {HZ,validateAudio,type AudioSpan} from "./sound/index.js";
import type {Layout} from "./ink/index.js";
import type {Project,Part} from "./project.js";
import {hash} from "./io.js";
import {indexDistributions} from "./distribution.js";

type ResolvedKey={at:Rat;value:Numeric};
export interface Driver {id:string;keys:ResolvedKey[];ease:Ease;target:Address;color:boolean}
const effects=["shadow.blur","shadow.offset","shadow.color","grade.exposure","grade.saturation","grade.contrast","glow.strength","glow.spread"];
const angles=["yaw","tilt","rotation"];
export const animatable=(n:Node,part=false)=>{
  if(n.type==="distribute_collection")return n.rule==="orbit"?["phase","sweep","rx","ry","rz"]:
    n.rule==="ellipse"?["phase","sweep","rx","ry","tilt"]:[];
  if(n.type==="camera")return ["position","focal",...angles,"shutter"];
  const sound=["gain","pan"];
  if(n.type==="audio")return sound;
  if(!visible(n))return [];
  const keys=["position","scale","opacity","blur",...angles,...effects.filter(key=>key.startsWith("glow.")||!part)];
  if(!part)keys.push("z","grain","follow.offset");
  if(n.type==="text"||n.type==="shape")keys.push("fill","stroke","weight");
  if(!part&&n.type==="video")keys.push("lock.zoom","lock.anchor",...sound);
  return keys;
}
const paint=(key:string)=>["fill","stroke","shadow.color"].includes(key);
export function easeOf(input:Channel["ease"]):Ease{
  if(!input)return "smooth";
  if(typeof input==="string")return input;
  return "spring" in input?{call:"spring",args:input.spring}:{call:"bezier",args:input.bezier};
}
function checkKey(n:Node,key:string,x:Channel["keys"][number]["value"]) {
  const bad=()=>fail("key_invalid","The key does not match the target property's shape or range.",{node:n.id,address:key,observed:x});
  if(paint(key)){if(typeof x!=="string")bad();return}
  const dim=key==="position"&&n.type==="camera"?3:["position","follow.offset","lock.anchor","shadow.offset"].includes(key)?2:1;
  if(dim>1?(!Array.isArray(x)||x.length!==dim):(typeof x!=="number"&&!(key==="scale"&&Array.isArray(x)&&x.length===2)))bad();
  if(Array.isArray(x)&&key==="scale"&&x.some(v=>v<=0))bad();
  if(typeof x==="number") {
    if(["scale","focal","glow.spread","lock.zoom"].includes(key)&&x<=0||
       ["rx","ry","rz","blur","shadow.blur","weight","grade.contrast","grade.saturation","grain","glow.strength"].includes(key)&&x<0||
       key==="opacity"&&(x<0||x>1)||key==="shutter"&&(x<0||x>360)||key==="pan"&&Math.abs(x)>1)bad();
  }
}
function interpolate({keys,ease}:Driver,at:Rat):Numeric {
  const right=keys.findIndex(k=>cmp(k.at,at)>=0);
  if(right<0)return keys.at(-1)!.value;
  if(!right||!cmp(keys[right].at,at))return keys[right].value;
  const a=keys[right-1],b=keys[right];
  return curve(a.value,b.value,value(sub(at,a.at)),value(sub(b.at,a.at)),ease);
}
type BoundChannel=Channel & {rank?:number};
export class Session {
  readonly list:Node[];
  readonly children=new Map<string,Visual[]>();
  readonly parts=new Map<string,Part[]>();
  readonly writers=new Map<string,BoundChannel[]>();
  readonly distributions:ReturnType<typeof indexDistributions>;
  readonly cache=new Map<string,unknown>();
  private resolving=new Set<string>();
  constructor(readonly dir:string,readonly p:Project) {
    this.list=p.order.map(id=>getNode(p,id));
    this.distributions=indexDistributions(p);
    const push=<T>(m:Map<string,T[]>,key:string,x:T)=>{if(!m.has(key))m.set(key,[]);m.get(key)!.push(x)};
    for(const item of this.list) {
      if(visible(item))push(this.children,item.parent??"",item);
      if(item.type==="motion")for(const n of this.channels(item)) {
        const a=address(p,n.target),target=getNode(p,a.owner);
        if(!animatable(target,!!a.part).includes(a.field))
          fail("driver_target","Unknown or non-animatable target.",{node:n.id,address:n.target});
        const source=a.part?.style??target;
        if(a.field.includes(".")&&!Object.hasOwn(source,a.field.split(".")[0]))
          fail("driver_target","Author the effect or attachment before driving it.",{node:n.id,address:n.target});
        const key=a.part?"@"+a.part.id:a.owner;
        if((this.writers.get(key)??[]).some(w=>w.target===n.target))fail("multiple_writers","Use one channel per property.",{address:n.target});
        push(this.writers,key,n);
        const shape=(v:unknown)=>Array.isArray(v)?v.length:1;
        for(const k of n.keys) {
          checkKey(target,a.field,k.value);
          if(shape(k.value)!==shape(n.keys[0].value))fail("value_shape","Channel key dimensions must agree.",{node:n.id});
        }
        validateEase(easeOf(n.ease),paint(a.field)?4:shape(n.keys[0].value));
      }
    }
    for(const part of Object.values(p.parts))push(this.parts,part.owner,part);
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
      const start=n.at!==undefined?this.time(n.at):base[0], end=n.until!==undefined?this.time(n.until):base[1];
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
      const audio=n.type==="audio"||(n.audio??!!asset.audio);
      if(audio&&!asset.audio)fail("stream_missing","Source has no audio.",{node:id});
      const parent=n.type==="video"&&n.parent?this.window(n.parent):this.p.format.range;
      const at=n.at===undefined?parent[0]:this.time(n.at),until=n.until===undefined?undefined:this.time(n.until);
      return mapOccurrence({id,asset,source,limit,at,until,rate:decimal(String(n.rate??1)),audio});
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
      const target=address(this.p,n.target),fps=this.p.format.fps;
      const event=n.event?this.event(n.event):undefined;
      const origin=event?.start??(n.at!==undefined?this.time(n.at):undefined);
      const delay=add(literal(n.offset??ZERO,fps),mul(literal(n.stagger??ZERO,fps),[n.rank??0,1]));
      const keys=n.keys.map(({at,value:x})=>{
        const phase=typeof at==="string"&&/^on_(peak|release)([+-].+)?$/.exec(at);
        let time:Rat;
        if(phase){
          if(!event)fail("event_required","Set the channel event to use a linked phase.",{node:n.id,observed:at});
          time=add(phase[1]==="peak"?event.peak:event.release,literal(phase[2]??ZERO,fps));
        }else time=origin?add(origin,literal(at,fps)):this.time(at);
        return {at:add(time,delay),value:typeof x==="string"?linear(x):x};
      });
      for(let i=1;i<keys.length;i++)if(cmp(keys[i-1].at,keys[i].at)>=0)
        fail("key_order","Key times must increase after resolving anchors.",{node:n.id,observed:keys.slice(i-1,i+1).map((key,j)=>({...key,id:n.keys[i+j-1].id??i+j-1}))});
      return {id:n.id,keys,target,ease:easeOf(n.ease),color:paint(target.field)};
    });
  }
  values<T extends Node|Style>(input:T,t:Rat,key:string):T {
    const writers=this.writers.get(key);
    if(!writers)return input;
    const out={...input} as Record<string,unknown>;
    for(const w of writers) {
      const d=this.driver(w),[field,subfield]=d.target.field.split(".");
      let v:unknown=interpolate(d,t);
      if(d.color)v={linear:v};
      if(field==="opacity")v=Math.min(1,Math.max(0,v as number));
      if(!d.color)checkKey(getNode(this.p,d.target.owner),d.target.field,v as number);
      if(subfield)out[field]={...out[field] as object,[subfield]:v};
      else out[field]=v;
    }
    return out as T;
  }
  private control(id:string,k:"gain"|"pan",initial:number) {
    const w=this.writers.get(id)?.find(w=>w.target===id+"."+k);
    if(!w)return initial;
    return this.cached("control/"+w.id,()=>{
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
    const channels=this.list.filter(n=>n.type==="motion"&&/\.(gain|pan)$/.test(n.target)) as Channel[];
    return hash({spans,channels:channels.map(n=>[n.target,this.driver(n).keys,n.ease]),range});
  }
  at(t:Rat){return new Evaluation(this,t)}
}
export class Evaluation {
  private cache=new Map<string,unknown>();
  private active=new Set<string>();
  constructor(readonly session:Session,readonly t:Rat){}
  get p(){return this.session.p}
  get format(){return this.p.format}
  memo<T>(key:string,fn:()=>T):T{
    if(this.cache.has(key))return this.cache.get(key) as T;
    if(this.active.has(key))fail("dependency_cycle","Circular frame dependency.",{observed:[...this.active,key]});
    this.active.add(key);
    try {const v=fn();this.cache.set(key,v);return v}finally{this.active.delete(key)}
  }
  node(id:string){return this.memo("node/"+id,()=>this.session.values(getNode(this.p,id),this.t,id))}
  visual(id:string) {
    const n=this.node(id);
    if(!visible(n))fail("picture_required","Choose a picture object.",{node:id});
    return n;
  }
  style(part:Part){return this.memo("part/"+part.id,()=>this.session.values(part.style,this.t,"@"+part.id))}
  source(id:string){
    const o=this.session.occurrence(id);
    return sampleAt(this.session.dir,o.asset,sourceAt(o,this.t).source);
  }
  activeAt(id:string) {
    const n=this.node(id),range=visible(n)?this.session.live(n):this.session.window(id);
    return !!range&&contains(range,this.t);
  }
}
