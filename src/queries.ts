import {contains, tick} from "./clock.js";
import {CueError,fail,type Diagnostic} from "./errors.js";
import {address,getNode,pathOf,links,controls,type Address} from "./direct.js";
import {dialogue,measuredAudio,selector} from "./anchors.js";
import {visible,evidence,fields,mediaNode,type Instant,type Node} from "./graph.js";
import {animatable,type Session,type Evaluation} from "./evaluation.js";
import {boundsAt,camera,cameraPoint,tracked,matrix,pieces,sourceMatrix} from "./geometry.js";
import {observation,identity} from "./observations.js";
import {Picture} from "./picture.js";
import {select} from "./ink/index.js";
import {hash} from "./io.js";

export interface Query {
  id?:string;path?:string;at?:Instant;point?:[number,number,number];
  what?:"box"|"words"|"pauses"|"transients"|"track"|"projection"|"plan"|"time"|"outline"|"coverage"|"source"|"value";
}
function selected(s:Session,r:Query) {
  if(r.id&&r.path)fail("query_invalid","Specify a single ID or path.");
  if(!(r.id||r.path))fail("id_required","Name an object or text selection.");
  return address(s.p,(r.id??r.path)!);
}
function read(x:unknown,field:string) {
  for(const key of field.replace(/\[(\d+)\]/g,".$1").split(".")) {
    if(!x||typeof x!=="object"||!Object.hasOwn(x,key))fail("path_invalid","No such effective property.",{address:field});
    x=(x as Record<string,unknown>)[key];
  }
  return x;
}
function source(s:Session,n:Node) {
  if(evidence(n)) {
    const {spec,asset}=identity(s,n);
    return {clip:n.clip,asset:asset.id,request:spec};
  }
  if(mediaNode(n)){
    const {asset,pieces,audio}=s.occurrence(n.id);
    return {asset:asset.id,digest:asset.digest,origin:asset.origin,pieces,audio,video:asset.video,sound:asset.audio};
  }
  if(n.type==="image")return s.p.assets[n.asset];
  if(n.type==="text")return s.p.fonts[(n.font??s.p.font)!];
}
function related(s:Session,id:string) {
  const seen=new Set<string>();
  const visit=(key:string)=>{
    if(seen.has(key))return;
    seen.add(key);
    const n=s.p.nodes[key];
    if(!n)return;
    if(mediaNode(n))for(const tag of ["speech:","transient:"])if(s.p.bindings[tag+key])seen.add(tag+key);
    for(const t of controls(n)) {
      const a=selector(t);
      if(a)seen.add((a.transient?"transient:":"speech:")+dialogue(s.p,a.clip));
    }
    for(const ref of links(n))visit(ref);
    for(const channel of s.list)if(channel.type==="motion"&&channel.target.startsWith(key+"."))visit(channel.id);
  };
  visit(id);
  return Object.fromEntries([...seen].filter(k=>s.p.bindings[k]||s.p.nodes[k]&&evidence(s.p.nodes[k]))
    .map(k=>[k,(s.p.bindings[k]??[]).map(ref=>s.p.artifacts[ref])]));
}
function sample(e:Evaluation,id:string) {
  const {artifact,sample,ref,clip}=observation(e,id);
  const position=sample.uv?{output:tracked(e,id).xy,unlocked:tracked(e,id,false).xy}:{};
  return {clip,artifact:artifact.digest,provider:artifact.method,source:ref,...sample,...position};
}
function valueAt(e:Evaluation,a:Address) {
  const n=e.node(a.owner);
  const v=a.part?{...n,...e.style(a.part)}:n;
  return a.field?read(v,a.field):v;
}
function geometry(e:Evaluation,a:Address,what:string) {
  const n=e.visual(a.owner);
  if(!e.activeAt(n.id))fail("object_inactive","Measure an instant in the visible interval.",{node:n.id,project:e.t});
  const box=boundsAt(e,n,a.part);
  if(what==="box")return {box};
  if(n.type==="group"&&n.mode!=="plate")fail("outline_unavailable","A group of surfaces has no single outline.",{node:n.id});
  const shapes=pieces(e,n,a.part);
  if(what==="outline")return {box,outlines:shapes.map(({matrix,outline,glyph})=>({matrix,outline,glyph}))};
  return {box,coverage:{source:pathOf({...a,field:"coverage"}),glyphs:shapes.map(p=>p.glyph),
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
    return {diagnostics,result:{schema,format,assets,fonts,font,nodes,order,parts,bindings,
      artifacts:Object.fromEntries([...new Set(Object.values(bindings).flat())].map(d=>[d,artifacts[d]]))}};
  }
  const a=selected(s,r),n=getNode(p,a.owner),part=a.part;
  const key=part?"@"+part.id:n.id;
  const authored=part?.style??n;
  const base=part?.id==="query"?(r.id??r.path)!.replace(/\][.].*$/,"]"):pathOf({...a,field:""});
  const drivers=n.type==="motion"?[n]:s.writers.get(key)??[];
  const range=visible(n)||n.type==="audio"?attempt(()=>s.window(n.id)):undefined;
  const at=attempt(()=>r.at!==undefined?s.time(r.at):range?.[0]??p.format.range[0]);
  const e=at&&s.at(at);
  const active=e&&range?attempt(()=>e.activeAt(n.id)):undefined;
  const effective=e&&attempt(()=>a.field==="outline"||a.field==="coverage"?geometry(e,a,a.field):valueAt(e,a));
  const text=n.type==="text"?s.layout(n.id):undefined;
  const result={node:n,part,authored,at,range,active,effective,
    source:attempt(()=>source(s,n)),evidence:related(s,n.id),
    writable:fields(n,!!part).map(k=>base+"."+k),animatable:animatable(n,!!part).map(k=>base+"."+k),
    drivers:drivers.map(d=>({channel:d,keys:attempt(()=>s.driver(d).keys)})),
    parts:part?undefined:s.parts.get(n.id),
    text:text&&(part?select(text,part.kind,part.index):{size:text.size,glyphs:text.glyphs.length,words:text.words.length,box:text.box}),
    observation:e&&evidence(n)&&r.at!==undefined?attempt(()=>sample(e,n.id)):undefined,
    box:e&&active&&visible(n)?attempt(()=>boundsAt(e,e.visual(n.id),part)):undefined};
  return {diagnostics,result};
}

export function measure(s:Session,r:Query):Record<string,unknown> {
  if(r.what==="plan"||r.what==="time") {
    if(r.id||r.path||r.point||r.at===undefined)fail("query_invalid","Use at alone for a plan or time measurement.");
    const at=s.time(r.at);
    if(r.what==="time")return {at,frame:tick(at,s.p.format.fps),sample:tick(at)};
    if(!contains(s.p.format.range,at))fail("render_range","Measure a frame within the project.");
    const {plan}=new Picture(s).frame(at);
    return {at,plan,digest:hash(plan)};
  }
  const a=selected(s,r),n=getNode(s.p,a.owner);
  const what=r.what??(a.field==="outline"||a.field==="coverage"?a.field:a.field?"value":evidence(n)?"track":n.type==="camera"?"projection":"box");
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
