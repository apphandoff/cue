import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {fail,checkAbort,CueError,type Diagnostic,type Progress} from "./errors.js";
import {hash,writeJSON,readJSON} from "./io.js";
import {type Project,type Artifact,type Node,writeBlob,readBlob,checkBase,publish,verifyAssets} from "./project.js";
import {type Range,cmp,tick,type Rat} from "./clock.js";
import {type Session} from "./evaluation.js";
import {direct,node,ordered} from "./addresses.js";
import {dependencies} from "./compile.js";
import {sessionFor} from "./picture.js";
import {validate} from "./validate.js";
import {audioTask,boundAudio,isSpeech,audioData} from "./anchors.js";
import {isVision,visionTask,visionData,requestIdentity} from "./observations.js";
import {prepareAudio} from "./sound/index.js";
import {prepareVision,type VisionArtifact} from "./vision/index.js";
import {type RenderRequest,render} from "./render.js";

export interface PrepareRequest {
  targets:string[];range?:[string|Rat,string|Rat];allowRemote?:string[];defer?:boolean;
}
export interface Job {
  id:string;op:"prepare"|"render";base:number;project:string;stage:string;revision?:number;
  state:"pending"|"ready"|"partial"|"cancelled"|"failed";completed:number;unit:string;total?:number;
  request:PrepareRequest|RenderRequest;providers:string[];artifacts:string[];snapshot:string;
  tasks?:{id:string;kind:string;source:string;domain:Range;fingerprint:string}[];failure?:Diagnostic;
  output?:{path:string;digest:string};started?:number;finished?:number;pid?:number;
}
export interface JobOptions {signal?:AbortSignal;progress?:Progress;jobId?:string}
const active=new Map<string,AbortController>();
function jobFile(dir:string,id:string){
  if(typeof id!=="string"||!/^[a-f0-9-]{36}$/.test(id))fail("job_missing","Supply a job ID returned by prepare or render.");
  return path.join(dir,"jobs",id+".json");
}
function save(dir:string,job:Job){writeJSON(jobFile(dir,job.id),job)}
export function status(dir:string,id:string):Job{
  const file=jobFile(dir,id);
  if(!fs.existsSync(file))fail("job_missing","No saved job with this ID.",{requestId:id});
  const job=readJSON<Job>(file);
  if(job.state==="pending"&&fs.existsSync(file+".stop"))return {...job,state:"cancelled",stage:"cancelled"};
  return job;
}
export function cancel(dir:string,id:string){
  const job=status(dir,id);
  if(job.state==="pending"){
    writeJSON(jobFile(dir,id)+".stop",{at:Date.now()});
    active.get(id)?.abort();
    job.state="cancelled";job.stage="cancelled";job.finished=Date.now();save(dir,job);
  }
  return job;
}
function runner(dir:string,job:Job,options:JobOptions){
  const signaler=new AbortController();
  const signal=options.signal?AbortSignal.any([signaler.signal,options.signal]):signaler.signal;
  if(active.has(job.id))fail("job_busy","This job is already in progress.",{requestId:job.id},5);
  const stop=jobFile(dir,job.id)+".stop";
  if(fs.existsSync(stop))fail("cancelled","Cancelled work cannot publish.",{requestId:job.id},130);
  active.set(job.id,signaler);
  const poll=setInterval(()=>{if(fs.existsSync(stop))signaler.abort()},150);
  poll.unref();
  const progress:Progress=(stage,completed,total,unit="samples")=>{
    if(signal.aborted)return;
    if(fs.existsSync(stop)){signaler.abort();return}
    const now=Date.now();
    if(job.stage!==stage||completed===total||now-last>500){
      Object.assign(job,{stage,completed,total,unit});save(dir,job);last=now;
    }
    options.progress?.(stage,completed,total,unit);
  };
  let last=0;
  job.state="pending";job.pid=process.pid;job.started=Date.now();job.failure=undefined;
  save(dir,job);
  return {signal,progress,close:()=>{active.delete(job.id);clearInterval(poll)},
    finish:(state:"partial"|"ready",revision:number)=>{
      Object.assign(job,{state,stage:"complete",revision,finished:Date.now(),pid:undefined});save(dir,job);
    },error:(err:unknown):never=>{
      const cancelled=signal.aborted||fs.existsSync(stop);
      const problem=err instanceof CueError?err.diagnostic:{code:"job_failed",severity:"error" as const,message:err instanceof Error?err.message:"Execution failed."};
      job.failure={...problem,requestId:job.id};
      job.state=cancelled?"cancelled":"failed";job.stage=job.state;job.pid=undefined;save(dir,job);
      if(cancelled)fail("cancelled","Job cancelled. The last published output was preserved.",{requestId:job.id},130);
      if(err instanceof CueError)err.diagnostic.requestId??=job.id;
      throw err;
    }};
}
function tasks(session:Session,r:PrepareRequest){
  const p=session.p,e=session.base(),list:Node[]=[],seen=new Set<string>();
  if(!Array.isArray(r.targets)||!r.targets.length)fail("targets_required","Prepare one or more named evidence consumers.");
  if(r.allowRemote&&(!Array.isArray(r.allowRemote)||r.allowRemote.some(k=>!["speech","vision"].includes(k))))fail("authorization_invalid","Remote scope is speech or vision.");
  const walk=(id:string)=>{
    if(seen.has(id))return;seen.add(id);
    const n=node(p,id);
    for(const item of dependencies(n)){
      if(n.op==="track_person"&&item===direct(n.p.subject))continue;
      walk(item);
    }
    if(isSpeech(n.op)||isVision(n))list.push(n);
    for(const relation of session.byTarget.get(id)??[])walk(relation.id);
    for(const driver of [...session.of("motion"),...session.of("property_relationship")])if(dependencies(driver).has(id))walk(driver.id);
    for(const child of session.byParent.get(id)??[])walk(child.id);
  };
  for(const id of r.targets){
    if(Object.hasOwn(p.nodes,id))walk(id);
    else if(id==="speech"||id==="vision"||id==="pending"){
      for(const n of session.list)if(id!=="vision"&&isSpeech(n.op)||id!=="speech"&&isVision(n))walk(n.id);
    }else if(id.startsWith("speech:")||id.startsWith("transient:")){
      const match=session.list.find(n=>isSpeech(n.op)&&audioTask(e,n).id===id);
      if(!match)fail("request_missing","No symbolic request with this ID.",{requestId:id});
      walk(match.id);
    }else fail("unknown_id","Unknown preparation target.",{node:id});
  }
  const range=r.range?.map(t=>e.requestTime(t)) as Range|undefined;
  if(range&&cmp(range[0],range[1])>=0)fail("time_range","Preparation range must increase.");
  const tasks=new Map<string,ReturnType<typeof audioTask>|ReturnType<typeof visionTask>>();
  for(const n of list){
    const task=isSpeech(n.op)?audioTask(e,n):visionTask(e,n,range);
    tasks.set(task.id,task);
  }
  return [...tasks.values()];
}
function summary(session:Session,r:PrepareRequest){
  return tasks(session,r).map(t=>({id:t.id,kind:t.kind,source:t.source,domain:t.domain,fingerprint:t.fingerprint}));
}
function createJob(p:Project,op:Job["op"],request:Job["request"],options:JobOptions):Job{
  return {op,request,id:options.jobId??randomUUID(),base:p.rev,project:p.id,state:"pending",stage:"queued",snapshot:hash(p),
    providers:[],artifacts:[],completed:0,unit:"tasks"};
}
export async function prepare(dir:string,p:Project,request:PrepareRequest,options:JobOptions={},previous?:Job){
  checkBase(dir,p.rev);
  const session=sessionFor(dir,p);
  const plan=summary(session,request),job=previous??createJob(p,"prepare",request,options);
  if(previous&&(previous.project!==p.id||hash(previous.tasks)!==hash(plan)))fail("job_stale","The requested evidence basis changed.",{
    requestId:job.id,repair:"Prepare the revised dependencies explicitly."},5);
  job.tasks=plan;
  if(!previous)save(dir,job);
  if(request.defer&&!previous)return {job,revision:p.rev,diagnostics:[] as Diagnostic[]};
  const worker=runner(dir,job,options);
  const diagnostics:Diagnostic[]=[];
  try{
    await verifyAssets(p,worker.signal,new Set(plan.map(t=>t.source)));
    let partial=false;
    const done=new Set<string>();
    for(const task of tasks(session,request)){
      checkAbort(worker.signal);
      if(done.has(task.id))continue;
      const asset=p.assets[task.source];
      let a:Artifact|undefined;
      if("occ" in task){
        a=boundAudio(p,task);
        if(a)audioData(dir,p,a);
        else{
          const prior=Object.values(p.artifacts).reverse().find(x=>x.kind===task.kind&&x.assetDigest===asset.digest&&x.stream===asset.audio?.index);
          const result=await prepareAudio({...task.request,prior:prior?audioData(dir,p,prior):undefined,signal:worker.signal,
            cacheDir:path.join(dir,"cache","sound"),allowRemote:request.allowRemote?.includes("speech")===true,
            onProgress:(d,t)=>worker.progress(task.kind,d,t,"steps")});
          a={digest:result.digest,blob:writeBlob(dir,result),kind:task.kind,source:task.source,assetDigest:asset.digest,
            stream:asset.audio!.index,domain:task.domain,method:result.provider,state:result.state,fingerprint:task.fingerprint,dependencies:[]};
        }
      }else{
        const current=visionTask(sessionFor(dir,p).base(),p.nodes[task.id],request.range?.map(t=>session.base().requestTime(t)) as Range|undefined);
        const existing=p.artifacts[p.bindings[task.id]];
        if(existing?.fingerprint===current.fingerprint&&cmp(existing.domain[0],current.domain[0])<=0&&cmp(existing.domain[1],current.domain[1])>=0){
          const data=visionData(session.base(),task.id),valid=new Set(data.samples.map(s=>s.pts));
          if(current.request.samples.every(s=>valid.has(s.pts)))a=existing;
        }
        if(!a){
          const data=await prepareVision(current.request,{dir:path.join(dir,"vision"),signal:worker.signal,
            onProgress:x=>worker.progress(x.stage,x.completed,x.total,x.unit)});
          const gaps=data.samples.filter(s=>!s.visible);
          if(gaps.length)diagnostics.push({code:"observation_gap",severity:"warning",node:task.id,message:"Some source samples lack support.",
            observed:{count:gaps.length,first:gaps[0].pts,last:gaps.at(-1)!.pts,reason:gaps[0].reason}});
          a={digest:data.digest,blob:writeBlob(dir,data),kind:current.kind,source:current.source,assetDigest:asset.digest,
            stream:asset.video!.index,domain:current.domain,method:data.method,state:gaps.length?"partial":"ready",
            fingerprint:current.fingerprint,basis:data.basisID,refPTS:data.ref,dependencies:current.request.subject?[current.request.subject.digest]:[]};
        }
      }
      if(a.state==="partial")partial=true;
      p.artifacts[a.digest]=a;p.bindings[task.id]=a.digest;
      if(!job.artifacts.includes(a.digest))job.artifacts.push(a.digest);
      if(!job.providers.includes(a.method))job.providers.push(a.method);
      done.add(task.id);worker.progress("verified",done.size,plan.length,"tasks");
    }
    checkAbort(worker.signal);
    const base=p.rev;
    try{validate(sessionFor(dir,p),true)}
    catch(err){
      if(!(err instanceof CueError)||!["word_missing","word_ambiguous","speaker_unknown","pause_missing","speech_silent","speech_unvoiced","transient_missing"].includes(err.code))throw err;
      diagnostics.push(err.diagnostic);partial=true;
    }
    if(fs.existsSync(jobFile(dir,job.id)+".stop"))fail("cancelled","Job cancelled before publication.",{},130);
    const revision=await publish(dir,p,{op:"prepare",base,changed:[...done].map(x=>[x,null,"evidence"])},worker.signal);
    worker.finish(partial?"partial":"ready",revision);
    return {job,revision,diagnostics};
  }catch(err){return worker.error(err)}finally{worker.close()}
}
export async function renderJob(dir:string,p:Project,request:RenderRequest,options:JobOptions={},previous?:Job){
  const job=previous??createJob(p,"render",request,options);
  if(previous&&previous.snapshot!==hash(p))fail("job_stale","A resumed render must use its original snapshot.",{requestId:job.id},5);
  const worker=runner(dir,job,options);
  try{
    const reply=await render(dir,p,request,{signal:worker.signal,progress:worker.progress});
    job.output={path:reply.result.path,digest:reply.result.digest!};
    worker.finish("ready",p.rev);
    return {...reply,job};
  }catch(err){return worker.error(err)}finally{worker.close()}
}
