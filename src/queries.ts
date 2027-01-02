import {parseValue} from "./cue/syntax.js";
import {evaluate,cuePath,plain,located,Ref,Moment} from "./cue/values.js";
import {geometryCall} from "./measure-geometry.js";
import {splitComponent} from "./relationships.js";
export {explain} from "./explain.js";
import {atDepth,sceneInfo} from "./depth.js";
import {contains, tick,type Rat} from "./clock.js";
import {context,legibility,speech} from "./context.js";
import {CueError,fail,type Diagnostic} from "./errors.js";
import {address,getNode,links,pathOf,type Address} from "./direct.js";
import {inputsFor,bindingEvidence} from "./inputs.js";
import {dialogue,measuredAudio,sourceDomain} from "./anchors.js";
import {visible,evidence,fields,mediaNode,type Instant,type Node} from "./graph.js";
import {animatable,type Session,type Evaluation} from "./evaluation.js";
import {boundsAt,camera,cameraID,cameraPoint,tracked,pieces,sourceMatrix,pigment,placement,plateToOutput,fit} from "./geometry.js";
import {mul} from "./renderer/mat.js";
import {observation,identity} from "./observations.js";
import {Picture} from "./picture.js";
import {select} from "./ink/index.js";
import {hash} from "./io.js";

