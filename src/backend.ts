import path from "node:path";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {checkAbort,CueError,fail,type Diagnostic,type Progress,type StatusCode} from "./errors.js";
import {type Project,type Descriptor,type FormatInput,readProject,head,checkBase,newProject,publish,register,verifyAssets} from "./project.js";
import {type Rat,type Range,intersect,cmp,max} from "./clock.js";
import {checked,id,instant,literalTime,scalar,mediaNode,visible} from "./graph.js";
import {applyDirect,mutationSchema,links,controls,type GraphMutation} from "./direct.js";
import {inputsFor} from "./inputs.js";
import {selector,dialogue,pinAnchors} from "./anchors.js";
import {Session} from "./evaluation.js";
import {validate} from "./validate.js";
import {explainFailure} from "./diagnostic-support.js";
import {Compiler} from "./cue/compiler.js";
import {cuePath} from "./cue/values.js";
import {inspect,measure,explain,type Query} from "./queries.js";
import {render,type RenderRequest} from "./render.js";
import {prepare,prepareLocal,invalidate,type PrepareRequest} from "./prepare.js";

export type {Project,Descriptor,FormatInput,GraphMutation,Diagnostic,Range,Rat};
export type Operation="create"|"apply"|"prepare"|"inspect"|"explain"|"measure"|"render";
export interface Request extends Query,Partial<PrepareRequest>,Partial<RenderRequest>,GraphMutation {
  op:Operation;source?:string;root?:string;requestId?:string;base?:number;rev?:number;
  assets?:Record<string,Descriptor>;fonts?:Record<string,Descriptor>;format?:FormatInput;font?:string;
}
export type ExecuteRequest=Request;
export interface ProgressEvent {requestId:string;stage:string;completed:number;total?:number;unit:string;cancellable:boolean}
export interface ExecuteOptions {signal?:AbortSignal;onProgress?:(x:ProgressEvent)=>void}
export interface Reply {
  ok:boolean;op:string;rev:number|null;state:"ready"|"pending"|"partial"|"rejected"|"failed"|"cancelled";
  result:Record<string,unknown>|null;diagnostics:Diagnostic[];exitCode:0|StatusCode;
}
const ready=(op:string,rev:number|null,result:Record<string,unknown>,diagnostics:Diagnostic[]=[],state:Reply["state"]="ready"):Reply=>
  ({ok:true,op,rev,state,result,diagnostics,exitCode:0});
function diagnostic(error:unknown):{code:StatusCode;d:Diagnostic}{
  if(error instanceof CueError)return {code:error.status,d:error.diagnostic};
  const e=error as Error&{code?:string;node?:string;observed?:unknown;repair?:string};
  if(e?.name==="AbortError")return {code:130,d:{code:"cancelled",message:"Operation cancelled.",severity:"error"}};
  if(e&&["InkError","MotionError","SoundError","VisionError"].includes(e.name)){
    const id=e.code??"resource_error";
    const code=/missing|evidence|provider|support|runtime|model|unavailable|changed|lost|unknown|version/.test(id)?3:/failed|corrupt|decode|overflow/.test(id)?4:2;
    return {code,d:{code:id,message:e.message,severity:"error",node:e.node,observed:e.observed,repair:e.repair}};
  }
  if(e?.code==="ENOENT")return {code:3,d:{code:"resource_missing",severity:"error",message:"A requested resource is not available.",repair:"Check file paths and installed runtime dependencies."}};
  if(e?.name==="SyntaxError")return {code:2,d:{code:"json_invalid",severity:"error",message:"Expected well-formed JSON."}};
  return {code:4,d:{code:"execution_failed",severity:"error",message:e?.message??"The operation failed.",observed:e?.stack}};
}
export function rejected(op:string,rev:number|null,error:unknown):Reply{
  const {code,d}=diagnostic(error);
  return {ok:false,op,rev,state:code===130?"cancelled":code===4?"failed":"rejected",result:null,diagnostics:[d],exitCode:code};
}

const integer=z.number().int().nonnegative(),str=z.string().min(1),size=z.tuple([scalar,scalar]);
const interval=z.tuple([literalTime,literalTime]);
const format=z.strictObject({size:size.optional(),fps:size.optional(),range:interval.optional(),
  audioHz:scalar.optional(),primaries:str.optional(),transfer:str.optional(),seed:scalar.optional(),background:str.optional()});
const font=z.strictObject({kind:z.literal("font").optional(),path:str.optional(),fontPackage:str.optional(),
  weight:scalar.optional(),style:z.enum(["normal","italic"]).optional(),subset:str.optional(),face:integer.optional(),
  variations:z.record(str,scalar).optional(),fallback:z.array(id).optional()})
  .refine(x=>!!x.path!==!!x.fontPackage,"Choose a font path or a font package.");
