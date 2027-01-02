import path from "node:path";
import {hash} from "./io.js";
import {checkAbort,fail,CueError,type Diagnostic,type Progress} from "./errors.js";
import {type Artifact,writeBlob,checkBase,publish,verifyAssets} from "./project.js";
import {add,frame,cmp,contains,intersect,literal,rat,tick,type Rat,type Range} from "./clock.js";
import {Session} from "./evaluation.js";
import {audioKey,inputsFor,bindingEvidence,type Input} from "./inputs.js";
import {sourceMatrix} from "./geometry.js";
import {footprint} from "./media/decode.js";
import {streamRange} from "./media/index.js";
import {sourceRanges} from "./editorial.js";
import {audioArtifact,coverage,pinAnchors} from "./anchors.js";
import {identity,visionTask,dataFor,description,compatible,visionSlices} from "./observations.js";
import {evidence,mediaNode} from "./graph.js";
import {HZ,prepareAudio,mergeAudioEvidence} from "./sound/index.js";
import {prepareBatch,readVisionArtifact,type VisionArtifact} from "./vision/index.js";
import {validate} from "./validate.js";

export interface PrepareRequest {
  targets:string[];range:[string|Rat,string|Rat];allowRemote?:"speech"[];language?:string;
}
function audioID(s:Session,clip:string,kind:string,language?:string){
  const n=s.p.nodes[clip];
  if(!mediaNode(n))fail("occurrence_required","Choose a media occurrence.",{node:clip});
  const asset=s.p.assets[n.asset];
  return hash({source:asset.digest,stream:asset.audio?.index,kind,language,origin:asset.audio?.origin});
}
export function invalidate(s:Session) {
  const p=s.p;
  // A clip can itself start on another clip's word. Drop obsolete recording
  // identities before evaluating any dependent times, regardless of key order.
  for(const [key,refs] of Object.entries(p.bindings)){
    const match=audioKey.exec(key);
    if(!match)continue;
    const n=p.nodes[match[2]],asset=n&&mediaNode(n)&&p.assets[n.asset],a=p.artifacts[refs[0]];
    if(!a||!asset||a.assetDigest!==asset.digest||a.stream!==asset.audio?.index||a.kind!==match[1]||
      p.assets[a.source]?.audio?.origin!==asset.audio.origin)delete p.bindings[key];
  }
  // A subject-scaled scene reads the current matte at its reference PTS.
  const scene=(id:string)=>Number(p.nodes[id]?.type==="reconstruct");
  for(const [key,refs] of Object.entries(p.bindings).sort(([a],[b])=>scene(a)-scene(b))){
    const match=audioKey.exec(key),n=p.nodes[match?.[2]??key];
    if(!n){delete p.bindings[key];continue}
    try{
      const occ=match?s.occurrence(n.id):evidence(n)?identity(s,n).occ:undefined;
      const windows=occ&&sourceRanges(occ,[occ.at,occ.end],!!match);
      const keep=refs.filter(r=>{
        const a=p.artifacts[r];
        if(!a||!windows)return false;
        const support=[...a.valid,...a.gaps.filter(g=>g.code!=="evidence_pending").map(g=>g.range)];
        if(!windows.some(span=>support.some(interval=>intersect(span,interval))))return false;
        return !!match||evidence(n)&&compatible(s,n,a);
      });
      if(keep.length)p.bindings[key]=keep;else delete p.bindings[key];
    }catch(err){
      if(!(err instanceof CueError&&err.status===3&&err.diagnostic.requestId))throw err;
      delete p.bindings[key];
    }
  }
}
type Options={signal?:AbortSignal;progress?:Progress};

// Bind only missing local observations to the candidate graph. Publishing
// remains the caller's single atomic operation, even on a cold first edit.
export async function prepareLocal(s:Session,requested:Set<string>|undefined,opt:Options) {
  const {p}=s;
  if(!requested?.size&&!p.localEvidence)return [];
  const targets=[...new Set([...(p.localEvidence??[]),...(requested??[])])].filter(id=>p.nodes[id]&&evidence(p.nodes[id]));
  if(!targets.length){delete p.localEvidence;return []}
  p.localEvidence=targets;
  const missing=targets.filter(key=>bindingEvidence(s,key).some(a=>a.gaps.some(g=>g.code==="evidence_pending")));
  if(!missing.length)return [];
  const {done}=await bindInputs(s,{targets:missing,range:p.format.range},opt,true);
  return done;
}