export interface Query {
  expression?:string;id?:string;path?:string;at?:Instant;point?:[number,number,number];
  range?:[string|Rat,string|Rat];
  scene?:string;
  what?:"at_depth"|"context"|"legibility"|"box"|"words"|"pauses"|"transients"|"track"|"projection"|"plan"|"time"|"outline"|"coverage"|"source"|"value";
}
function selected(s:Session,r:Query) {
  if(r.id&&r.path)fail("query_invalid","Specify a single ID or path.");
  if(!(r.id||r.path))fail("id_required","Name an object or text selection.");
  return address(s.p,cuePath(s.p,(r.id??r.path)!));
}
export function read(x:unknown,field:string,fallback?:()=>unknown) {
  for(const key of field.replace(/\[(\d+)\]/g,".$1").split(".")) {
    if(!x||typeof x!=="object"||!Object.hasOwn(x,key)){
      if(fallback)return fallback();
      fail("path_invalid","No such effective property.",{address:field});
    }
    x=(x as Record<string,unknown>)[key];
  }
  return x;
}
function source(s:Session,n:Node) {
  if(evidence(n)) {
    const {spec,asset,referenceMode}=identity(s,n);
    return {clip:n.clip,asset:asset.id,referenceMode,request:{...spec,ref:referenceMode==="pinned"?spec.ref:undefined}};
  }
  if(mediaNode(n)){
    const {asset,pieces,audio}=s.occurrence(n.id);
    return {asset:asset.id,digest:asset.digest,origin:asset.origin,pieces,audio,video:asset.video,sound:asset.audio};
  }
  if(n.type==="image")return s.p.assets[n.asset];
  if(n.type==="text")return s.p.fonts[(n.font??s.p.font)!];
}
function related(s:Session,id:string) {
  const keys=new Set(inputsFor(s,[id]).map(x=>x.key));
  if(mediaNode(getNode(s.p,id)))for(const kind of ["speech","transient"])if(s.p.bindings[kind+":"+id])keys.add(kind+":"+id);
  return Object.fromEntries([...keys].map(k=>[k,bindingEvidence(s,k)]));
}
function sample(e:Evaluation,id:string) {
  const {artifact,sample,ref,clip}=observation(e,id);
  const position=sample.uv?{output:tracked(e,id).xy,unlocked:tracked(e,id,false).xy}:{};
  return {clip,artifact:artifact.digest,provider:artifact.method,source:ref,...sample,...position};
}
function effective(e:Evaluation,a:Address) {
  const n=e.node(a.owner),s=e.session;
  if(n.type==="motion")return {...n,ease:n.ease??"smooth",keys:s.driver(n).keys};
  if(n.type==="event")return {...n,times:s.event(n.id)};
  if(n.type==="field")return s.relationships.field(e,n.id);
  if(n.type==="collection"||n.type==="distribute_collection"||n.type==="transition"||
     n.type==="property_relationship")return n;
  if(n.type==="use")return n.args;
  if(n.type==="reconstruct")return {...n,...sceneInfo(e,n.id)};
  const angles={rotation:0,yaw:0,tilt:0};
  if(n.type==="camera")return {...angles,position:[0,0,0],shutter:0,focal:e.format.size[0],...n};
  if(n.type==="matte"){
    const {spec}=identity(s,n);
    return {...n,provider:spec.provider};
  }
  if(n.type==="depth_blur")return {...n,focus:e.property(n,"focus")};
  if(n.type==="track"||n.type==="world_light")return n;
  const [at,until]=s.window(n.id);
  if(n.type==="audio")return {gain:0,pan:0,...n.map?{}:{rate:1},...n.duck?{reduction:8}:{},...n,at,until};
  const defaults={...angles,scale:1,opacity:1,blur:0};
  if(a.part&&n.type==="text"){
    // A selected glyph inherits word and character paint. A word queried
    // directly does not inherit the first glyph's own more-specific paint.
    const first=pieces(e,n,a.part)[0],parts=first?.parts??[a.part];
    const style=e.style(a.part),index=parts.findIndex(x=>x.id===a.part!.id);
    const pivot=select(s.layout(n.id),a.part.kind,a.part.index).box.center;
    return {...defaults,position:[0,0],pivot,...style,...pigment(e,n,parts.slice(0,index+1),first?.glyph)};
  }
  const {position,pivot,z}=placement(e,n),space=cameraID(e,n);
  const common={...defaults,...n,position,pivot,at,until,
    ...(space?{camera:space,z}:{}),
    ...(n.grade?{grade:{exposure:0,contrast:1,saturation:1,...n.grade}}:{}),
    ...(n.follow?{follow:{offset:n.position??[0,0],...n.follow}}:{})};
  if(n.type==="text")return {...common,...pigment(e,n),font:n.font??s.p.font,size:s.layout(n.id).size,
    tracking:n.tracking??0,leading:n.leading??1.15,align:n.align??"center"};
  if(n.type==="shape")return {...common,...pigment(e,n)};
  if(n.type==="group")return {...common,mode:n.mode??"canvas"};
  const media={...common,fit:n.fit??"cover",size:fit(e,n).size};
  if(n.type==="image"||n.type==="compose.video")return media;
  return {...media,...n.map?{}:{rate:n.rate??1},audio:s.occurrence(n.id).audio,gain:n.gain??0,pan:n.pan??0,...n.duck?{reduction:n.reduction??8}:{},
    ...(n.lock?{lock:{strength:1,zoom:1,...n.lock}}:{})};
}
export function valueAt(e:Evaluation,a:Address) {
  const v=effective(e,a);
  return a.field?read(v,a.field):v;
}
function paths(s:Session,a:Address,base:string) {
  const n=getNode(s.p,a.owner),part=a.part;
  if(n.type==="use")return {writable:Object.keys(n.args).map(k=>base+"."+k),animatable:[]};
  const fieldsHere=part?.style??n,space=visible(n)&&cameraID(s.at(s.p.format.range[0]),n);
  const allowed=(field:string)=>{
    if(n.type==="track"){
      if(field==="corners")return n.part==="plane";
      if(field==="seed")return n.part!=="plane";
      if(field==="mirrored")return n.part!=="plane"&&n.part!=="point";
    }
    if(!visible(n))return true;
    if(!space&&["z","tilt","yaw","extrusion"].includes(field))return false;
    if(part)return true;
    if(n.type==="video"){
      if(n.map&&(field==="src"||field==="rate"))return false;
      if(!(n.audio??s.p.assets[n.asset]?.audio)&&["gain","pan","fade","duck","reduction"].includes(field))return false;
      if(n.lock&&["position","pivot","parent","camera","radius","follow"].includes(field))return false;
    }
    if(n.follow?.offset&&field==="position")return false;
    if(n.follow&&n.position&&field==="follow.offset")return false;
    if(n.type==="group"&&n.mode!=="plate"&&field==="width")return false;
    if(n.type==="shape"){
      const rect=["rect","rectangle"].includes(n.geometry);
      if(!rect&&field==="radius"||(rect||n.geometry==="ellipse")&&field==="width")return false;
    }
    return true;
  };
  const writers=s.writers.get(part?"@"+part.id:n.id)??[];
  const driven=new Set(writers.filter(w=>(w.mode??"replace")==="replace").map(w=>address(s.p,w.target).field));
  const owns=(field:string)=>[...driven].some(k=>k===field||k.startsWith(field+"."));
  const inner=Object.entries({shadow:["blur","offset","color"],grade:["exposure","contrast","saturation"],
    glow:["strength","spread"],mask:["source","invert"],follow:["track","offset","axes","scene","view","ref"],at_depth:["track","scene"],depth_occlusion:["subject","scene","band"],pin:["track","view"],lock:["track","anchor","zoom","strength"]})
    .flatMap(([k,sub])=>Object.hasOwn(fieldsHere,k)?sub.map(f=>k+"."+f):[]);
  const writable=[...fields(n,!!part),...inner].filter(k=>allowed(k)&&!owns(k)).map(k=>base+"."+k);
  const targets=animatable(n,!!part).filter(k=>allowed(k)&&!driven.has(k)&&
    (!k.includes(".")||Object.hasOwn(fieldsHere,k.split(".")[0])));
  return {writable,animatable:targets.map(k=>base+"."+k)};
}
function geometry(e:Evaluation,a:Address,what:string) {
  const n=e.visual(a.owner);
  if(!e.activeAt(n.id))fail("object_inactive","Measure an instant in the visible interval.",{node:n.id,project:e.t});
  const box=boundsAt(e,n,a.part);
  if(what==="box")return {box};
  if(n.type==="group"&&n.mode!=="plate")fail("outline_unavailable","A group of surfaces has no single outline.",{node:n.id});
  const shapes=pieces(e,n,a.part);
  const surface=plateToOutput(e,n);
  if(what==="outline")return {box,outlines:shapes.map(({matrix,outline,glyph})=>({matrix:mul(surface,matrix),outline,glyph}))};
  return {box,coverage:{source:a.part?.id==="query"?n.id+"."+a.part.kind+"["+a.part.index+"].coverage":pathOf({...a,field:"coverage"}),
    toOutput:surface,glyphs:shapes.map(p=>p.glyph),
    layer:new Picture(e.session).object(e,n,true,a.part)}};
}
export function inspect(s:Session,r:Query) {
  const {p}=s;
  const diagnostics:Diagnostic[]=[];
  const attempt=<T>(fn:()=>T)=>{
    try{return fn()}catch(err){
      if(!(err instanceof CueError)||err.status!==3)throw err;
      if(!diagnostics.some(d=>d.code===err.code&&d.node===err.diagnostic.node))
        diagnostics.push({...err.diagnostic,severity:"warning"});
    }
  };
  if(!r.id&&!r.path) {
    if(r.at!=null)fail("id_required","Choose a node to inspect at a time.");
    const {schema,format,assets,fonts,font,nodes,order,parts,bindings,artifacts}=p;
    return {diagnostics,result:{schema,format,assets,fonts,font,nodes,order,parts,bindings,localEvidence:p.localEvidence,aliases:p.aliases,tools:p.tools,origins:p.origins,overrides:p.overrides,
      artifacts:Object.fromEntries([...new Set(Object.values(bindings).flat())].map(d=>[d,artifacts[d]]))}};
  }
  const a=selected(s,r),n=getNode(p,a.owner),part=a.part;
  const key=part?"@"+part.id:n.id;
  const authored=part?.style??n;
  const base=part?.id==="query"?(r.id??r.path)!.replace(/\][.].*$/,"]"):pathOf({...a,field:""});
  const drivers=n.type==="motion"?s.channels(n):s.writers.get(key)??[];
  const range=visible(n)||n.type==="audio"?attempt(()=>s.window(n.id)):undefined;
  const at=attempt(()=>r.at!==undefined?s.time(r.at):range?.[0]??p.format.range[0]);
  const e=at&&s.at(at);
  const active=e&&range?attempt(()=>e.activeAt(n.id)):undefined;
  if(e&&active&&visible(n))attempt(()=>{
    const item=e.visual(n.id);
    if(item.behind&&!item.parent&&!item.view){
      const matte=e.node(item.behind);
      if(matte.type==="matte")new Picture(s).object(e,e.visual(matte.clip),false,undefined,[item]);
    }else if(item.type==="video"&&item.cutout)new Picture(s).object(e,item);
  });
  const effective=e&&attempt(()=>a.field==="outline"||a.field==="coverage"?geometry(e,a,a.field):valueAt(e,a));
  const text=n.type==="text"?s.layout(n.id):undefined;
  const requirements=attempt(()=>related(s,n.id));
  for(const [requestId,items] of Object.entries(requirements??{})){
    if(!items.some(item=>item.state==="pending")||diagnostics.some(d=>d.requestId===requestId))continue;
    diagnostics.push({severity:"info",code:"evidence_pending",requestId,node:n.id,
      observed:items[0].domain,message:"This input has no prepared observations."});
  }
  const clip=mediaNode(n)&&range?attempt(()=>{
    const occurrence=s.occurrence(n.id),domain=sourceDomain(occurrence,range);
    return {start:n.id+".start",end:n.id+".end",output:range,source:domain,
      anchors:s.list.filter(item=>evidence(item)&&item.clip===n.id).map(item=>({
        id:item.id,type:item.type,...item.type==="track"?{part:item.part}:{},evidence:bindingEvidence(s,item.id)})),
      speech:speech(s,occurrence,domain,range)};
  }):undefined;
  const result={node:n,part,authored,at,range,active,effective,clip,origin:p.origins?.[n.id],
    outputs:n.type==="use"?Object.keys(p.origins??{}).filter(k=>p.origins![k].instance===n.id):undefined,
    source:attempt(()=>source(s,n)),evidence:requirements,
    dependents:s.list.filter(item=>links(item).has(n.id)).map(item=>item.id),
    ...paths(s,a,base),
    relationships:[...s.relationships.targets.get(key)??[]].flatMap(field=>
      s.relationships.bindings.get(key+"."+field)!.map(({relation,slot})=>({relation,slot:slot.key}))),
    drivers:drivers.map(d=>({channel:d,keys:attempt(()=>s.driver(d).keys)})),
    parts:part?undefined:s.parts.get(n.id),
    text:text&&(part?select(text,part.kind,part.index):{size:text.size,glyphs:text.glyphs.length,words:text.words.length,box:text.box}),
    observation:e&&evidence(n)&&r.at!==undefined?attempt(()=>sample(e,n.id)):undefined,
    box:e&&active&&visible(n)?attempt(()=>boundsAt(e,e.visual(n.id),part)):undefined};
  return {diagnostics,result};
}

