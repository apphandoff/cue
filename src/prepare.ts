import path from "node:path";
import {hash} from "./io.js";
import {checkAbort,fail,CueError,type Diagnostic,type Progress} from "./errors.js";
import {type Artifact,writeBlob,checkBase,publish,verifyAssets} from "./project.js";
import {cmp,contains,intersect,literal,rat,tick,type Rat,type Range} from "./clock.js";
import {Session} from "./evaluation.js";
import {getNode,controls} from "./direct.js";
import {audioArtifact,dialogue,selector,endpoint,sourceDomain} from "./anchors.js";
import {identity,visionTask,dataFor,description} from "./observations.js";
import {evidence,visible,type Node,type Evidence} from "./graph.js";
import {prepareAudio,mergeAudioEvidence,type AudioEvidence} from "./sound/index.js";
import {prepareVision,readVisionArtifact} from "./vision/index.js";
import {validate} from "./validate.js";

export interface PrepareRequest {
  targets:string[];range:[string|Rat,string|Rat];allowRemote?:"speech"[];language?:string;
}
const audioKey=/^(speech|transient):([a-zA-Z_][\w-]*)$/;
type AudioTask={kind:"speech"|"transient";key:string;clip:string};
type Task={kind:"vision";key:string;n:Evidence}|AudioTask;

