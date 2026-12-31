import path from "node:path";
import {hash} from "./io.js";
import {checkAbort,fail,CueError,type Diagnostic,type Progress} from "./errors.js";
import {type Artifact,writeBlob,checkBase,publish,verifyAssets} from "./project.js";
import {cmp,contains,intersect,literal,rat,tick,type Rat,type Range} from "./clock.js";
import {Session} from "./evaluation.js";
import {audioKey,inputsFor} from "./inputs.js";
import {audioArtifact,audioDomain,coverage} from "./anchors.js";
import {identity,visionTask,dataFor,description,compatible,visionSlices} from "./observations.js";
import {evidence,mediaNode} from "./graph.js";
import {HZ,prepareAudio,mergeAudioEvidence} from "./sound/index.js";
import {prepareVision,readVisionArtifact,type VisionOptions} from "./vision/index.js";
import {validate} from "./validate.js";

export interface PrepareRequest {
  targets:string[];range:[string|Rat,string|Rat];allowRemote?:"speech"[];language?:string;
  edges?:"temporal";
}
function audioID(s:Session,clip:string,kind:string,language?:string){
  const asset=s.occurrence(clip).asset;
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
  for(const [key,refs] of Object.entries(p.bindings)){
    const match=audioKey.exec(key),n=p.nodes[match?.[2]??key];
    if(!n){delete p.bindings[key];continue}
    try{
      const occ=match?s.occurrence(n.id):evidence(n)?identity(s,n).occ:undefined;
      const keep=refs.filter(r=>{
        const a=p.artifacts[r];
        if(!a||!occ)return false;
        const support=[...a.valid,...a.gaps.filter(g=>g.code!=="evidence_pending").map(g=>g.range)];
        if(!occ.pieces.some(x=>support.some(interval=>intersect(x.source,interval))))return false;
        return !!match||evidence(n)&&compatible(s,n,a);
      });
      if(keep.length)p.bindings[key]=keep;else delete p.bindings[key];
    }catch(err){
      if(!(err instanceof CueError&&err.status===3&&err.diagnostic.requestId))throw err;
      delete p.bindings[key];
    }
  }
}
export async function prepare(s:Session,r:PrepareRequest,opt:{signal?:AbortSignal;progress?:Progress}) {
  const {dir,p}=s,{signal,progress}=opt;
  checkBase(dir,p.rev);
  const range=r.range.map(t=>literal(t,p.format.fps)) as Range;
  if(cmp(range[0],range[1])>=0||cmp(range[0],p.format.range[0])<0||cmp(range[1],p.format.range[1])>0)
    fail("evidence_range","Choose an increasing interval inside the project.",{project:range});
  const consumers=new Set<string>(),plan=inputsFor(s,r.targets,consumers);
  if(!plan.length)fail("targets_required","Choose a track, matte, speech:clip, transient:clip or a consumer of evidence.");
  if(r.edges)for(const task of plan){
    if(task.kind!=="vision"||task.n.type!=="matte"||!task.n.seed||task.n.provider==="rvm")
      fail("prompt_required","Temporal separation requires a selected subject with an interior prompt.",
        {node:task.key,repair:"Prepare a prompted matte directly. A preview does not identify the subject."},3);
  }
  if(r.language&&!plan.some(t=>t.kind==="speech"))fail("language_invalid","Only speech preparation accepts language.");
  const diagnostics:Diagnostic[]=[],done:Record<string,unknown>[]=[],deps:string[]=[];
  const changed:string[]=[],domains=new Map<string,Range>();
  function report(key:string,a:Artifact,cached:boolean) {
    deps.push(a.digest);
    const {domain,valid,gaps,state}=a;
    const temporalEdges=r.edges?dataFor(s,a).provenance.temporalEdges as {spatialPTS?:Range[]}:undefined;
    const spatial=temporalEdges?.spatialPTS;
    if(spatial?.length)diagnostics.push({code:"edge_partial",severity:"warning",node:key,
      message:"Some presentations retain only the original spatial separation.",
      observed:{ticks:spatial,timeBase:p.assets[a.source].video!.timeBase}});
    done.push({target:key,provider:a.method,source:a.source,domain,valid,gaps,state,digest:a.digest,cached,
      ...temporalEdges?{temporalEdges}:{}});
    if(state!=="ready")diagnostics.push({code:state==="silent"?"speech_silent":"evidence_partial",severity:"warning",
      node:key,message:"Only the reported intervals have evidence.",observed:gaps});
  }
  for(const [i,task] of plan.entries()) {
    checkAbort(signal);
    const key=task.key,clip=task.kind==="vision"?task.n.clip:task.clip,occ=s.occurrence(clip),asset=occ.asset;
    await verifyAssets(p,signal,new Set([asset.id]));
    const prior=p.bindings[key]??[];
    let a:Artifact|undefined,cached=true,domain:Range;
    if(task.kind==="vision") {
      const target=visionTask(s,task.n,range);
      domain=target.domain;
      const folder=path.join(dir,"vision");
      const slices=visionSlices(s,task.n,domain);
      const complete=slices.length>0&&slices.every(a=>compatible(s,task.n,p.artifacts[a.digest])&&
        (r.edges?!a.gaps.some(g=>g.code==="evidence_pending"):a.state==="ready"));
      const edgeInfo=(a:Artifact)=>dataFor(s,a).provenance.temporalEdges as
        {version:number;key:string;parent:string}|undefined;
      if(complete&&(!r.edges||slices.every(a=>edgeInfo(a)?.version===2))) {
        for(const slice of slices) {
          const data=dataFor(s,slice);
          await readVisionArtifact(folder,data.key,data.digest);
          report(key,slice,true);
        }
        domains.set(key,domain);
        progress?.("verified",i+1,plan.length,"tasks");
        continue;
      }
      // An existing observation owns its own reference, even if this request
      // only visits a subrange. Never splice identity across two observations.
      if(r.edges&&slices.length&&(!complete||slices.length!==1))
        fail("edge_observation","Refine one prepared subject interval at a time.",
          {node:key,source:domain,observed:slices.map(a=>a.domain)},3);
      const options:VisionOptions={dir:folder,signal,onProgress:event=>{
        if(event.stage==="cached")cached=true;
        progress?.(event.stage,event.completed,event.total,event.unit);
      }};
      // Always revisit the original evidence, including when upgrading
      // an older edge pass. Never treat inferred colors as observations.
      const oldEdge=r.edges&&slices.length?edgeInfo(slices[0]):undefined;
      let previous:Awaited<ReturnType<typeof readVisionArtifact>>|undefined;
      if(oldEdge) {
        previous=await readVisionArtifact(folder,oldEdge.key,oldEdge.parent);
      } else if(r.edges&&slices.length) {
        // Never pass a blob-backed observation into Python without verifying
        // its manifest and planes against the pinned digest first.
        const prior=dataFor(s,slices[0]);
        previous=await readVisionArtifact(folder,prior.key,prior.digest);
      } else if(r.edges) {
        previous=await prepareVision(target.request,options);
      }
      cached=false;
      const data=await prepareVision(previous?{...target.request,ref:previous.ref,previous}:target.request,options);
      a=description(s,task.n,data,writeBlob(dir,data));
      const replacement=a.domain;
      p.bindings[key]=[...prior.filter(k=>{
        const span=p.artifacts[k].domain;
        return cmp(span[0],replacement[0])<0||cmp(span[1],replacement[1])>0;
      }),a.digest];
    } else {
      domain=audioDomain(occ,range);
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
          allowRemote:r.allowRemote?.includes("speech")===true,cacheDir:path.join(dir,"cache","sound"),signal,prior:old,
          onProgress:(i,total)=>progress?.(task.kind,i,total,"steps")});
        const joined=old?mergeAudioEvidence([old,data]):data;
        const seconds=([l,h]:readonly number[]):Range=>[rat(l,HZ),rat(h,HZ)];
        const gaps=(joined.metadata.gaps as number[][]??[]).map(g=>({range:seconds(g),code:"speech_ambiguous"}));
        const support=coverage({valid:joined.validIntervals.map(seconds),gaps,state:joined.state},seconds([joined.start,joined.end]));
        a={digest:joined.digest,blob:writeBlob(dir,joined),kind:task.kind,assetDigest:asset.digest,stream:stream.index,source:asset.id,
          ...support,fingerprint,
          method:joined.provider==="groq"?"groq-whisper-large-v3":"pcm"};
      }
      p.bindings[key]=[a.digest];
    }
    p.artifacts[a.digest]=a;
    if(p.bindings[key].length!==prior.length||prior.some((ref,i)=>ref!==p.bindings[key][i]))changed.push(key);
    domains.set(key,domain);
    report(key,{...a,...coverage(a,domain),source:asset.id},cached);
    if(task.kind!=="vision"&&a.digest!==prior[0]) {
      s=new Session(dir,p);
      invalidate(s);
    }
    progress?.("verified",i+1,plan.length,"tasks");
  }
  // The new evidence must drive the candidate before any ready result is possible.
  const fresh=new Session(dir,p);
  const issues=validate(fresh,true);
  for(const d of issues){
    const requested=domains.get(d.requestId??"");
    // Preparing a subject directly also resolves any insertion already
    // attached to that subject. A ready matte can still lack a background.
    if(!consumers.has(d.node??"")&&!(requested&&d.code==="background_unsupported"))continue;
    if(d.code==="evidence_pending") {
      const missing=(d.observed as {domain?:Range}|undefined)?.domain;
      if(!requested||missing&&!intersect(requested,missing)&&!r.targets.includes(d.node!))continue;
    }
    if(Array.isArray(d.project)&&!contains(range,d.project[0]))continue;
    diagnostics.push(d);
  }
  const rev=await publish(dir,p,{op:"prepare",base:p.rev,changed,patch:{artifacts:deps}},signal);
  return {rev,diagnostics,result:{revision:rev,artifacts:deps,tasks:done}};
}