function expressionValue(s:Session,source:string,at:Rat){
  const e=s.at(at),expr=parseValue(source);
  function property(path:string){
    const {path:base,component}=splitComponent(cuePath(s.p,path));
    const a=address(s.p,base);
    const x=a.field==="xy"&&s.p.nodes[a.owner].type==="track"?tracked(e,a.owner).xy:
      a.field==="outline"||a.field==="coverage"?geometry(e,a,a.field):valueAt(e,a);
    if(component===undefined)return x;
    if(!Array.isArray(x)||component>=x.length)fail("value_shape","Missing vector component.",{address:path});
    return x[component];
  }
  return located(expr.span,()=>{
    const v=evaluate(expr,{
      fps:s.p.format.fps,resolve:t=>s.time(t),read:property,lift:(track,scene)=>atDepth(e,track,scene),
      lookup:name=>{
        if(name==="t"&&!Object.hasOwn(s.p.nodes,name))return at;
        if(!Object.hasOwn(s.p.nodes,name)&&!Object.hasOwn(s.p.aliases??{},name))
          fail("unknown_name","Unknown Cue name.",{observed:name});
        return new Ref(s.p.aliases?.[name]??name);
      },
      geometry:(name,args)=>geometryCall(e,name,args.map(arg=>
        typeof arg==="string"&&/\.(pos|position)(\.[xyz])?$/.test(arg)?property(arg):arg))
    });
    if(v instanceof Ref)return property(v.path);
    if(v instanceof Moment)return s.time(v.instant());
    return plain(v);
  });
}

