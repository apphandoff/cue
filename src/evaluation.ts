import {add,cmp,div,frame,literal,mul,rat,sub,tick,value,decimal,ONE,ZERO,type Range,type Rat} from "./clock.js";
import {fail,CueError,type Diagnostic} from "./errors.js";
import {type Project,type Node,type Part} from "./project.js";
import {node,ordered,addresses,direct,components,overlapping,targets,validateAddress,writable,fieldType} from "./addresses.js";
import {obj,type Expr,type Address,type Reference,type Key,expression,addrKey,addressText,mapExpr} from "./language.js";
import {constructors,partDefaults,expressions} from "./catalog.js";
import {isSpeech,anchorOutput,resolveAnchor,type AnchorContext} from "./anchors.js";
import {mapOccurrence,audioSpans,sourceAt,type Occurrence,type Segment} from "./editorial.js";
import {validateAudio,type AudioSpan,type Control} from "./sound/index.js";
import {streamRange,sampleAt,type SampleRef,type Pair} from "./media/index.js";
import {curve,validateEase,type Order,type Ease,type Numeric} from "./kinematics/index.js";
import {type Layout,type ShapeOptions,shapeText,type Box,select} from "./ink/index.js";
import {axis,arithmetic,stamp,handle,linear,num,vec,str,literalValue,isTime,isHandle,isRecord,seconds,binary,nonnegative,positive,
  builtin,exactScalar,type Datum,type Environment,type Handle} from "./values.js";
import {hash} from "./io.js";

interface Writer {channel:Node;address:Address;rank:number;mode:string}
export interface Trace {address:string;canonical:Address;at:Rat;authored?:Expr;base?:Datum;drivers?:unknown[];value?:Datum;stage:string}
export interface DriverSample {id:string;mode:string;rank:number;keys?:{id:string;at:Rat;value:Datum}[];ease?:Ease;value:Datum}
export interface GeometryHooks {
  box(e:Evaluation,h:Handle,base:boolean):Datum;
  outline(e:Evaluation,h:Handle):Datum;
  project(e:Evaluation,id:string,point:number[],z?:number):Datum;
  output(e:Evaluation,n:Node,field:string):Datum;
  position(e:Evaluation,id:string,part:string|null):number[]|undefined;
}
export const timeUnits=new Set(["f","s","ms","samples","sample"]);
export class Session {
  readonly list:Node[];
  readonly writers=new Map<string,Writer[]>();
  readonly resolving:string[]=[];
  readonly pending=new Map<string,Diagnostic>();
  readonly occurrences=new Map<string,Occurrence>();
  readonly trace:Trace[]=[];
  readonly shapeCache=new Map<string,Layout>();
  readonly memo=new Map<string,unknown>();
  readonly byOp=new Map<string,Node[]>();
  readonly byParent=new Map<string,Node[]>();
  readonly byTarget=new Map<string,Node[]>();
  geometry?:GeometryHooks;
  tracing=false;
  commit=false;
  constructor(readonly dir:string,readonly p:Project){
    this.list=ordered(p);
    const group=(map:Map<string,Node[]>,key:string,n:Node)=>{
      const list=map.get(key)??[];list.push(n);map.set(key,list);
    };
    for(const n of this.list){
      if(n.memberOp)continue;
      group(this.byOp,n.op,n);
      if(n.kind==="object"&&n.op!=="sound")group(this.byParent,direct(n.p.parent)??"",n);
      for(const k of ["target","items","clip"])if(n.kind==="relation"){
        const id=direct(n.p[k]);if(id)group(this.byTarget,id,n);
      }
    }
  }
  at(t:Rat){return new Evaluation(this,t)}
  base(){return this.at(this.p.format.range[0])}
  of(op:string){return this.byOp.get(op)??[]}
  relations(id:string,op:string){return (this.byTarget.get(id)??[]).filter(n=>n.op===op)}
  init(){
    for(const n of [...this.of("motion"),...this.of("property_relationship")]){
      const list=targets(n.p.path),mode=n.p.mode??"replace";
      if(typeof mode!=="string"||!["add","multiply","replace"].includes(mode))fail("driver_mode","Expected replace, add or multiply.",{node:n.id,observed:mode});
      for(const [rank,address] of list.entries()){
        validateAddress(this.p,address,true);
        const [id,part,k]=address,type=fieldType(node(this.p,id),k,part);
        if(!type||!["position","scale","scalar","angle","px","length","size","vector","px2","paint","color","bool","string","focus","softness","fractions","uv"].includes(type))
          fail("driver_target","This is not an animatable property.",{node:n.id,address:addressText(address),observed:type});
        const bucket=addrKey([id,part,k]),writers=this.writers.get(bucket)??[];
        const clash=mode==="replace"&&writers.find(w=>w.mode===mode&&overlapping(w.address,address));
        if(clash)fail("multiple_writers","Replacement drivers overlap.",{node:n.id,address:writable(this.p,address),observed:clash.channel.id});
        writers.push({channel:n,mode,rank,address});
        this.writers.set(bucket,writers.sort((a,b)=>a.channel.id.localeCompare(b.channel.id,"en")));
      }
    }
    return this;
  }
  guard<T>(key:string,fn:()=>T):T {
    const start=this.resolving.indexOf(key);
    if(start>=0)fail("dependency_cycle","Circular property dependency.",{observed:[...this.resolving.slice(start),key],address:key,
      repair:"Read an independent base measurement or remove one of these links."});
    this.resolving.push(key);
    try{return fn()}finally{this.resolving.pop()}
  }
  attempt<T>(n:Node,job:()=>T):T|undefined{
    try{return job()}
    catch(error){
      if(error instanceof CueError){
        const d=error.diagnostic;
        d.node??=n.id;d.span??=n.origin.span;
        if(d.code==="evidence_pending"){this.pending.set(d.requestId??n.id,d);return}
      }
      throw error;
    }
  }
}

