import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {checkAbort,CueError,fail,type Diagnostic,type Progress,type StatusCode} from "./errors.js";
import {hash,stable} from "./io.js";
import {type Project,type Descriptor,type FormatInput,readProject,head,checkBase,newProject,publish,register,verifyAssets} from "./project.js";
import {type Rat,type Range,intersect,cmp,min,max} from "./clock.js";
import {type Address} from "./language.js";
import {writable} from "./addresses.js";
import {constructors,expressions} from "./catalog.js";
import {type Patch,compile} from "./compile.js";
import {sessionFor,layoutResolver} from "./picture.js";
import {validate} from "./validate.js";
import {inspect,query,type Query} from "./queries.js";
import {type RenderRequest} from "./render.js";
import {prepare,status,cancel,renderJob,type PrepareRequest,type Job} from "./jobs.js";
import {checkBinaries} from "./media/ffprobe.js";
import {visionCapabilities} from "./vision/index.js";
import {shapingRuntime} from "./ink/index.js";

export type {Project,Descriptor,FormatInput,Patch,Address,Diagnostic,Range,Rat};
export type Operation="capabilities"|"create"|"register"|"apply"|"prepare"|"status"|"cancel"|"resume"|"inspect"|"measure"|"explain"|"render"|"restore";
export interface Request extends Query,Partial<PrepareRequest>,Partial<RenderRequest> {
  op:Operation;root?:string;requestId?:string;base?:number;rev?:number;fromRev?:number;
  assets?:Record<string,Descriptor>;format?:FormatInput;font?:string;
  cue?:string;file?:string;patch?:Patch;job?:string;
}
export type ExecuteRequest=Request;
export interface ProgressEvent {requestId:string;stage:string;completed:number;total?:number;unit:string;cancellable:boolean}
export interface ExecuteOptions {signal?:AbortSignal;onProgress?:(x:ProgressEvent)=>void}
export interface Reply {
  ok:boolean;op:string;rev:number|null;state:"ready"|"pending"|"partial"|"rejected"|"failed"|"cancelled";
  result:Record<string,unknown>|null;diagnostics:Diagnostic[];exitCode:0|StatusCode;
}
const ops:Operation[]=["capabilities","create","register","apply","prepare","resume","cancel","status","inspect","measure","explain","render","restore"];
const ready=(op:string,rev:number|null,result:Record<string,unknown>,diagnostics:Diagnostic[]=[],state:Reply["state"]="ready"):Reply=>
  ({ok:true,op,rev,state,result,diagnostics,exitCode:0});