export async function measure(s:Session,r:Query,signal?:AbortSignal):Promise<Record<string,unknown>> {
  if(r.expression!==undefined){
    if(r.id||r.path||r.what||r.scene||r.range||r.point)fail("query_invalid","Supply an expression and optional at only.");
    const at=r.at===undefined?s.p.format.range[0]:s.time(r.at);
    return {at,value:expressionValue(s,r.expression,at)};
  }
  if(r.what==="at_depth"){
    if(!r.id||!r.scene||r.at===undefined||r.range||r.path||r.point)
      fail("query_invalid","Supply a track id, scene and at for at_depth.");
    const e=s.at(s.time(r.at)),lift=atDepth(e,r.id,r.scene);
    return {...lift,output:cameraPoint(e,r.scene,lift.position).xy};
  }
  if(r.scene)fail("query_invalid","Only at_depth takes a scene parameter.");
  if(r.what==="context"||r.what==="legibility"){
    if(!r.id||!!r.range===(r.at!==undefined)||r.point||r.path)
      fail("query_invalid","Use a video ID with a project range or a single instant for context.");
    return r.what==="legibility"?legibility(s,r.id,r.range,signal):context(s,r.id,r.range,r.at,signal);
  }
  if(r.range)fail("query_invalid","Only context accepts a measurement range.");
  if(r.what==="plan"||r.what==="time") {
    if(r.id||r.path||r.point||r.at===undefined)fail("query_invalid","Use at alone for a plan or time measurement.");
    const at=s.time(r.at);
    if(r.what==="time")return {at,frame:tick(at,s.p.format.fps),sample:tick(at)};
    if(!contains(s.p.format.range,at))fail("render_range","Measure a frame within the project.");
    const {plan}=new Picture(s).frame(at);
    return {at,plan,digest:hash(plan)};
  }
  const a=selected(s,r),n=getNode(s.p,a.owner);
  const what=r.what??(a.field==="outline"||a.field==="coverage"?a.field:a.field?"value":evidence(n)?"track":n.type==="camera"?"projection":visible(n)?"box":"value");
  if(a.field&&what!=="value"&&what!==a.field||r.point&&what!=="projection")fail("query_invalid","Query and property disagree.");
  if(what==="words"||what==="pauses"||what==="transients") {
    if(r.at!==undefined||a.part)fail("query_invalid","Audio measurements cover the selected occurrence.");
    const data=measuredAudio(s,dialogue(s.p,n.id),what==="transients"?"transient":"speech");
    const {words,pauses,transients,...meta}=data;
    return {...meta,[what]:data[what]};
  }
  const at=r.at!==undefined?s.time(r.at):visible(n)?s.window(n.id)[0]:s.p.format.range[0],e=s.at(at);
  const base={id:n.id,at};
  switch(what) {
    case "value":return {...base,value:valueAt(e,a)};
    case "track":return {...base,...sample(e,n.id)};
    case "projection":return {...base,camera:camera(e,n.id),...(r.point?cameraPoint(e,n.id,r.point):{})};
    case "source": {
      if(n.type!=="video")fail("video_required","Measure the source presentation of a video.");
      return {...base,sample:e.source(n.id),matrix:sourceMatrix(e,e.node(n.id) as typeof n)};
    }
    case "box":case "outline":case "coverage":return {...base,...geometry(e,a,what)};
    default:fail("query_invalid","Unknown measurement.");
  }
}