const file=z.strictObject({kind:z.enum(["video","audio","image"]).optional(),path:str,videoStream:integer.optional(),
  audioStream:integer.optional(),color:z.strictObject({transfer:str.optional(),primaries:str.optional(),matrix:str.optional(),
    range:str.optional(),chroma:str.optional(),provenance:str.optional()}).optional()});
const fields={requestId:str.optional()};
const query={...fields,rev:integer.optional(),at:instant.optional(),id:str.optional(),path:str.optional()};
const delivery={...fields,rev:integer,out:str,op:z.literal("render")};
const cache=z.enum(["off","use","refresh"]).optional();
const requests=z.discriminatedUnion("op",[
  z.strictObject({...fields,op:z.literal("create"),root:str.optional(),format:format.optional(),font:id.optional(),
    assets:z.record(id,z.union([file,font])).optional(),fonts:z.record(id,font).optional()}),
  z.strictObject({...fields,op:z.literal("apply"),base:integer,source:z.string().optional(),...mutationSchema.shape}),
  z.strictObject({...fields,op:z.literal("prepare"),base:integer,targets:z.array(str).min(1),range:interval,
    language:str.optional(),allowRemote:z.array(z.literal("speech")).optional()}),
  z.strictObject({...query,op:z.literal("inspect")}),
  z.strictObject({...fields,op:z.literal("explain"),rev:integer.optional(),path:str,at:instant}),
  z.strictObject({...query,op:z.literal("measure"),expression:str.optional(),range:interval.optional(),scene:id.optional(),what:z.enum(["at_depth","context","legibility","box","words","pauses","transients","track","projection",
    "plan","time","outline","coverage","source","value"]).optional(),point:z.tuple([scalar,scalar,scalar]).optional()}),
  z.discriminatedUnion("kind",[
    z.strictObject({...delivery,cache,kind:z.literal("mp4"),size:size.optional(),range:interval.optional(),transfer:z.literal("bt709").optional(),
      lossless:z.boolean().optional(),verify:z.boolean().optional()}),
    z.strictObject({...delivery,cache,kind:z.literal("wav"),range:interval.optional()}),
    z.strictObject({...delivery,kind:z.literal("png"),size:size.optional(),at:instant,transfer:z.enum(["srgb","bt709"]).optional()})
  ])
]);
function affected(candidate:Session,old:Project,paths:string[]) {
  const {dir,p}=candidate;
  const ids=new Set(paths.map(key=>key.split(".")[0])),ranges:Range[]=[];
  for(const project of [old,p]){
    const s=project===p?candidate:new Session(dir,project);
    const readers=new Map<string,string[]>();
    for(const dep of s.list)for(const ref of links(dep)){
      if(!readers.has(ref))readers.set(ref,[]);
      readers.get(ref)!.push(dep.id);
    }
    for(const key of ids) {
      const n=project.nodes[key];
      if(n?.type==="motion"||n?.type==="property_relationship"||n?.type==="depth_blur"||n?.type==="world_light")ids.add(n.target.split(".")[0]);
      if(n?.type==="distribute_collection")ids.add(n.items.split(".")[0]);
      if(n?.type==="use")for(const [id,o] of Object.entries(project.origins??{}))if(o.instance===n.id)ids.add(id);
      if(n?.type==="collection")for(const {ref} of n.slots)ids.add(ref);
      for(const reader of readers.get(key)??[])ids.add(reader);
      if(n&&mediaNode(n))for(const dep of s.list) {
        if(controls(dep).some(t=>{const a=selector(t);return a&&dialogue(project,a.clip)===key}))ids.add(dep.id);
      }
    }
    for(const id of ids) {
      const n=project.nodes[id];
      if(!n||!visible(n)&&n.type!=="audio")continue;
      try{
        const range=intersect(s.window(id),p.format.range);
        if(range)ranges.push(range);
      }catch(err){if(err instanceof CueError&&err.status===3)ranges.push(p.format.range);else throw err}
    }
  }
  const merged:Range[]=[];
  for(const range of ranges.sort((a,b)=>cmp(a[0],b[0]))){
    const last=merged.at(-1);
    if(last&&cmp(last[1],range[0])>=0)last[1]=max(last[1],range[1]);
    else merged.push([...range]);
  }
  return {nodes:[...ids],ranges:merged};
}
export async function execute(directory:string,input:Request,opt:ExecuteOptions={}):Promise<Reply> {
  const dir=path.resolve(directory);
  const op=typeof input?.op==="string"?input.op:"request";
  let rev:number|null=null;
  try{
    checkAbort(opt.signal);
    rev=head(dir)?.rev??null;
    if(!["create","apply","prepare","inspect","explain","measure","render"].includes(op))fail("operation_unsupported","Use create, apply, prepare, inspect, explain, measure or render.",{observed:op});
    if((op==="prepare"||op==="apply")&&input.base===undefined)fail("base_required","Supply an explicit base revision.");
    if(op==="render"&&input.rev===undefined)fail("revision_required","Render a pinned revision.");
    const r=checked(requests,input,"request_invalid");
    const requestId=r.requestId??randomUUID(),signal=opt.signal;
    const progress:Progress=(stage,completed,total,unit="items")=>opt.onProgress?.({requestId,stage,completed,total,unit,cancellable:true});
    if(r.op==="create"){
      checkBase(dir,null);
      const declaredFonts=Object.keys(r.fonts??{});
      const defaultFont=r.font??declaredFonts[0]??"body";
      const p=newProject(r.format,defaultFont),inputs:Record<string,Descriptor>={...r.assets};
      if(!declaredFonts.length&&!r.font)
        inputs.body={kind:"font",fontPackage:"@fontsource-variable/space-grotesk",weight:700};
      for(const [name,d] of Object.entries(r.fonts??{})){
        if(Object.hasOwn(inputs,name))fail("alias_exists","Asset and font aliases must be unique.",{node:name});
        inputs[name]={...d,kind:"font"};
      }
      const changed=await register(dir,p,inputs,path.resolve(r.root??"."),signal);
      rev=await publish(dir,p,{base:null,op,changed,patch:r},signal);
      return ready(op,rev,{format:p.format,assets:p.assets,fonts:p.fonts,font:p.font});
    }
    if("base" in r)checkBase(dir,r.base);
    const old=readProject(dir,"base" in r?r.base:r.rev);
    rev=old.rev;
    if(r.op==="render") {
      const {result,diagnostics}=await render(dir,old,r,{signal,progress});
      return ready(op,rev,result,diagnostics);
    }
    await verifyAssets(old,signal,new Set(Object.keys(old.fonts)));
    if(r.op==="apply") {
      if(r.source!==undefined&&Object.keys(mutationSchema.shape).some(k=>Object.hasOwn(r,k)))
        fail("mutation_conflict","Supply Cue source or a direct mutation in one request.");
      const compiler=r.source===undefined?undefined:new Compiler(dir,old);
      const mutation=compiler?compiler.compile(r.source!):{add:r.add as GraphMutation["add"],set:r.set,remove:r.remove,unset:r.unset,aliases:r.aliases,maskedBase:r.maskedBase};
      try{
        const {project:p,patch,changed,masked}=applyDirect(old,mutation);
        let s=new Session(dir,p);
        invalidate(s);
        const prepared=await prepareLocal(s,compiler?.local,{signal,progress});
        if(prepared.length)s=new Session(dir,p);
        let diagnostics:Diagnostic[];
        try{diagnostics=validate(s)}
        catch(err){
          try{explainFailure(s,err,signal)}
          catch{checkAbort(signal)} // A second invalid dependency cannot replace the first failure.
          throw err;
        }
        if(compiler)pinAnchors(s,p.order);
        const impact=affected(s,old,changed);
        const dependencies=Object.fromEntries(inputsFor(s,impact.nodes.filter(id=>p.nodes[id])).map(({key})=>[key,p.bindings[key]??[]]));
        rev=await publish(dir,p,{op,base:r.base,changed,patch:{...patch,dependencies},affected:impact},signal);
        return ready(op,rev,{changed,affected:impact,patch:{op,base:r.base,...patch},dependencies,
          ...prepared.length?{prepared}:{},...masked.length?{masked}:{}},diagnostics,diagnostics.length?"pending":"ready");
      }catch(error){compiler?.annotate(error);throw error}
    }
    const s=new Session(dir,old);
    if(r.op==="explain")return ready(op,rev,explain(s,cuePath(s.p,r.path),r.at));
    if(r.op==="prepare") {
      const next=await prepare(s,r,{signal,progress});
      return ready(op,next.rev,next.result,next.diagnostics,next.diagnostics.length?"partial":"ready");
    }
    if(r.op==="inspect") {
      const {result,diagnostics}=inspect(s,r);
      return ready(op,rev,result,diagnostics,diagnostics.length?"partial":"ready");
    }
    const data=await measure(s,r,signal);
    const incomplete=data.state==="partial"||data.state==="silent";
    return ready(op,rev,data,incomplete?[{severity:"warning",code:data.state==="silent"?"speech_silent":"evidence_partial",
      message:"Only the reported intervals have observations.",observed:data.gaps}]:[],incomplete?"partial":"ready");
  }catch(error){return rejected(op,rev,error)}
}
