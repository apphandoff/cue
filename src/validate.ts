import {cmp,contains,intersect,min,max,rat,ZERO,type Range} from "./clock.js";
import {type Expr, type Address,mapExpr,obj,addrKey} from "./language.js";
import {direct,node,fieldType,targets,validateAddress,writable} from "./addresses.js";
import {constructors,partTypes} from "./catalog.js";
import {type Node,type Project} from "./project.js";
import {type Session,type Evaluation,timeUnits} from "./evaluation.js";
import {isSpeech,audioTask,boundAudio,needed,resolveAnchor} from "./anchors.js";
import {requestIdentity,isVision} from "./observations.js";
import {type Datum,linear,vec,num,str,isRecord,isHandle,isTime,nonnegative,positive,seconds} from "./values.js";
import {fail,CueError} from "./errors.js";
import {dependencies} from "./compile.js";
import {Picture} from "./picture.js";
import {validateAudio} from "./sound/index.js";
import {type Geometry} from "./geometry.js";

function unitOf(e:Evaluation,x:Expr):string|undefined{
  if(typeof x==="number")return "";
  if(!obj(x))return;
  if("q" in x)return timeUnits.has(x.unit)?"time":x.unit==="rad"?"deg":x.unit;
  if("op" in x){
    const a=unitOf(e,x.args[0]);if(x.op==="neg")return a;
    const b=unitOf(e,x.args[1]);
    if(a===undefined||b===undefined)return;
    if(x.op==="*"){
      if(a&&b)fail("unit_mismatch","Multiplication requires one dimensionless operand.",{observed:[a,b]});
      return a||b;
    }
    if(x.op==="/"){
      if(a===b)return "";
      if(b)fail("unit_mismatch","Divide by a scalar or by a matching unit.",{observed:[a,b]});
      return a;
    }
    if(a!==b)fail("unit_mismatch","Incompatible arithmetic units.",{observed:[a,b]});
    return ["+","-"].includes(x.op)?a:undefined;
  }
  if("read" in x&&x.read.length>=3){
    const [id,part,field]=x.read,n=e.node(id);
    if(["start","end","mid","source"].includes(field)&&n.op!=="distribute_collection")return "time";
    const type=fieldType(n,field,part);
    if(type==="scalar"||type==="scale")return "";
    if(type==="angle")return "deg";
    if(type==="duration"||type==="instant")return "time";
    if(type==="px")return "px";
    if(type==="length"||type==="position")return e.spatial(id)?"u":"px";
  }
}
function dimension(e:Evaluation,x:Expr,type:string,owner:string,address:string){
  if(Array.isArray(x)){
    for(const v of x)dimension(e,v,type,owner,address);
    return;
  }
  const unit=unitOf(e,x);
  if(unit===undefined)return;
  const physical=e.spatial(owner);
  const length=physical?"u":"px";
  const expected:Record<string,string[]>={
    scalar:[""],scale:[""],index:[""],fractions:[""],uv:[""],corners:[""],vector:[""],
    angle:["deg"],instant:["time"],duration:["time"],range:["time"],durations:["time"],
    px:["px"],px2:["px"],canvasSize:["px"],length:[length],size:[length],position:[length],
    physical:["mm","m"],softness:["deg","u","m"]
  };
  if(type==="length"&&e.node(owner).op==="group"&&e.node(owner).p.mode==="plate")expected.length=["u","px"];
  if(["gain","reduction"].includes(address.split(".").at(-1)!))expected.scalar.push("dB");
  if(["tracking","leading"].includes(address.split(".").at(-1)!))expected.scalar.push("em");
  if(expected[type]&&!expected[type].includes(unit))
    fail("unit_mismatch","Property has incompatible units.",{node:owner,address,observed:unit||"scalar",required:expected[type]});
}