function tasks(s:Session,targets:string[]) {
  const result=new Map<string,Task>(),visited=new Set<string>();
  const walk=(key:string)=>{
    if(visited.has(key))return;
    visited.add(key);
    const match=audioKey.exec(key);
    if(match) {
      const clip=dialogue(s.p,match[2]);
      result.set(key,{key,kind:match[1] as AudioTask["kind"],clip});return;
    }
    const n=getNode(s.p,key);
    if(evidence(n)){result.set(key,{kind:"vision",n,key});return}
    if(visible(n)) {
      for(const id of [n.follow?.track,n.behind,n.type==="video"?n.lock?.track:undefined,n.type==="video"?n.cutout:undefined,
        n.mask?.source.split(".")[0]])if(id)walk(id);
      if(n.type==="group")for(const child of s.children.get(n.id)??[])walk(child.id);
    }
    for(const t of controls(n)) {
      const a=selector(t);
      if(a)walk((a.transient?"transient:":"speech:")+dialogue(s.p,a.clip));
      const link=endpoint(t);if(link)walk(link.id);
    }
    for(const channel of s.list)if(channel.type==="motion"&&channel.target.startsWith(n.id+"."))walk(channel.id);
  };
  for(const id of targets)walk(id);
  if(!result.size)fail("targets_required","Choose a track, matte, speech:clip, transient:clip or a consumer of evidence.");
  return [...result.values()];
}
function audioID(s:Session,clip:string,kind:string,language?:string){
  const asset=s.occurrence(clip).asset;
  return hash({source:asset.digest,stream:asset.audio?.index,kind,language,origin:asset.audio?.origin});
}
export function invalidate(s:Session) {
  const p=s.p;
  for(const [key,refs] of Object.entries(p.bindings)){
    const match=audioKey.exec(key),n=p.nodes[match?.[2]??key];
    if(!n){delete p.bindings[key];continue}
    try{
      const keep=refs.filter(r=>{
        const a=p.artifacts[r];
        if(!a)return false;
        if(match) {
          const asset=s.occurrence(n.id).asset;
          return asset.digest===a.assetDigest&&asset.audio?.index===a.stream;
        }
        return evidence(n)&&identity(s,n).fingerprint===a.fingerprint;
      });
      if(keep.length)p.bindings[key]=keep;else delete p.bindings[key];
    }catch(err){
      if(!(err instanceof CueError&&err.code==="evidence_pending"))throw err;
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
  const plan=tasks(s,r.targets);
  if(r.language&&!plan.some(t=>t.kind==="speech"))fail("language_invalid","Only speech preparation accepts language.");
  const diagnostics:Diagnostic[]=[],done:Record<string,unknown>[]=[],deps:string[]=[];
  const changed:string[]=[];
  for(const task of plan) {
    checkAbort(signal);
    const key=task.key,clip=task.kind==="vision"?task.n.clip:task.clip,occ=s.occurrence(clip),asset=occ.asset;
    await verifyAssets(p,signal,new Set([asset.id]));
    const prior=p.bindings[key]??[];
    let a:Artifact|undefined,cached=true;
    if(task.kind==="vision") {
      const target=visionTask(s,task.n,range);
      const folder=path.join(dir,"vision");
      for(const ref of prior) {
        const previous=p.artifacts[ref];
        if(previous.fingerprint!==target.fingerprint)continue;
        const data=dataFor(s,previous),set=new Set(data.samples.map(x=>x.pts));
        if(target.request.samples.every(x=>set.has(x.pts))) {
          await readVisionArtifact(folder,data.key,data.digest);
          a=previous;break;
        }
      }
      if(!a){
        cached=false;
        const data=await prepareVision(target.request,{dir:folder,signal,onProgress:event=>{
          if(event.stage==="cached")cached=true;
          progress?.(event.stage,event.completed,event.total,event.unit);
        }});
        a=description(s,task.n,data,writeBlob(dir,data));
      }
      if(!prior.includes(a.digest))p.bindings[key]=[...prior,a.digest];
    } else {
      const stream=asset.audio!,domain=sourceDomain(occ,range),[start,end]=domain.map(x=>tick(x));
      const fingerprint=audioID(s,clip,task.kind,r.language);
      const existing=prior.map(k=>p.artifacts[k]).find(x=>x.fingerprint===fingerprint);
      const old=existing&&audioArtifact(s,existing);
      if(existing&&old?.validIntervals.some(([lo,hi])=>lo<=start&&hi>=end))a=existing;
      else {
        cached=false;
        const data=await prepareAudio({kind:task.kind,provider:"groq",language:r.language,
          start,end,path:asset.path,digest:asset.digest,stream:stream.index,channels:stream.channels,origin:stream.origin,
          allowRemote:r.allowRemote?.includes("speech")===true,cacheDir:path.join(dir,"cache","sound"),signal,prior:old,
          onProgress:(i,total)=>progress?.(task.kind,i,total,"steps")});
        const joined=old?mergeAudioEvidence([old,data]):data;
        const seconds=([l,h]:readonly number[]):Range=>[rat(l,48000),rat(h,48000)];
        const gaps=(joined.metadata.gaps as number[][]??[]).map(g=>({range:seconds(g),code:"speech_ambiguous"}));
        a={digest:joined.digest,blob:writeBlob(dir,joined),kind:task.kind,assetDigest:asset.digest,stream:stream.index,source:asset.id,
          domain:seconds([joined.start,joined.end]),valid:joined.validIntervals.map(seconds),gaps,state:joined.state,fingerprint,
          method:joined.provider==="groq"?"groq-whisper-large-v3":"pcm"};
      }
      p.bindings[key]=[a.digest];
    }
    p.artifacts[a.digest]=a;
    if(!prior.includes(a.digest))changed.push(key);
    deps.push(a.digest);
    done.push({target:key,provider:a.method,source:asset.id,domain:a.domain,valid:a.valid,gaps:a.gaps,digest:a.digest,cached,state:a.state});
    if(a.state!=="ready")diagnostics.push({code:a.state==="silent"?"speech_silent":"evidence_partial",severity:"warning",
      node:key,message:"Only the reported intervals have evidence.",observed:a.gaps});
    progress?.("verified",done.length,plan.length,"tasks");
  }
  // The new evidence must drive the candidate before any ready result is possible.
  const fresh=new Session(dir,p);
  const issues=validate(fresh,true);
  for(const d of issues)if(d.code!=="evidence_pending"||r.targets.includes(d.node??"")||plan.some(t=>t.key===d.requestId))
    diagnostics.push(d);
  const rev=await publish(dir,p,{op:"prepare",base:p.rev,changed,patch:{artifacts:deps}},signal);
  return {rev,diagnostics,result:{revision:rev,artifacts:deps,tasks:done}};
}