function diagnostic(error:unknown):{code:StatusCode;d:Diagnostic}{
  if(error instanceof CueError)return {code:error.status,d:error.diagnostic};
  const e=error as Error&{code?:string;node?:string;observed?:unknown;repair?:string};
  if(e?.name==="AbortError")return {code:130,d:{code:"cancelled",message:"Operation cancelled.",severity:"error"}};
  if(e&&["InkError","MotionError","SoundError","VisionError","OpticsError"].includes(e.name)){
    const id=e.code??"resource_error";
    const code=/missing|evidence|provider|support|runtime|model|unavailable|changed|lost|unknown|version/.test(id)?3:/failed|corrupt|decode|overflow/.test(id)?4:2;
    return {code,d:{code:id,message:e.message,severity:"error",node:e.node,observed:e.observed,repair:e.repair}};
  }
  if(e?.code==="ENOENT")return {code:3,d:{code:"resource_missing",severity:"error",message:"A requested resource is not available.",repair:"Check file paths and installed runtime dependencies."}};
  if(e?.name==="SyntaxError")return {code:2,d:{code:"json_invalid",severity:"error",message:"Expected well-formed JSON."}};
  return {code:4,d:{code:"execution_failed",severity:"error",message:e?.message??"The operation failed."}};
}
export function rejected(op:string,rev:number|null,error:unknown):Reply{
  const {code,d}=diagnostic(error);
  return {ok:false,op,rev,state:code===130?"cancelled":code===4?"failed":"rejected",result:null,diagnostics:[d],exitCode:code};
}
function receipt(job:Job){
  const {request,pid,...rest}=job;
  return {...rest,job:job.id};
}
function affected(dir:string,old:Project,p:Project,ids:string[]){
  const ranges:Range[]=[];
  for(const project of [old,p]){
    const env=sessionFor(dir,project),e=env.base();
    for(const id of ids){
      const n=project.nodes[id];
      if(!n||n.kind!=="object"&&n.op!=="transition"||n.memberOp)continue;
      try{const live=intersect(e.window(id),p.format.range);if(live)ranges.push(live)}
      catch(err){if(err instanceof CueError&&err.status===3)ranges.push(p.format.range);else throw err}
    }
  }
  const merged:Range[]=[];
  for(const interval of ranges.sort((a,b)=>cmp(a[0],b[0]))){
    const last=merged.at(-1);
    if(last&&cmp(last[1],interval[0])>=0)last[1]=max(last[1],interval[1]);
    else merged.push([...interval]);
  }
  return {nodes:ids,ranges:merged};
}
async function capabilities(signal?:AbortSignal){
  const [binaries,vision]=await Promise.all([checkBinaries().catch(()=>null),visionCapabilities({signal})]);
  return {version:"1.0.0",schema:"cue/1",ops,constructors,expressions,
    units:["s","ms","f","samples","px","deg","u","m","mm","em","dB","rad","Hz"],
    delivery:{png:["srgb","bt709"],wav:"stereo PCM float32 at 48000 Hz",mp4:"H.264 BT.709 limited 4:2:0 with optional AAC"},
    prerequisites:{binaries,chromiumInstalled:fs.existsSync(process.env.CUE_CHROMIUM_PATH??chromium.executablePath()),
      graphics:"WebGL2 with highp, EXT_color_buffer_float and multisample RGBA16F",shaping:shapingRuntime,vision,
      speech:{default:"local",local:"Python 3.11, Whisper, Silero and English CTC",groq:{configured:!!process.env.GROQ_API_KEY,scope:"speech"}}}};
}