async function bindInputs(s:Session,r:PrepareRequest,opt:Options,local=false) {
  const {dir,p}=s,{signal,progress}=opt;
  checkBase(dir,p.rev);
  const range=r.range.map(t=>literal(t,p.format.fps)) as Range;
  if(cmp(range[0],range[1])>=0||cmp(range[0],p.format.range[0])<0||cmp(range[1],p.format.range[1])>0)
    fail("evidence_range","Choose an increasing interval inside the project.",{project:range});
  const consumers=new Set<string>(),inputs=inputsFor(s,r.targets,consumers).filter(t=>!local||t.kind==="vision");
  const plan:{task:Input;window:Range}[]=[];
  for(const task of inputs){
    if(task.kind==="vision"&&task.n.type==="reconstruct"&&task.n.subject){
      const n=task.n,ref=n.ref===undefined?s.occurrence(n.clip).at:s.time(n.ref);
      // Only the reference presentation is needed outside the requested window.
      if(!contains(range,ref)){
        const matte=inputs.find(t=>t.key===n.subject)!;
        plan.push({task:matte,window:[ref,add(ref,frame(1,p.format.fps))]});
      }
    }
    plan.push({task,window:range});
  }
  if(!plan.length)fail("targets_required","Choose a track, matte, reconstruction, speech:clip, transient:clip or a consumer of evidence.");
  if(r.language&&!inputs.some(t=>t.kind==="speech"))fail("language_invalid","Only speech preparation accepts language.");
  const diagnostics:Diagnostic[]=[],done:Record<string,unknown>[]=[],deps:string[]=[];
  const changed:string[]=[],domains=new Map<string,Range[]>();
  function report(key:string,a:Artifact,cached:boolean) {
    deps.push(a.digest);
    const {domain,valid,gaps,state}=a;
    done.push({target:key,provider:a.method,source:a.source,domain,valid,gaps,state,digest:a.digest,cached});
    if(state!=="ready")diagnostics.push({code:state==="silent"?"speech_silent":"evidence_partial",severity:"warning",
      node:key,message:"Only the reported intervals have evidence.",observed:gaps});
  }
  const folder=path.join(dir,"vision");
  const checked=new Map<string,Promise<VisionArtifact>>();
  function verify(a:Artifact){
    const data=dataFor(s,a);
    if(!checked.has(a.digest))checked.set(a.digest,readVisionArtifact(folder,data.key,data.digest,false));
    return checked.get(a.digest)!;
  }
  const sources=new Set<string>();
  for(const {task} of plan){
    const clip=task.kind==="vision"?task.n.clip:task.clip,n=p.nodes[clip];
    if(!mediaNode(n))fail("occurrence_required","Choose a media occurrence.",{node:clip});
    sources.add(n.asset);
  }
  await verifyAssets(p,signal,sources);

  async function audio(task:Exclude<Input,{kind:"vision"}>,domain:Range){
    const {key,clip}=task,n=p.nodes[clip];
    if(!mediaNode(n))fail("occurrence_required","Choose a media occurrence.",{node:clip});
    const asset=p.assets[n.asset],prior=p.bindings[key]??[];
    let a:Artifact,cached=true;
    const stream=asset.audio!,[start,end]=domain.map(x=>tick(x));
    const language=task.kind==="speech"?r.language:undefined;
    const existing=prior.map(k=>p.artifacts[k]).find(x=>!language||x.fingerprint===audioID(s,clip,task.kind,language));
    const old=existing&&audioArtifact(s,existing);
    if(existing&&old?.validIntervals.some(([lo,hi])=>lo<=start&&hi>=end))a=existing;
    else {
      cached=false;
      const fingerprint=existing?.fingerprint??audioID(s,clip,task.kind,language);
      const inherited=old?.metadata.language as string|undefined;
      const data=await prepareAudio({kind:task.kind,provider:"groq",language:language??inherited,
        start,end,path:asset.path,digest:asset.digest,stream:stream.index,channels:stream.channels,origin:stream.origin,
        allowRemote:r.allowRemote?.includes("speech")===true,cacheDir:path.join(dir,"cache","sound"),signal:batchSignal,prior:old,
        onProgress:(i,total)=>progress?.(task.kind,i,total,"steps")});
      const joined=old?mergeAudioEvidence([old,data]):data;
      const seconds=([l,h]:readonly number[]):Range=>[rat(l,HZ),rat(h,HZ)];
      const gaps=(joined.metadata.gaps as number[][]??[]).map(g=>({range:seconds(g),code:"speech_ambiguous"}));
      const support=coverage({valid:joined.validIntervals.map(seconds),gaps,state:joined.state},seconds([joined.start,joined.end]));
      a={digest:joined.digest,blob:writeBlob(dir,joined),kind:task.kind,assetDigest:asset.digest,stream:stream.index,source:asset.id,
        ...support,fingerprint,
        method:joined.provider==="groq"?"groq-whisper-large-v3":"pcm"};
    }
    return {a,cached};
  }

  // Resolve independent source windows together. Bind in graph order so that
  // concurrent completion cannot reorder observations or change a revision.
  const jobs:Parameters<typeof prepareBatch>[0]=[];
  const matteJobs=new Map<string,number[]>();
  const clocks=new Set<string>();
  type Commit=(results:Awaited<ReturnType<typeof prepareBatch>>)=>void;
  const operations:Array<()=>Promise<Commit>>=[];
  const controller=new AbortController();
  const batchSignal=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
  async function flush(){
    const vision=prepareBatch(jobs,{dir:folder,signal:batchSignal,onProgress:event=>
      progress?.(event.stage,event.completed,event.total,event.unit)});
    const pending=operations.map(run=>run());
    try{
      const [results,actions]=await Promise.all([vision,Promise.all(pending)]);
      for(const commit of actions)commit(results);
    }catch(error){
      controller.abort();
      await Promise.allSettled([vision,...pending]);
      throw error;
    }
    operations.length=jobs.length=0;
    clocks.clear();
    matteJobs.clear();
  }
  function enqueue(task:Input,domain:Range){
    const {key}=task;
    domains.set(key,[...domains.get(key)??[],domain]);
    function bind(a:Artifact,cached:boolean){
      const prior=p.bindings[key]??[];
      p.artifacts[a.digest]=a;
      p.bindings[key]=task.kind==="vision"?[...prior.filter(k=>{
        const span=p.artifacts[k].domain;
        return cmp(span[0],a.domain[0])<0||cmp(span[1],a.domain[1])>0;
      }),a.digest]:[a.digest];
      if(p.bindings[key].length!==prior.length||prior.some((ref,i)=>ref!==p.bindings[key][i]))changed.push(key);
      report(key,{...a,...coverage(a,domain)},cached);
      if((task.kind!=="vision"||task.n.type==="matte")&&!prior.includes(a.digest)){
        s=new Session(dir,p);
        invalidate(s);
      }
    }
    if(task.kind!=="vision"){
      clocks.add(key);
      operations.push(async()=>{
        const {a,cached}=await audio(task,domain);
        return ()=>bind(a,cached);
      });
      return;
    }
    const {n}=task,subject=n.type==="reconstruct"?n.subject:undefined;
    const pending=subject?matteJobs.get(subject):undefined;
    const slices=visionSlices(s,n,domain);
    // A measured gap is evidence too. Only an uncovered interval needs a run.
    if(!pending&&slices.length&&slices.every(a=>compatible(s,n,p.artifacts[a.digest])&&
      a.gaps.every(g=>g.code!=="evidence_pending"))){
      operations.push(async()=>{
        await Promise.all(slices.map(verify));
        return ()=>slices.forEach(slice=>report(key,slice,true));
      });
      return;
    }
    const {request,frames}=visionTask(s,n,domain,!!subject),index=jobs.length;
    // Pass only the output-selected PTS and visible area to the plane
    // decoder. Bound this optional handoff even on long 4K takes.
    if(request.kind==="track_surface"){
      const clip=p.nodes[n.clip],occ=s.occurrence(n.clip),v=occ.asset.video!;
      const span=intersect([occ.at,occ.end],range);
      if(clip.type==="video"&&span&&v.pixFmt==="yuv420p"&&!v.rotation&&!clip.parent&&!clip.lock&&!clip.follow&&!clip.camera&&!clip.pin){
        const m=sourceMatrix(s.at(span[0]),clip);
        const [W,H]=v.size,[w,h]=p.format.size;
        if(!m[1]&&!m[4]&&m[0]>0&&m[5]>0&&W%2===0&&H%2===0){
          const crop=footprint(v.size,[-m[12]*W/m[0],-m[13]*H/m[5],(w-m[12])*W/m[0],(h-m[13])*H/m[5]]);
          const [a,b]=span.map(t=>tick(t,p.format.fps)),ids=new Set<number>();
          if(crop[2]>0&&crop[3]>0&&crop[2]*crop[3]*1.5*(b-a)<=256*1024*1024){
            for(let k=a;k<b;k++)ids.add(s.at(frame(k,p.format.fps)).source(clip.id).displayID);
            request.transport={ids:request.samples.map(x=>x.displayID).filter(i=>ids.has(i)),crop};
          }
        }
      }
    }
    const pinned=subject?(p.bindings[subject]??[]).map(k=>p.artifacts[k]):[];
    const subjects=[...pinned.map(a=>dataFor(s,a)),...(pending??[])];
    if(subject&&!subjects.length)fail("matte_required","Prepare a subject matte first.",{node:key},3);
    jobs.push({request,subjects,frames});
    if(n.type==="matte")matteJobs.set(key,[...matteJobs.get(key)??[],index]);
    operations.push(async()=>{
      await Promise.all(pinned.map(verify));
      return results=>{
        const {data,cached}=results[index];
        bind(description(s,n,data,writeBlob(dir,data)),cached);
      };
    });
  }
  for(const [i,{task,window}] of plan.entries()){
    checkAbort(signal);
    const clip=task.kind==="vision"?task.n.clip:task.clip,n=p.nodes[clip];
    if(!mediaNode(n))fail("occurrence_required","Choose a media occurrence.",{node:clip});
    // A sync marker or speech anchor can place a later occurrence. Commit
    // those measurements before evaluating any dependent source clock.
    if(clocks.size&&inputsFor(s,[task.key]).some(t=>clocks.has(t.key)))await flush();
    const asset=p.assets[n.asset];
    const sync=task.kind==="transient"&&n.type==="audio"&&typeof n.sync==="object"&&!Array.isArray(n.sync);
    const ranges=sync?[n.src?n.src.map(t=>literal(t,p.format.fps)) as Range:streamRange(asset,asset.audio!)]:
      sourceRanges(s.occurrence(clip),window,task.kind!=="vision");
    for(const domain of ranges){
      if(clocks.has(task.key))await flush();
      enqueue(task,domain);
    }
    operations.push(async()=>()=>progress?.("verified",i+1,plan.length,"tasks"));
  }
  await flush();
  return {changed,diagnostics,domains,consumers,range,done,deps};
}

export async function prepare(s:Session,r:PrepareRequest,opt:Options) {
  const {dir,p}=s,{signal}=opt;
  const {changed,diagnostics,domains,consumers,range,done,deps}=await bindInputs(s,r,opt);
  // The new evidence must drive the candidate before any ready result is possible.
  const fresh=new Session(dir,p);
  const issues=validate(fresh,true);
  for(const d of issues){
    const requested=domains.get(d.requestId??"");
    if(!consumers.has(d.node??""))continue;
    if(d.code==="evidence_pending") {
      const missing=(d.observed as {domain?:Range}|undefined)?.domain;
      if(!requested||missing&&!requested.some(r=>intersect(r,missing))&&!r.targets.includes(d.node!))continue;
    }
    if(Array.isArray(d.project)&&!contains(range,d.project[0]))continue;
    diagnostics.push(d);
  }
  pinAnchors(fresh,p.order);
  const rev=await publish(dir,p,{op:"prepare",base:p.rev,changed,patch:{artifacts:deps}},signal);
  return {rev,diagnostics,result:{revision:rev,artifacts:deps,tasks:done}};
}