function checkRef(e:Evaluation,n:Node,name:string,type:string,x:Expr){
  const id=direct(x);
  if(type==="source"&&typeof x==="string")return;
  if(type==="focus"&&!id)return;
  if(!id)fail("reference_required","Expected a named "+type+".",{node:n.id,address:n.id+"."+name});
  const target=e.node(id);
  const supported:Record<string,string[]>={
    occurrence:["footage","sound"],group:["group"],camera:["camera"],scene:["reconstruct","solve_camera"],
    subject:["isolate_subject"],track:["track_person","track_point"],surface:["track_surface"],
    word:["word"],source:["footage","sound"],point:["at_depth"]
  };
  if(supported[type]&&!supported[type].includes(target.op)||type==="collection"&&!target.slots||type==="object"&&target.kind!=="object"&&!(n.op==="world_light"&&target.op==="isolate_subject"))
    fail("reference_kind","Incompatible reference type.",{node:n.id,address:n.id+"."+name,required:type,observed:target.op});
}
function checkField(e:Evaluation,n:Node,key:string,x:Expr,part:string|null=null){
  const [field,component]=key.split(".");
  const type=fieldType(n,field,part),address=writable(e.project,[n.id,part,...key.split(".")]);
  if(!type)fail("unknown_address","Invalid property.",{node:n.id,address});
  if(type==="address"||type==="keys"||type==="map"||type==="tool"||type==="value"||type==="outline"||type==="coverage"||type==="ease")return;
  if(["object","source","camera","group","occurrence","subject","scene","track","word","surface","collection","point"].includes(type)){
    if(type==="collection"&&obj(x)&&("many" in x||"read" in x))return;
    checkRef(e,n,field,type,x);return;
  }
  dimension(e,x,type,n.id,address);
  const v=e.expr(x);
  if(type==="bool"&&typeof v!=="boolean")fail("boolean_required","Expected true or false.",{node:n.id,address});
  if(type==="string"||type==="font"||type==="asset")str(v,address);
  if(type==="color"||type==="paint"&&typeof v==="string")linear(v);
  if(type==="duration"||type==="instant")seconds(v);
  if(["scalar","index","length","angle","px"].includes(type)||component)num(v,address);
  if(type==="index"&&(!Number.isInteger(v)||num(v)<1))fail("integer_required","Expected a positive integer.",{address});
  if(["px2","size","canvasSize","fractions","uv"].includes(type)&&!component)vec(v,2);
  if(type==="position"&&!component)vec(v,e.spatial(n.id)?3:2);
  if(type==="scale"&&!component&&typeof v!=="number")vec(v);
  if(type==="range"||type==="durations"){
    if(!Array.isArray(v)||v.length!==2)fail("time_range","Expected two times.",{address});
    v.forEach(item=>seconds(item));
  }
  if(["blur","glow","spread","radius","extrusion","weight","rms","reduction","power"].includes(field))nonnegative(num(v),address);
  if(["width","focal","zoom","near"].includes(field))positive(num(v),address);
  if(field==="pan"&&Math.abs(num(v))>1)fail("pan_range","Pan must be in [-1,1].",{node:n.id,address});
  if(field==="size"&&Array.isArray(v))for(const item of v)positive(num(item),address);
  if(field==="shutter"&&(num(v)<0||num(v)>360))fail("shutter_range","Use a shutter angle from 0° to 360°.",{node:n.id});
}
function acyclic(session:Session,links:(n:Node)=>string[],code:string){
  const done=new Set<string>(),stack:string[]=[];
  function visit(id:string){
    if(done.has(id))return;
    const at=stack.indexOf(id);
    if(at!==-1)fail(code,"Cyclic ownership or dependency.",{node:id,observed:[...stack.slice(at),id]});
    stack.push(id);for(const next of links(node(session.p,id)))visit(next);
    stack.pop();done.add(id);
  }
  for(const n of session.list)visit(n.id);
}
function checkTools(e:Evaluation,n:Node){
  const ver=n.p.version;if(!obj(ver)||!("tool" in ver))fail("tool_missing","Choose a tool version.");
  const def=e.project.tools[ver.tool];
  for(const a of def.params){
    const source=n.p[a.name];
    const inputs=a.max&&obj(source)&&"record" in source?source.record.map(k=>k[1]):[source];
    for(const x of inputs){
      const name=a.type.replace(/^Map<(.+)>$/,"$1");
      const kind:Record<string,string>={Track:"track",Collection:"collection",Clip:"occurrence",Subject:"subject",Object:"object",Camera:"camera",Scene:"scene"};
      if(kind[name]){checkRef(e,n,a.name,kind[name],x);continue}
      const dim:Record<string,string>={Px:"px",Vec2Px:"px2",Scalar:"scalar",Angle:"angle",Duration:"duration",Instant:"instant"};
      if(dim[name])dimension(e,x,dim[name],n.id,n.id+"."+a.name);
      const v=e.expr(x);
      if(name==="String"||name==="Font"||name==="Asset")str(v);
      if(name==="Color")linear(v);
      if(name==="Vec2Px"||name==="Vec3U")vec(v,name==="Vec2Px"?2:3);
      if(name==="Scalar"||name==="Px"||name==="Angle")num(v);
      if(name==="Event"&&(!isHandle(v)||e.node(v.handle).op!=="event"))fail("tool_type","Expected an event.",{node:n.id,observed:a.name});
    }
  }
}
export function validate(session:Session,commit=true){
  const p=session.p,e=session.base(),geometry=session.geometry as Geometry;
  session.commit=commit;
  acyclic(session,n=>direct(n.p.parent)?[direct(n.p.parent)!]:[],"parent_cycle");
  acyclic(session,n=>n.slots?.map(s=>s.ref)??[],"collection_cycle");
  acyclic(session,n=>direct(n.p.duck)?[direct(n.p.duck)!]:[],"duck_cycle");
  const maskEdges=new Map<string,string[]>();
  for(const n of session.of("effects"))if(n.p.type==="mask"){
    const src=n.p.source,id=direct(n.p.target)!;
    if(!obj(src)||!("read" in src)||src.read.at(-1)!=="coverage")
      fail("coverage_required","A mask needs a live .coverage property.",{node:n.id});
    const edges=maskEdges.get(id)??[];edges.push(src.read[0]);maskEdges.set(id,edges);
  }
  acyclic(session,n=>maskEdges.get(n.id)??[],"mask_cycle");
  for(const n of session.list){
    if(n.memberOp)continue;
    for(const [k,x] of Object.entries(n.p))session.attempt(n,()=>checkField(e,n,k,x));
    if(n.op==="use"){checkTools(e,n);continue}
    if(n.kind==="object"||n.op==="event"||n.op==="transition")session.attempt(n,()=>e.window(n.id));
    if(n.op==="event")session.attempt(n,()=>{
      const a=e.time(n.id,"peak"),b=e.time(n.id,"release");
      if(cmp(a,ZERO)<0||cmp(b,a)<0)fail("event_order","Peak and release must be nonnegative and ordered.",{node:n.id,observed:{peak:a,release:b}});
    });
    if(n.op==="group"){
      const mode=e.prop(n.id,"mode");
      if(!["canvas","unbound","plate"].includes(str(mode)))fail("group_mode","Expected canvas, unbound or plate.",{node:n.id});
      if(mode==="plate"&&!n.p.size)fail("plate_size","A plate needs an explicit pixel size.",{node:n.id});
      if(mode==="unbound"&&!geometry.cameraID(e,n.id))fail("camera_missing","An unbound group needs a camera.",{node:n.id});
    }
    if(n.op==="compose.text")session.attempt(n,()=>e.layout(n.id));
    if(n.op==="compose.shape")session.attempt(n,()=>geometry.outline(e,{handle:n.id},true));
    if(["compose.image","compose.video","footage"].includes(n.op))session.attempt(n,()=>geometry.fit(e,n.id,true));
    if(n.op==="value")session.attempt(n,()=>e.prop(n.id,"value"));
    if(n.op==="camera"&&!n.p.scene)session.attempt(n,()=>geometry.camera(e,n.id));
    if(n.op==="effects"){
      if(!["blur","glow","mask","shadow","grade","grain"].includes(str(n.p.type))||n.p.type==="blur"||n.p.type==="glow")
        fail("effect_unknown","Use grade, grain, mask or shadow. Blur and glow are object fields.",{node:n.id});
    }
    if(n.op==="transition")session.attempt(n,()=>{
      const a=direct(n.p.a)!,b=direct(n.p.b)!,range=e.window(n.id);
      if(e.parent(a)!==e.parent(b))fail("transition_siblings","A transition owns sibling pictures.",{node:n.id});
      for(const id of [a,b]){
        const source=e.window(id);
        if(cmp(source[0],range[0])>0||cmp(source[1],range[1])<0)
          fail("transition_handle","Both pictures must cover the entire transition.",{node:n.id,observed:{id,source},project:range});
      }
    });
    if(isSpeech(n.op))session.attempt(n,()=>{
      const task=audioTask(e,n);
      if(n.op==="speech_align"){
        const a=boundAudio(p,task);if(!a)needed(n,task.id,task.source,task.domain);
        if(commit)p.bindings[n.id]=a.digest;
      }else resolveAnchor(e,n,commit);
    });
    if(isVision(n))session.attempt(n,()=>{
      const task=requestIdentity(e,n),a=p.artifacts[p.bindings[n.id]];
      if(!a||a.fingerprint!==task.fingerprint){
        if(commit)delete p.bindings[n.id];
        needed(n,n.id,task.a.id,[task.occ.at,task.occ.end]);
      }
    });
  }
  for(const part of Object.values(p.parts))for(const [k,x] of Object.entries(part.p))session.attempt(e.node(part.owner),()=>checkField(e,e.node(part.owner),k,x,part.id));
  for(const list of session.writers.values())for(const w of list){
    const [owner,part,k,component]=w.address,n=w.channel,type=fieldType(e.node(owner),k,part)!;
    if(n.op==="motion"){
      const keys=n.p.keys;
      if(obj(keys)&&"keys" in keys)for(const key of keys.keys){
        dimension(e,key.dt,"duration",owner,n.id+"."+key.id+".dt");
        dimension(e,key.value,w.mode==="multiply"?"scalar":type,owner,n.id+"."+key.id+".value");
      }
    }
    session.attempt(n,()=>{
      e.driver(w);
      const result=e.prop(owner,k,part);
      if(component||type==="position")vec(result);
    });
  }
  for(const n of session.of("distribute_collection"))session.attempt(n,()=>{
    const id=direct(n.p.items);
    if(id)for(const s of e.node(id).slots??[])geometry.position(e,s.ref,null);
  });
  for(const n of session.list){
    if(n.memberOp||n.kind!=="object")continue;
    if(["follow","pin"].flatMap(op=>session.relations(n.id,op)).length>1)fail("placement_conflict","Use one attachment per object.",{node:n.id});
    if(session.relations(n.id,"camera_lock").length>1)fail("placement_conflict","Use one framing transform per occurrence.",{node:n.id});
  }
  new Picture(session);
  if(session.of("sound").length||session.of("footage").length)
    session.attempt(session.of("sound")[0]??session.of("footage")[0],()=>e.spans());
  session.commit=false;
  return [...session.pending.values()];
}