/** All mutations follow one snapshot transaction. Rendering and queries pin once and never write HEAD. */
export async function execute(projectDir:string,request:Request,options:ExecuteOptions={}):Promise<Reply>{
  const op=request?.op??"unknown";
  let rev:number|null=null;
  try{
    if(!ops.includes(op))fail("operation_unknown","Unknown Cue operation.",{observed:op,required:ops});
    const dir=path.resolve(projectDir),root=path.resolve(request.root??process.cwd()),signal=options.signal;
    const requestId=request.requestId??randomUUID();
    const progress:Progress=(stage,completed,total,unit="tasks")=>options.onProgress?.({requestId,stage,completed,total,unit,cancellable:stage!=="published"});
    checkAbort(signal);
    if(op==="capabilities")return ready(op,null,await capabilities(signal));
    rev=head(dir)?.rev??null;
    if(op==="create"){
      checkBase(dir,null);
      const p=newProject(request.format,request.font);
      const changed=await register(dir,p,request.assets??{},root,signal);
      rev=await publish(dir,p,{op,base:null,changed},signal);
      return ready(op,rev,{revision:rev,id:p.id,format:p.format,assets:[...Object.keys(p.assets),...Object.keys(p.fonts)]});
    }
    if(op==="cancel"||op==="status"){
      const job=(op==="cancel"?cancel:status)(dir,request.job!);
      return ready(op,rev,receipt(job),[],job.state);
    }
    if(["apply","register","restore","prepare","resume"].includes(op)){
      const base=request.base!;
      checkBase(dir,base);
      const p=readProject(dir,base);
      if(op==="register"){
        const changed=await register(dir,p,request.assets??{},root,signal);
        rev=await publish(dir,p,{base,op,changed},signal);
        return ready(op,rev,{revision:rev,changed,assets:Object.keys(p.assets)});
      }
      if(op==="restore"){
        if(!Number.isSafeInteger(request.fromRev))fail("revision_required","Choose a source revision.");
        const from=readProject(dir,request.fromRev);
        await verifyAssets(from,signal);
        rev=await publish(dir,from,{base,op,fromRev:request.fromRev,changed:[["project",null]]},signal);
        return ready(op,rev,{revision:rev,fromRev:request.fromRev});
      }
      if(op==="apply"){
        const inputs=[request.cue,request.file,request.patch].filter(x=>x!==undefined);
        if(inputs.length!==1)fail("apply_input","Supply exactly one Cue block, file, or canonical patch.");
        const input=request.file!==undefined?fs.readFileSync(path.resolve(root,request.file),"utf8"):request.cue??request.patch!;
        await verifyAssets(p,signal,new Set(Object.keys(p.fonts)));
        const transaction=compile(p,input,layoutResolver(dir)),next=transaction.project;
        const session=sessionFor(dir,next);
        const pending=validate(session),impact=affected(dir,p,next,transaction.affected);
        const changed=transaction.changed;
        const names=changed.map(a=>writable(next,a));
        rev=await publish(dir,next,{op,base,changed,affected:impact,cue:typeof input==="string"?input:undefined,patch:transaction.patch},signal);
        return ready(op,rev,{revision:rev,changed,addresses:names,affected:impact,patch:transaction.patch,noop:rev===base,
          preservedEvidence:Object.values(p.bindings).filter(b=>Object.values(next.bindings).includes(b)),
          pending:pending.map(d=>({id:d.requestId,node:d.node,required:d.observed}))},pending.map(d=>({...d,severity:"info"})),pending.length?"pending":"ready");
      }
      const prev=op==="resume"?status(dir,request.job!):undefined;
      if(prev?.state==="cancelled")fail("cancelled","Cancelled jobs cannot publish.",{requestId:prev.id},130);
      if(prev?.state==="ready"&&prev.revision===base)return ready(op,rev,receipt(prev));
      if(prev?.op==="render"){
        const resumed=await renderJob(dir,readProject(dir,prev.base),prev.request as RenderRequest,{signal,progress},prev);
        return ready(op,prev.base,{...resumed.result,job:prev.id},resumed.diagnostics);
      }
      const req:PrepareRequest=prev?{...(prev.request as PrepareRequest),defer:false,allowRemote:request.allowRemote??[]}:
        {targets:request.targets!,range:request.range,allowRemote:request.allowRemote??[],defer:request.defer};
      const prepared=await prepare(dir,p,req,{signal,progress},prev);
      return ready(op,prepared.revision,receipt(prepared.job),prepared.diagnostics,prepared.job.state);
    }
    if(op==="render"&&!Number.isSafeInteger(request.rev))fail("revision_required","Pin the revision to render.");
    const p=readProject(dir,request.rev);
    rev=p.rev;
    if(op==="render"){
      if(!request.kind||!request.out)fail("output_required","Name the output kind and file.");
      const job=await renderJob(dir,p,{kind:request.kind,out:path.resolve(root,request.out),range:request.range,at:request.at,
        size:request.size,passes:request.passes,cache:request.cache,transfer:request.transfer},{signal,progress});
      return ready(op,rev,{...job.result,revision:rev,job:job.job.id},job.diagnostics);
    }
    if(op!=="inspect"||request.id)await verifyAssets(p,signal,new Set(Object.keys(p.fonts)));
    if(op==="inspect")return ready(op,rev,inspect(dir,p,request));
    if(op==="measure"||op==="explain")return ready(op,rev,query(dir,p,request,op==="explain"));
    fail("operation_unknown","Unknown request.");
  }catch(error){
    if(options.signal?.aborted)return rejected(op,rev,new CueError({code:"cancelled",message:"Operation cancelled.",severity:"error"},130));
    return rejected(op,rev,error);
  }
}
