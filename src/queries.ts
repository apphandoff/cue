import {fail,CueError} from "./errors.js";
import {type Project,type Node,head,readBlob} from "./project.js";
import {sessionFor} from "./picture.js";
import {writable,ordered,direct,fieldType,node} from "./addresses.js";
import {expression,addrKey,type Address,obj,mapExpr,type Expr} from "./language.js";
import {isSpeech,audioTask,boundAudio,audioData,resolveAnchor} from "./anchors.js";
import {dependencies} from "./compile.js";
import {contains,tick,cmp,type Rat,type Range} from "./clock.js";
import {isVision,visionData} from "./observations.js";
import {validate} from "./validate.js";
import {type Evaluation,type Session} from "./evaluation.js";
import {type Datum,isTime,isHandle,isOutline,seconds} from "./values.js";
import {type Geometry} from "./geometry.js";
import {select} from "./ink/index.js";
import {sourceAt} from "./editorial.js";
import {hash} from "./io.js";

export interface Query {
  id?:string;cursor?:string|number;limit?:number;at?:string|Rat;path?:string;expr?:string;
  range?:[string|Rat,string|Rat];
}
function page<T>(list:T[],q:Query){
  const at=Number(q.cursor??0),limit=q.limit??50;
  if(!Number.isInteger(at)||at<0||!Number.isInteger(limit)||limit<1||limit>1000)
    fail("pagination","Expected a nonnegative cursor and a limit from 1 to 1000.");
  return {rows:list.slice(at,at+limit),count:list.length,nextCursor:at+limit<list.length?String(at+limit):null};
}
function values(x:unknown):unknown{
  if(isTime(x))return x.time;
  if(Array.isArray(x))return x.map(values);
  if(x&&typeof x==="object")return Object.fromEntries(Object.entries(x).map(([k,v])=>[k,values(v)]));
  return x;
}
export function inspect(dir:string,p:Project,q:Query){
  const session=sessionFor(dir,p),e=session.base();
  if(!q.id){
    const {rows,count,nextCursor}=page(session.list.filter(n=>n.origin.author==="agent"&&!n.origin.slot),q);
    const pending=[...session.list].filter(n=>(isVision(n)||isSpeech(n.op))&&!p.bindings[n.id]&&!p.anchors[n.id]).map(n=>n.id);
    return {schema:p.schema,id:p.id,rev:p.rev,format:p.format,font:p.font,assets:p.assets,fonts:p.fonts,
      roots:rows.map(n=>({id:n.id,kind:n.kind,op:n.op,parent:direct(n.p.parent)??null,order:n.order})),
      tools:Object.keys(p.tools),bindings:p.bindings,pending,count,nextCursor};
  }
  const id=q.id;
  if(Object.hasOwn(p.assets,id))return {asset:p.assets[id]};
  if(Object.hasOwn(p.fonts,id))return {font:p.fonts[id]};
  if(Object.hasOwn(p.tools,id))return {tool:p.tools[id]};
  let a:Address;
  if(Object.hasOwn(p.nodes,id))a=[id,null];
  else if(Object.hasOwn(p.parts,id))a=[p.parts[id].owner,id];
  else {
    const request=Object.values(p.nodes).find(n=>isSpeech(n.op)&&audioTask(e,n).id===id);
    a=request?[request.id,null]:e.reference(expression(id));
  }
  const n=e.node(a[0]);
  const result:Record<string,unknown>={id:n.id,node:n,address:a,writable:writable(p,a),slots:n.slots,
    parts:Object.values(p.parts).filter(x=>x.owner===n.id),dependencies:[...dependencies(n)],
    dependents:session.list.filter(other=>other.id!==n.id&&dependencies(other).has(n.id)).map(x=>x.id),
    drivers:[...session.writers.values()].flat().filter(w=>w.address[0]===n.id&&(!a[1]||w.address[1]===a[1]))
      .map(w=>({id:w.channel.id,path:writable(p,w.address),rank:w.rank,mode:w.mode,fields:w.channel.p})),
    overrides:Object.fromEntries(Object.entries(p.overrides).filter(([key])=>JSON.parse(key)[0]===n.id||JSON.parse(key)[0].startsWith(n.id+"/"))),
    binding:p.anchors[n.id]??p.bindings[n.id],evidence:p.artifacts[p.bindings[n.id]]};
  if(n.op==="compose.text"&&!n.memberOp){
    const l=e.layout(n.id);
    const part=a[1]&&p.parts[a[1]];
    if(part)result.selection=select(l,part.kind,part.index);
    const {rows,count,nextCursor}=page(l.glyphs,q);
    result.layout={box:l.box,advance:l.advance,baseline:l.baseline,em:l.size,lines:l.lines,chars:l.chars,words:l.words,
      glyphs:rows.map(({outline,...g})=>({...g,contours:outline.contours.length})),count,nextCursor};
  }
  if(isSpeech(n.op)){
    const task=audioTask(e,n);
    const bound=p.artifacts[p.anchors[n.id]?.anchor[2]]??boundAudio(p,task);
    if(!bound)return {...result,pending:task.id,domain:task.domain,source:task.source};
    const data=audioData(dir,p,bound);
    const {rows,count,nextCursor}=page(data.tokens,q);
    Object.assign(result,{request:task.id,evidence:bound,provider:data.provider,state:data.state,tokens:rows,sampleRate:data.sampleRate,
      voice:data.voice,pauses:data.pauses,transients:page(data.transients,q).rows,count,nextCursor,unresolved:data.unresolved});
  }
  if(isVision(n)){
    if(!p.bindings[n.id])return {...result,pending:n.id};
    const art=visionData(e,n.id);
    const {rows,count,nextCursor}=page(art.samples,q);
    Object.assign(result,{samples:rows,count,nextCursor,method:art.method,provenance:art.provenance,basis:art.basisID,limitations:art.limitations,ref:art.ref});
  }
  if(n.op==="footage"||n.op==="sound"){
    try{
      const {asset,...mapped}=e.occurrence(n.id);
      result.mapping={...mapped,asset:asset.id};
    }catch(err){if(!(err instanceof CueError)||err.code!=="evidence_pending")throw err;result.pending=err.diagnostic.requestId}
  }
  return result;
}
function samples(e:Evaluation){
  return [...e.session.occurrences.values()].filter(o=>o.asset.video&&contains([o.at,o.end],e.t)).map(o=>({
    occurrence:o.id,...sourceAt(o,e.t),...e.source(o.id)
  }));
}
function unit(e:Evaluation,x:Expr,y:Datum){
  if(isTime(y))return "s";
  if(isOutline(y))return "local";
  if(obj(x)&&"call" in x&&["box","project"].includes(x.call))return "px";
  if(obj(x)&&"ref" in x&&x.sel?.length){
    const a=e.reference(x),type=fieldType(e.node(a[0]),a[2],a[1]);
    if(type==="angle")return "deg";
    if(type==="color"||type==="paint")return typeof y==="string"?"sRGB":"linear";
    if(type==="px"||type==="px2"||a[2]==="xy")return "px";
    if(["position","length","size"].includes(type??""))return e.spatial(a[0])?"u":"px";
  }
  return typeof y==="number"?"scalar":typeof y;
}
export function query(dir:string,p:Project,q:Query,explain:boolean){
  const session=sessionFor(dir,p),instant=q.at!=null?session.base().requestTime(q.at):p.format.range[0];
  const e=session.at(instant);
  const raw=explain?q.path:q.expr;
  if(!raw)fail("query_missing","Supply a read-only expression or property path.");
  const expr=expression(raw);
  session.tracing=explain;
  const a=explain?e.reference(expr):undefined;
  const y=e.expr(expr);
  const units=unit(e,expr,y);
  const result:Record<string,unknown>={value:values(y),at:instant,units,basis:units==="u"?"scene":"project",sourceSamples:samples(e)};
  if(isTime(y))result.sample=tick(y.time);
  if(a){
    const n=e.node(a[0]),trace=session.trace,step=trace.filter(s=>s.canonical[0]===a[0]&&s.canonical[1]===a[1]&&s.canonical[2]===a[2]).at(-1);
    const drivers=session.writers.get(addrKey(a.slice(0,3) as Address))??[];
    const involved=new Set<string>(),visit=(id:string)=>{
      if(involved.has(id))return;
      involved.add(id);
      const item=e.node(id);for(const dep of dependencies(item))visit(dep);
    };
    visit(n.id);for(const w of drivers)visit(w.channel.id);
    const anchors=[...involved].filter(id=>p.anchors[id]).map(id=>({id,binding:p.anchors[id],mapped:resolveAnchor(e,e.node(id)).time}));
    Object.assign(result,{path:raw,canonical:a,trace:values(trace),authored:step?.authored,base:values(step?.base),
      drivers:values(step?.drivers??[]),maskedBy:drivers.filter(w=>w.mode==="replace").map(w=>w.channel.id),anchors,
      writable:[writable(p,a),...drivers.flatMap(w=>[w.channel.id+".at",w.channel.id+".keys"])]});
    if(n.kind==="object"&&n.op!=="sound")result.matrix=(session.geometry as Geometry).matrix(e,n.id);
  }
  return result;
}