export class Evaluation implements AnchorContext{
  private cache=new Map<string,unknown>();
  readonly project:Project;
  readonly dir:string;
  constructor(readonly session:Session,readonly t:Rat){
    this.project=session.p;this.dir=session.dir;
  }
  get format(){return this.project.format}
  at(t:Rat){return !cmp(t,this.t)?this:this.session.at(t)}
  node(id:string){return node(this.project,id)}
  memo<T>(key:string,compute:()=>T):T{
    if(this.cache.has(key))return this.cache.get(key) as T;
    const result=this.session.guard(key,compute);this.cache.set(key,result);return result;
  }
  anchor(id:string){return resolveAnchor(this,this.node(id),this.session.commit).binding}
  get geometry(){
    const hooks=this.session.geometry;
    if(!hooks)fail("geometry_unavailable","Geometry is unavailable in this evaluation.",{},3);
    return hooks;
  }
  /** Inline query selectors are resolved against a private copy of the pinned snapshot. */
  addresses(r:Reference){return addresses(this.project,r,id=>this.layout(id))}
  reference(e:Expr){
    if(obj(e)){
      if("read" in e)return e.read;
      if("ref" in e){
        const refs=this.addresses(e);
        if(refs.length===1)return refs[0];
      }
    }
    fail("address_required","Choose one property or object.",{observed:e});
  }
  requestTime(x:unknown):Rat{
    if(Array.isArray(x))return literal(x,this.format.fps);
    if(typeof x!=="string")fail("time_required","Use a time expression or a rational pair.",{observed:x});
    return seconds(this.expr(expression(x)));
  }
  expr(x:Expr,env:Environment={}):Datum{
    if(Array.isArray(x))return x.map(v=>this.expr(v,env));
    if(!obj(x)){
      if(x==null)fail("missing_value","Expected a Cue expression.");
      return x;
    }
    const run=(v:Expr)=>this.expr(v,env);
    if("q" in x)return literalValue(x,this.format.fps);
    if("op" in x)return arithmetic(x.op,x.args,run);
    if("get" in x){
      const v=run(x.get);
      if(isHandle(v))return this.read([v.handle,v.part??null,...x.sel.map(String)],env);
      return x.sel.reduce<Datum>((a,s)=>axis(a,String(s)),v);
    }
    if("ref" in x){
      if(Object.hasOwn(env,x.ref))return (x.sel??[]).reduce<Datum>((v,k)=>axis(v,String(k)),env[x.ref]);
      if(x.ref==="t"&&!Object.hasOwn(this.project.nodes,"t"))return stamp(this.t,true);
      if(!x.sel?.length)return this.read([x.ref,null],env);
      const refs=this.addresses(x);return refs.length===1?this.read(refs[0],env):refs.map(a=>this.read(a,env));
    }
    if("read" in x)return this.read(x.read,env);
    if("many" in x)return x.many.map(a=>this.read(a,env));
    if("tool" in x)return x.tool;
    if("record" in x)return Object.fromEntries(x.record.map(([k,v])=>[k,run(v)]));
    if("keys" in x)return x.keys.map(k=>({id:k.id,dt:run(k.dt),value:run(k.value)}));
    if("call" in x){
      const name=x.call,args=x.args;
      if(!Object.hasOwn(expressions,name))fail("expression_call","Only read-only expressions are allowed here.",{observed:name});
      const [lo,hi]=expressions[name];
      if(args.length<lo||args.length>hi||Object.keys(x.named).length)fail("expression_arity","Incorrect expression arguments.",{observed:name,required:[lo,hi]});
      if(name==="select"){
        const c=run(args[0]);if(typeof c!=="boolean")fail("boolean_required","select needs a boolean condition.");
        return run(args[c?1:2]);
      }
      if(["sample","velocity","acceleration"].includes(name)){
        const a=this.reference(args[0]),t=seconds(run(args[1]));
        return this.at(t).read(a,{},name==="velocity"?1:name==="acceleration"?2:0);
      }
      if(name==="box"){
        const h=handle(run(args[0])),e=args[1]?this.at(seconds(run(args[1]))):this;
        return e.geometry.box(e,h,args.length===1);
      }
      if(name==="project"||name==="unproject"){
        const cam=handle(run(args[0])).handle,pt=vec(run(args[1])),e=this.at(seconds(run(args.at(-1)!)));
        return e.geometry.project(e,cam,pt,name==="unproject"?num(run(args[2])):undefined);
      }
      return builtin(name,args.map(run),this.format.seed);
    }
    fail("invalid_expression","Expected a typed value.");
  }
  read(a:Address,env:Environment={},order:Order=0):Datum{
    const [id,part,field,...rest]=a,n=this.node(id);
    const h=part?{handle:id,part}:{handle:id};
    if(!field){
      if(part)return h;
      if(n.op==="value")return this.prop(id,"value");
      if(n.op==="field")return this.field(n,env);
      if(n.op==="word"||n.op==="pause"||n.op==="transient")return this.anchorTime(n,"start");
      return h;
    }
    if(field==="keys"&&n.op==="motion"&&rest.length){
      const points=n.p.keys;
      if(!obj(points)||!("keys" in points))fail("keys_required","Expected keys.",{node:id});
      const k=points.keys.find(k=>k.id===rest[0]);
      if(!k)fail("key_missing","Missing motion key.",{node:id});
      return this.expr(rest[1]==="dt"?k.dt:k.value);
    }
    let result:Datum;
    if(field==="coverage")result={coverage:h};
    else if(field==="outline")result=this.geometry.outline(this,h);
    else if(field==="box")result=this.geometry.box(this,h,true);
    else if(["word","transient","pause"].includes(n.op)&&["start","end","peak","mid","source","token","strength"].includes(field))result=this.anchorTime(n,field);
    else if(field==="start"||field==="end")result=stamp(this.window(id)[field==="start"?0:1],true);
    else if(field==="count"&&n.slots)result=n.slots.length;
    else if(field==="slots"&&n.slots)result=n.slots.map(s=>s.key);
    else if(n.kind==="request"&&!fieldType(n,field))result=this.geometry.output(this,n,field);
    else if(n.op==="at_depth")result=this.geometry.output(this,n,field);
    else if(n.op==="value"&&field!=="value")result=axis(this.prop(id,"value"),field);
    else result=this.prop(id,field,part,false,order);
    for(const k of rest)result=axis(result,k);
    return result;
  }
  private anchorTime(n:Node,field:string){
    return this.memo(n.id+"."+field,()=>anchorOutput(this,n,field,this.session.commit));
  }
  parent(id:string){return direct(this.node(id).p.parent)}
  spatial(id:string):boolean{
    return this.memo(id+"/space",()=>{
      const n=this.node(id),parent=this.parent(id);
      if(n.op==="camera"||n.op==="world_light"||n.op==="at_depth")return true;
      if(n.op==="group"&&n.p.mode==="unbound")return true;
      if(n.op==="distribute_collection"){
        const coll=this.node(direct(n.p.items)!);
        return !!coll.slots?.length&&this.spatial(coll.slots[0].ref);
      }
      if(n.op==="follow")return this.spatial(direct(n.p.target)!);
      return !!parent&&this.node(parent).p.mode==="unbound";
    });
  }
  parentSize(id:string):Pair{
    const parent=this.parent(id);if(!parent)return this.format.size;
    if(this.node(parent).p.size)return vec(this.prop(parent,"size"),2) as Pair;
    return this.parentSize(parent);
  }
  private fallback(id:string,field:string,part:string|null):Datum{
    const n=this.node(id),sig=constructors[n.op];
    const defaults:Record<string,Expr>=part?partDefaults:sig.defaults;
    if(Object.hasOwn(defaults,field))return this.expr(defaults[field]);
    if(part&&["fill","stroke","weight"].includes(field))return this.prop(id,field);
    if(field==="font"&&this.project.font)return this.project.font;
    if(field==="pos"||field==="pivot"){
      if(this.spatial(id))return [0,0,0];
      if(part||field==="pivot")return [0,0];
      return this.parentSize(id).map(x=>x/2);
    }
    if(["radius","extrusion","weight","softness"].includes(field))return 0;
    if(field==="size"&&n.op==="compose.text"&&!this.spatial(id))return 64;
    if(field==="size"&&n.op==="group"&&n.p.mode!=="plate")return this.parentSize(id);
    if(field==="seed")return this.format.seed;
    if(field==="near")return .0001;
    if(field==="at"||field==="until"){
      const parent=this.parent(id);
      return stamp((parent?this.window(parent):this.format.range)[field==="at"?0:1],true);
    }
    if(field==="focal"&&n.op==="camera"&&!n.p.scene)return this.format.size[0];
    if(field==="audio"&&n.op==="footage")return !!this.project.assets[str(this.prop(id,"asset"))]?.audio;
    fail("missing_value","No authored or default value for "+field+".",{node:id,address:id+"."+field});
  }
  prop(id:string,field:string,part:string|null=null,base=false,order:Order=0):Datum {
    const a:Address=[id,part,field],key=addrKey(a);
    return this.memo((base?"base:":"")+key+"/"+order,()=>{
      const n=this.node(id),source=part?this.project.parts[part]?.p:n.p;
      if(!source)fail("part_orphaned","The selected part is no longer present.",{node:id,observed:part});
      const expr=source[field];
      let v=expr!==undefined?this.expr(expr):this.fallback(id,field,part);
      if(field==="pos"&&expr===undefined&&n.kind==="object"&&this.session.geometry)
        v=this.session.geometry.position(this,id,part)??v;
      const indices=components.filter(k=>source[field+"."+k]!==undefined);
      if(indices.length){
        const dims=this.spatial(id)?3:2;
        const vector=Array.isArray(v)?v.slice():Array(dims).fill(v) as Datum[];
        for(const k of indices){
          const i=components.indexOf(k);
          if(i>=vector.length)fail("component_invalid","No such vector component.",{node:id,address:field+"."+k});
          vector[i]=this.expr(source[field+"."+k]);
        }
        v=vector;
      }
      const initial=v;
      let trace:DriverSample[]=[];
      if(!base){
        const writers=this.session.writers.get(key)??[];
        trace=writers.map(w=>this.driver(w,order));
        const all=(d:Order)=>d===order?trace:writers.map(w=>this.driver(w,d));
        if(order){
          const zero=Array.isArray(v)?v.map(()=>0):0;
          const d0=all(0),d1=all(1),d2=order===2?all(2):[];
          let first:Datum=zero,second:Datum=zero;
          for(const mode of ["replace","add","multiply"])for(const [i,w] of writers.entries()){
            if(w.mode!==mode)continue;
            const component=w.address[3],fn=(a:Datum,b:Datum,op:string)=>componentValue(a,b,op,component,this.spatial(id)?3:2);
            if(mode==="multiply"){
              if(order===2)second=binary("+",binary("+",fn(second,d0[i].value,"*"),binary("*",2,componentProduct(first,d1[i].value,component))),componentProduct(v,d2[i].value,component));
              first=binary("+",fn(first,d0[i].value,"*"),componentProduct(v,d1[i].value,component));
            }else{
              first=fn(first,d1[i].value,mode==="replace"?"=":"+");
              if(order===2)second=fn(second,d2[i].value,mode==="replace"?"=":"+");
            }
            v=fn(v,d0[i].value,mode==="replace"?"=":mode==="multiply"?"*":"+");
          }
          v=order===1?first:second;
        }else{
          for(const mode of ["replace","add","multiply"])for(const [i,w] of writers.entries())if(w.mode===mode)
            v=componentValue(v,trace[i].value,mode==="replace"?"=":mode==="add"?"+":"*",w.address[3],this.spatial(id)?3:2);
          if(field==="opacity")v=Math.max(0,Math.min(1,num(v)));
        }
      }
      if(this.session.tracing)this.session.trace.push({address:writable(this.project,a),canonical:a,at:this.t,authored:expr,base:initial,
        drivers:trace,value:v,stage:base?"base":"evaluated"});
      return v;
    });
  }
  number(id:string,field:string,part:string|null=null,base=false){return num(this.prop(id,field,part,base),id+"."+field)}
  time(id:string,field:string){return seconds(this.prop(id,field))}
  window(id:string):Range{
    return this.memo(id+"/window",()=>{
      const n=this.node(id);
      if(n.op==="footage"||n.op==="sound"){
        const o=this.occurrence(id);return [o.at,o.end];
      }
      const at=this.time(id,"at");
      if(n.op==="event")return [at,add(at,this.time(id,"release"))];
      const until=this.time(id,"until");
      if(cmp(until,at)<=0)fail("time_window","An object must end after its start.",{node:id,project:[at,until]});
      return [at,until];
    });
  }
  occurrence(id:string):Occurrence{
    const prior=this.session.occurrences.get(id);if(prior)return prior;
    return this.session.guard(id+"/occurrence",()=>{
      const n=this.node(id);
      if(!["footage","sound"].includes(n.op))fail("occurrence_required","Expected footage or sound.",{node:id});
      const name=str(this.prop(id,"asset")),asset=this.project.assets[name];
      if(!asset)fail("asset_missing","Unregistered media alias.",{node:id,observed:name});
      const s=n.op==="footage"?asset.video:asset.audio;
      if(!s)fail("stream_missing","The requested media stream is absent.",{node:id,observed:name});
      const limit=streamRange(asset,s);
      const source=n.p.src?timePair(this.prop(id,"src")):limit;
      const at=this.time(id,"at"),until=n.p.until?this.time(id,"until"):undefined;
      const rate=exactScalar(n.p.rate??1)??decimal(String(this.number(id,"rate")));
      const audio=n.op==="sound"||this.prop(id,"audio")===true;
      if(audio&&!asset.audio)fail("stream_missing","Explicit audio requested from a soundless source.",{node:id,observed:name});
      let segments:Segment[]|undefined;
      if(n.p.map){
        if(!obj(n.p.map)||!("record" in n.p.map))fail("map_invalid","A map is a keyed record of segment knots.",{node:id});
        segments=n.p.map.record.map(([id,input])=>{
          if(!Array.isArray(input))fail("map_invalid","Expected a list of knots.",{node:id});
          return {id,knots:input.map(k=>{const [local,source]=timePair(this.expr(k));return {local,source}})};
        });
      }
      const sync=n.p.sync?this.time(id,"sync"):undefined;
      const out=mapOccurrence({id,asset,source,limit,rate,at,until,segments,sync,audio});
      this.session.occurrences.set(id,out);
      return out;
    });
  }
  layout(id:string,base=true):Layout{
    return this.memo(id+"/layout/"+base,()=>{
      const n=this.node(id);
      if(n.op!=="compose.text")fail("text_required","Expected shaped text.",{node:id});
      const prop=(field:string)=>this.prop(id,field,null,base);
      const input:ShapeOptions={text:str(prop("text")),font:str(prop("font")),align:str(prop("align")) as ShapeOptions["align"],
        tracking:num(prop("tracking")),leading:num(prop("leading"))};
      if(n.p.width!==undefined)input.width=num(prop("width"));else input.size=num(prop("size"));
      for(const field of ["features","direction","script","language","spans"])if(n.p[field]!==undefined)Object.assign(input,{[field]:prop(field)});
      const key=hash(input);
      const found=this.session.shapeCache.get(key);if(found)return found;
      const shaped=shapeText(input,this.project.fonts);
      if(this.session.shapeCache.size>=128)this.session.shapeCache.delete(this.session.shapeCache.keys().next().value!);
      this.session.shapeCache.set(key,shaped);
      return shaped;
    });
  }
  private field(n:Node,env:Environment):Datum{
    const id=direct(n.p.items);
    if(!id)fail("collection_required","A field needs a collection.",{node:n.id});
    const members=this.node(id).slots;
    if(!members)fail("collection_required","A field needs keyed members.",{node:n.id});
    const run=(i:number)=>{
      const item=members[i];if(!item)fail("slot_missing","Field member missing.",{node:n.id});
      const pos=this.geometry.position(this,item.ref,null)??this.prop(item.ref,"pos",null,true);
      return this.memo(n.id+"/slot/"+item.key,()=>this.expr(n.p.expression,{i,n:members.length,key:item.key,p:pos,t:stamp(this.t,true)}));
    };
    if(env.key!==undefined)return run(members.findIndex(m=>m.key===env.key));
    return Object.fromEntries(members.map((m,i)=>[m.key,run(i)]));
  }
  driver(w:Writer,order:Order=0):DriverSample{
    const {channel:n,rank,address,mode}=w;
    return this.memo(n.id+"/curve/"+rank+"/"+order,()=>{
      const [owner,part,field]=address;
      const target=this.node(owner);
      const env={i:rank,n:targets(n.p.path).length,key:target.origin.slot??owner,t:stamp(this.t,true)};
      if(n.op==="property_relationship"){
        if(order)fail("derivative_undefined","Relationship does not supply a differentiable curve.",{node:n.id});
        return {id:n.id,rank,mode,value:this.expr(n.p.expression,env)};
      }
      const id=n.id;
      const origin=add(add(this.time(id,"at"),this.time(id,"offset")),mul(this.time(id,"stagger"),rat(rank)));
      const k=n.p.keys;
      if(!obj(k)||!("keys" in k)||!k.keys.length)fail("keys_required","Expected a nonempty list of keys.",{node:id});
      const keys=k.keys.map(v=>({id:v.id,at:add(origin,seconds(this.expr(v.dt,env))),value:this.expr(v.value,env)}));
      const ease=this.prop(id,"ease") as Ease;
      const type=fieldType(target,field,part);
      const color=type==="paint"||type==="color";
      const discrete=type==="bool"||type==="string";
      const numbers=(v:Datum):Numeric=>color?linear(v):Array.isArray(v)?vec(v):num(v);
      if(discrete&&ease!=="step")fail("step_required","Discrete values require step interpolation.",{node:id});
      if(!discrete){
        const a=numbers(keys[0].value);
        const dim=typeof a==="number"?1:a.length;
        validateEase(ease,dim);
        for(const k of keys){
          const b=numbers(k.value);
          if(typeof a!==typeof b||(typeof b!=="number"&&b.length!==dim))fail("value_shape","All keys must have the same dimension.",{node:id,observed:k.id});
        }
      }
      for(let i=1;i<keys.length;i++)if(cmp(keys[i-1].at,keys[i].at)>=0)
        fail("key_order","Driver keys must increase after timing links resolve.",{node:id,address:id+".keys["+i+"].dt",
          observed:keys.slice(i-1,i+1).map(({id,at})=>({id,at})),repair:"Move the linked duration or one of these keys."});
      const next=keys.findIndex(k=>cmp(this.t,k.at)<=0);
      const right=next<0?keys.length-1:next;
      const a=keys[Math.max(0,right-1)],b=keys[right];
      let result:Datum;
      if(discrete){
        if(order)fail("derivative_undefined","No derivative for discrete values.",{node:id});
        result=cmp(this.t,b.at)<0?a.value:b.value;
      }else{
        const from=numbers(a.value),to=numbers(b.value);
        const v=a===b?(order?(typeof to==="number"?0:to.map(()=>0)):to):
          curve(from,to,value(sub(this.t,a.at)),value(sub(b.at,a.at)),ease,order);
        result=color?{linear:v as [number,number,number,number]}:typeof v==="number"?v:Array.from(v);
      }
      return {id,rank,mode,keys,ease,value:result};
    });
  }
  source(id:string,t=this.t):SampleRef{
    const o=this.occurrence(id);return sampleAt(this.dir,o.asset,sourceAt(o,t).source);
  }
  /** Compile the same numeric channels to a cheap per-sample function for long audio spans. */
  control(id:string,field:string):Control{
    const writers=this.session.writers.get(addrKey([id,null,field]))??[];
    const initial=this.number(id,field,null,true);
    if(!writers.length)return initial;
    const channels=writers.map(w=>{
      const {keys,ease}=this.driver(w);
      if(!keys||!ease)return {mode:w.mode,sample:(i:number)=>num(this.at(rat(i,48000)).driver(w).value)};
      const points=keys.map(k=>({at:value(mul(k.at,[48000,1])),v:num(k.value)}));
      return {mode:w.mode,sample:(i:number)=>{
        const next=points.findIndex(x=>x.at>=i);
        if(next<0)return points.at(-1)!.v;
        if(!next)return points[0].v;
        const a=points[next-1],b=points[next];
        return curve(a.v,b.v,(i-a.at)/48000,(b.at-a.at)/48000,ease);
      }};
    });
    return i=>{
      let base=initial,add=0,multiply=1;
      for(const c of channels){
        const x=c.sample(i);
        if(c.mode==="add")add+=x;else if(c.mode==="multiply")multiply*=x;else base=x;
      }
      return (base+add)*multiply;
    };
  }
  spans():AudioSpan[]{
    const out:AudioSpan[]=[];
    for(const n of this.session.list){
      if(n.memberOp||n.op!=="footage"&&n.op!=="sound")continue;
      const occ=this.occurrence(n.id);if(!occ.audio)continue;
      const [a,b]=timePair(this.prop(n.id,"fade"));
      out.push(...audioSpans(occ,{gain:this.control(n.id,"gain"),pan:this.control(n.id,"pan"),
        duck:direct(n.p.duck),reduction:this.control(n.id,"reduction"),fade:[tick(a),tick(b)]}));
    }
    validateAudio(out);
    return out;
  }
}
function componentProduct(value:Datum,derivative:Datum,component?:string):Datum{
  if(!component)return binary("*",value,derivative);
  const i=components.indexOf(component);
  return vec(value).map((x,j)=>i===j?x*num(derivative):0);
}
function componentValue(v:Datum,x:Datum,op:string,component:string|undefined,dimensions:number):Datum{
  if(!component)return op==="="?x:binary(op,v,x);
  const i=components.indexOf(component),items=Array.isArray(v)?v.slice():Array(dimensions).fill(v) as Datum[];
  if(i<0||i>=items.length)fail("component_invalid","The target does not have this axis.",{observed:component});
  items[i]=op==="="?x:binary(op,items[i],x);return items;
}
export function timePair(x:Datum):Range{
  if(!Array.isArray(x)||x.length!==2)fail("time_range","Expected a pair of times.",{observed:x});
  return [seconds(x[0]),seconds(x[1])];
}

