import {type Project,type Node} from "./project.js";
import {type Evaluation,Session} from "./evaluation.js";
import {Geometry,magnification,type Piece} from "./geometry.js";
import {direct} from "./addresses.js";
import {obj,addrKey,type Expr} from "./language.js";
import {bounds,mesh,type MeshOptions,type Outline,type Box,type Point} from "./ink/index.js";
import {type Layer,type Scene,type Draw,type Mesh,type Paint,type Filter,type FramePlan,type Exposure} from "./renderer/plan.js";
import {type Pair,type SampleRef,sampleAt} from "./media/index.js";
import {checkAbort,fail} from "./errors.js";
import {contains,cmp,add,sub,mul,div,max,min,rat,tick,frame,value,type Rat,type Range} from "./clock.js";
import {cuts} from "./editorial.js";
import {type Datum,handle,linear,num,vec,str,nonnegative,isRecord,type Handle} from "./values.js";
import {type RGBA} from "./color.js";
import {hash,sha} from "./io.js";
import {chain,mul as matmul,translate,scale,project,point4,type M4} from "./renderer/mat.js";
import {observation} from "./observations.js";

const WHITE:RGBA=[1,1,1,1];
export function sessionFor(dir:string,p:Project){
  const session=new Session(dir,p);
  new Geometry(session);
  return session.init();
}
export function layoutResolver(dir:string){
  return (p:Project)=>{
    const session=new Session(dir,p);
    new Geometry(session);const e=session.base();
    return (id:string)=>e.layout(id);
  };
}
function coverage(v:Datum){
  if(!isRecord(v)||!("coverage" in v))fail("coverage_required","Supply a live .coverage output.",{observed:v});
  return handle(v.coverage);
}
function solid(x:RGBA):Paint{return {top:x,bottom:x}}
export interface FrameBundle {
  plan:FramePlan;meshes:Map<string,Mesh>;
}
export const picturePlans=(session:Session)=>new Picture(session);
const meshIDs=new WeakMap<Mesh,string>();
const identity=(m:Mesh)=>{
  let id=meshIDs.get(m);
  if(!id){id=hash([sha(m.positions),sha(m.normals)]);meshIDs.set(m,id)}
  return id;
};
export class Picture {
  private meshes=new Map<string,Mesh>();
  private sources=new Map<string,SampleRef>();
  private geometry:Geometry;
  private transitions=new Map<string,Node>();
  private transitionEnds=new Set<string>();
  private continuous?:Rat[];
  private renderSize:Pair;
  constructor(readonly session:Session){
    this.geometry=session.geometry as Geometry;
    this.renderSize=session.p.format.size;
    for(const n of session.of("transition")){
      const a=direct(n.p.a),b=direct(n.p.b);
      if(!a||!b||a===b)fail("transition_slot","Choose two different siblings.",{node:n.id});
      if(this.transitions.has(a)||this.transitions.has(b)||this.transitionEnds.has(a)||this.transitionEnds.has(b))
        fail("transition_consumer","Each picture slot can belong to one transition.",{node:n.id});
      this.transitions.set(a,n);this.transitionEnds.add(b);
    }
  }
  private put(ref:SampleRef){
    this.sources.set(ref.key,ref);return ref.key;
  }
  private paint(e:Evaluation,v:Datum):Paint{
    if(isRecord(v)&&"gradient" in v){
      const [top,bottom]=v.gradient as [RGBA,RGBA];return {top,bottom};
    }
    if(isRecord(v)&&"picture" in v){
      const id=str(v.picture),image=this.put(e.source(id)),fit=this.geometry.fit(e,id);
      return {...solid(WHITE),image,uv:fit.uv,screen:true};
    }
    return solid(linear(v));
  }
  private filters(e:Evaluation,n:Node,part:string|null=null):Filter[]{
    const result:Filter[]=[];
    const add=(kind:"blur"|"glow",v:number)=>{
      if(!nonnegative(v,n.id+"."+kind))return;
      if(kind==="blur")result.push({op:"blur",sigma:v});
      else result.push({op:"glow",strength:v,sigma:nonnegative(e.number(n.id,"spread",part),n.id+".spread")});
    };
    add("blur",e.number(n.id,"blur",part));add("glow",e.number(n.id,"glow",part));
    if(!part)for(const effect of this.session.relations(n.id,"effects")){
      const id=effect.id,type=str(e.prop(id,"type")),read=(k:string)=>e.prop(id,k),x=(k:string)=>num(read(k));
      if(type==="mask")result.push({op:"mask",source:this.object(e,coverage(read("source")),true),invert:read("invert")===true});
      else if(type==="grade")result.push({op:"grade",exposure:x("exposure"),contrast:x("contrast"),saturation:x("saturation")});
      else if(type==="shadow")result.push({op:"shadow",sigma:nonnegative(x("blur"),"blur"),offset:vec(read("offset"),2) as Pair,color:linear(read("color"))});
      else if(type==="grain")result.push({op:"grain",rms:nonnegative(x("rms"),"rms"),seed:x("seed")});
      else fail("effect_unknown","Unknown effect.",{node:id,observed:type});
    }
    return result;
  }
  private effective(e:Evaluation,n:Node,p:Piece,k:string):Datum{
    for(const part of p.parts.slice().reverse())if(e.project.parts[part].p[k]!==undefined||this.session.writers.has(addrKey([n.id,part,k])))
      return e.prop(n.id,k,part);
    if(k==="fill"&&p.fill)return p.fill;
    return e.prop(n.id,k);
  }
  private primitive(e:Evaluation,n:Node,p:Piece,mask:boolean,media?:Paint,plate?:Scene):Layer[]{
    const {id}=n;
    const isText=n.op==="compose.text";
    const ink=isText||n.op==="compose.shape";
    const weight=ink?nonnegative(num(this.effective(e,n,p,"weight")),id+".weight"):0;
    const projected=magnification(p.matrix,p.box)*this.renderSize[0]/e.format.size[0];
    const extrusion=ink?nonnegative(e.number(id,"extrusion"),id+".extrusion"):0;
    const draws:Layer[]=[];
    const build=(paint:Paint,stroke=false)=>{
      if(!mask&&!paint.image&&paint.top[3]===0&&paint.bottom[3]===0)return;
      const opts:MeshOptions={scale:projected,extrusion};
      if(stroke){
        opts.weight=weight;
        if(n.op==="compose.shape"){
          opts.trim=vec(e.prop(id,"trim"),2) as Pair;
          if(n.p.cap)opts.cap=str(e.prop(id,"cap")) as MeshOptions["cap"];
          if(n.p.join)opts.join=str(e.prop(id,"join")) as MeshOptions["join"];
        }
      }
      const m=mesh(p.outline,opts);
      if(!m.vertexCount)return;
      const key=identity(m);this.meshes.set(key,m);
      const b=p.box;
      const draw:Draw={op:"draw",id,part:p.parts.at(-1),mesh:key,matrix:p.matrix,depth:e.spatial(id),opacity:1,paint,
        bounds:[b.left,b.top,b.width||1,b.height||1],plate};
      draws.push(draw);
    };
    if(weight)build(mask?solid(WHITE):this.paint(e,this.effective(e,n,p,"stroke")),true);
    build(mask?solid(WHITE):media??this.paint(e,this.effective(e,n,p,"fill")));
    return draws;
  }
  private pieces(e:Evaluation,n:Node,h:Handle,mask:boolean):Layer[]{
    let media:Paint|undefined,plate:Scene|undefined;
    if(n.op==="group"){
      const size=vec(e.prop(n.id,"size"),2) as Pair;
      if(size.some(d=>d<=0||!Number.isSafeInteger(d)))fail("plate_size","A plate needs a positive integer pixel size.",{node:n.id});
      plate={size,layers:this.children(e,n.id)};
      media=solid(WHITE);
    }else if(["footage","compose.video","compose.image"].includes(n.op)){
      const fit=this.geometry.fit(e,n.id);
      const image=mask?undefined:this.put(fit.clip?e.source(fit.clip):sampleAt(e.dir,e.project.assets[fit.image!],e.t));
      media={...solid(WHITE),image,uv:fit.uv};
    }
    const pieces=this.geometry.pieces(e,h);
    if(n.op!=="compose.text"||mask)return pieces.flatMap(p=>this.primitive(e,n,p,mask,media,plate));
    // Group consecutive glyphs with the same active subpart so opacity is applied once.
    const stack=(items:Piece[],depth:number):Layer[]=>{
      const output:Layer[]=[];
      for(let i=0;i<items.length;){
        const p=items[i],part=p.parts[depth];
        if(!part){output.push(...this.primitive(e,n,p,false));i++;continue}
        let j=i+1;while(j<items.length&&items[j].parts[depth]===part)j++;
        const children=stack(items.slice(i,j),depth+1);
        const opacity=e.number(n.id,"opacity",part),filters=this.filters(e,n,part);
        if(opacity===1&&!filters.length)output.push(...children);
        else if(!filters.length&&children.length===1&&children[0].op==="draw"){
          children[0].opacity*=opacity;output.push(...children);
        }else output.push({op:"stack",id:part,layers:children,filters,opacity});
        i=j;
      }
      return output;
    };
    return stack(pieces,0);
  }
  object(e:Evaluation,h:Handle,mask=false):Layer{
    const id=h.handle,n=e.node(id);
    return this.session.guard("picture:"+id+(mask?"/coverage":""),()=>{
      if(!contains(e.window(id),e.t)&&mask)
        fail("mask_inactive","Mask source has no coverage during the consuming interval.",{node:id,project:[e.t,e.t]});
      const opacity=mask?1:e.number(id,"opacity");
      const group=n.op==="group"&&n.p.mode!=="plate";
      if(!opacity&&!mask)return {op:"stack",id,layers:[],filters:[],opacity:1};
      const layers=group?this.children(e,id):this.pieces(e,n,h,mask);
      const filters=mask?[]:this.filters(e,n);
      const spatial=group&&n.p.mode==="unbound"&&(!e.parent(id)||e.node(e.parent(id)!).p.mode!=="unbound");
      if(!spatial&&!filters.length&&layers.length===1&&layers[0].op==="draw"){
        layers[0].opacity*=opacity;return layers[0];
      }
      return {op:"stack",id,layers,opacity,filters,spatial};
    });
  }
  private transition(e:Evaluation,n:Node):Layer|undefined{
    const id=n.id,[at,until]=e.window(id),a=direct(n.p.a)!,b=direct(n.p.b)!;
    if(cmp(e.t,at)<0)return contains(e.window(a),e.t)?this.object(e,{handle:a}):undefined;
    if(cmp(e.t,until)>=0)return contains(e.window(b),e.t)?this.object(e,{handle:b}):undefined;
    if(!contains(e.window(a),e.t)||!contains(e.window(b),e.t))fail("transition_handle","A picture is missing inside the transition.",{node:id,project:[at,until]});
    return {op:"transition",id,a:this.object(e,{handle:a}),b:this.object(e,{handle:b}),
      mask:n.p.keep!==undefined?this.object(e,coverage(e.prop(id,"keep")),true):undefined,expand:e.number(id,"expand"),
      tint:linear(e.prop(id,"tint")),mix:e.number(id,"mix"),progress:value(div(sub(e.t,at),sub(until,at)))};
  }
  children(e:Evaluation,parent:string):Layer[]{
    const layers:Layer[]=[];
    for(const n of this.session.byParent.get(parent)??[]){
      if(this.transitionEnds.has(n.id))continue;
      const transition=this.transitions.get(n.id);
      if(transition){const t=this.transition(e,transition);if(t)layers.push(t);continue}
      if(n.op==="footage"&&!e.prop(n.id,"show"))continue;
      if(!contains(e.window(n.id),e.t))continue;
      if(n.op==="compose.video"&&!contains(e.window(direct(n.p.clip)!),e.t))continue;
      const item=this.object(e,{handle:n.id});
      if(item.op!=="stack"||item.layers.length)layers.push(item);
    }
    return layers;
  }
  private schedule(t:Rat):{time:Rat;weight:number}[]{
    const e=this.session.at(t);
    const cameraAngles=this.session.of("camera").filter(c=>this.session.of("group").some(g=>direct(g.p.camera)===c.id&&contains(e.window(g.id),t)))
      .map(n=>e.number(n.id,"shutter")).filter(angle=>angle!==0);
    if(!cameraAngles.length)return [{time:t,weight:1}];
    if(cameraAngles.some(x=>x!==cameraAngles[0]||x<0||x>360))fail("shutter_mismatch","Active cameras need a common exposure in [0,360] degrees.");
    const half=div(mul(frame(1,e.format.fps),rat(Math.round(cameraAngles[0]*1e6),1000000)),[720,1]);
    let left=max(e.format.range[0],sub(t,half)),right=min(e.format.range[1],add(t,half));
    if(!this.continuous)this.continuous=this.session.of("footage").filter(n=>n.p.show!==false).flatMap(n=>cuts(e.occurrence(n.id)));
    for(const c of this.continuous)if(cmp(c,t)<=0)left=max(left,c);else right=min(right,c);
    const duration=sub(right,left);
    if(cmp(duration,[0,1])<=0)fail("exposure_empty","No integration support at this instant.",{project:[left,right]});
    const edges=[left,right];
    for(const n of this.session.list){
      if(n.kind!=="object"||n.op==="sound"||n.memberOp)continue;
      for(const x of e.window(n.id))if(cmp(x,left)>0&&cmp(x,right)<0)edges.push(x);
    }
    for(const writers of this.session.writers.values())for(const w of writers){
      if(w.channel.p.ease!=="step")continue;
      for(const k of e.driver(w).keys??[])if(cmp(k.at,left)>0&&cmp(k.at,right)<0)edges.push(k.at);
    }
    const events=edges.sort(cmp);
    const samples:{time:Rat;weight:number}[]=[];
    for(let i=1;i<events.length;i++){
      const d=sub(events[i],events[i-1]);
      if(!cmp(d,[0,1]))continue;
      const w=value(div(d,duration)),count=Math.ceil(8*w);
      for(let j=0;j<count;j++)samples.push({time:add(events[i-1],mul(d,rat(2*j+1,2*count))),weight:w/count});
    }
    return samples;
  }
  frame(time:Rat,size:Pair=this.session.p.format.size):FrameBundle{
    this.meshes=new Map();this.sources=new Map();this.renderSize=size;
    const f=this.session.p.format;
    const exposures:Exposure[]=this.schedule(time).map(s=>({...s,size:f.size,layers:this.children(this.session.at(s.time),"")}));
    const plan:FramePlan={size,design:f.size,background:linear(f.background),samples:[...this.sources.values()],
      exposures,index:tick(time,f.fps)};
    return {plan,meshes:this.meshes};
  }
}
