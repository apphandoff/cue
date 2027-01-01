import path from "node:path";
import {hash} from "./io.js";
import {checkAbort,fail,CueError,type Diagnostic,type Progress} from "./errors.js";
import {type Artifact,writeBlob,checkBase,publish,verifyAssets} from "./project.js";
import {add,frame,cmp,contains,intersect,literal,rat,tick,type Rat,type Range} from "./clock.js";
import {Session} from "./evaluation.js";
import {audioKey,inputsFor,type Input} from "./inputs.js";
import {streamRange} from "./media/index.js";
import {sourceRanges} from "./editorial.js";
import {audioArtifact,coverage,pinAnchors} from "./anchors.js";
import {identity,visionTask,dataFor,description,compatible,visionSlices} from "./observations.js";
import {evidence,mediaNode} from "./graph.js";
import {HZ,prepareAudio,mergeAudioEvidence} from "./sound/index.js";
import {prepareVision,readVisionArtifact,type VisionOptions} from "./vision/index.js";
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
export async function prepare(s:Session,r:PrepareRequest,opt:{signal?:AbortSignal;progress?:Progress}) {
  const {dir,p}=s,{signal,progress}=opt;
  checkBase(dir,p.rev);
  const range=r.range.map(t=>literal(t,p.format.fps)) as Range;
  if(cmp(range[0],range[1])>=0||cmp(range[0],p.format.range[0])<0||cmp(range[1],p.format.range[1])>0)
    fail("evidence_range","Choose an increasing interval inside the project.",{project:range});
  const consumers=new Set<string>(),inputs=inputsFor(s,r.targets,consumers);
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
  async function* requests(){
    for(const [i,{task,window}] of plan.entries()) {
      checkAbort(signal);
      const key=task.key,clip=task.kind==="vision"?task.n.clip:task.clip,n=p.nodes[clip];
      if(!mediaNode(n))fail("occurrence_required","Choose a media occurrence.",{node:clip});
      const asset=p.assets[n.asset];
      await verifyAssets(p,signal,new Set([asset.id]));
      // A source sync marker determines placement. Measure it before asking
      // for the occurrence clock or mapping project time into the recording.
      const sync=task.kind==="transient"&&n.type==="audio"&&typeof n.sync==="object"&&!Array.isArray(n.sync);
      const ranges=sync?[n.src?n.src.map(t=>literal(t,p.format.fps)) as Range:streamRange(asset,asset.audio!)]:
        sourceRanges(s.occurrence(clip),window,task.kind!=="vision");
      domains.set(key,[...domains.get(key)??[],...ranges]);
      for(const domain of ranges)yield {task,domain,key,clip,asset};
      progress?.("verified",i+1,plan.length,"tasks");
    }
  }
  for await(const {task,domain,key,clip,asset} of requests()){
    checkAbort(signal);
    const prior=p.bindings[key]??[];
    let a:Artifact|undefined,cached=true;
    if(task.kind==="vision") {
      const target=visionTask(s,task.n,domain);
      const folder=path.join(dir,"vision");
      const slices=visionSlices(s,task.n,domain);
      const complete=slices.length>0&&slices.every(a=>compatible(s,task.n,p.artifacts[a.digest])&&
        a.state==="ready");
      if(complete) {
        for(const slice of slices) {
          const data=dataFor(s,slice);
          await readVisionArtifact(folder,data.key,data.digest);
          report(key,slice,true);
        }
        continue;
      }
      const options:VisionOptions={dir:folder,signal,onProgress:event=>{
        if(event.stage==="cached")cached=true;
        progress?.(event.stage,event.completed,event.total,event.unit);
      }};
      cached=false;
      const data=await prepareVision(target.request,options);
      a=description(s,task.n,data,writeBlob(dir,data));
      const replacement=a.domain;
      p.bindings[key]=[...prior.filter(k=>{
        const span=p.artifacts[k].domain;
        return cmp(span[0],replacement[0])<0||cmp(span[1],replacement[1])>0;
      }),a.digest];
    } else {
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
    report(key,{...a,...coverage(a,domain),source:asset.id},cached);
    if((task.kind!=="vision"||task.n.type==="matte")&&!prior.includes(a.digest)) {
      s=new Session(dir,p);
      invalidate(s);
    }
  }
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
