import {readBlob,type Project,type Node} from "./project.js";
import {direct,node} from "./addresses.js";
import {hash} from "./io.js";
import {sampleAt,getIndex,instant,requireColor,type SampleRef,type Pair} from "./media/index.js";
import {type VisionArtifact,type VisionSample,type VisionRequest,type VisionKind} from "./vision/index.js";
import {type Evaluation} from "./evaluation.js";
import {fail} from "./errors.js";
import {needed} from "./anchors.js";
import {cmp,intersect,sub,add,max,min,type Range,type Rat} from "./clock.js";
import {num,vec,str} from "./values.js";
import {sourceAt,mapLinear,sourceBounds} from "./editorial.js";

export const isVision=(n:Node)=>n.kind==="request"&&n.op!=="speech_align";
const cached=new WeakMap<Project,Map<string,VisionArtifact>>();
export function requestIdentity(e:Evaluation,n:Node){
  const clip=direct(n.p.clip);
  if(!clip)fail("occurrence_required","Source analysis needs a footage occurrence.",{node:n.id});
  const occ=e.occurrence(clip),a=occ.asset,v=a.video;
  if(!v)fail("stream_missing","Visual observations require a video stream.",{node:n.id});
  const who=direct(n.p.subject),subject=who&&node(e.project,who);
  const ref=n.p.ref?e.time(n.id,"ref"):subject&&subject.p.ref?e.time(subject.id,"ref"):occ.at;
  const seed=n.p.seed?vec(e.prop(n.id,"seed"),2) as Pair:subject&&subject.p.seed?vec(e.prop(subject.id,"seed"),2) as Pair:undefined;
  const reference=sampleAt(e.dir,a,sourceAt(occ,ref).source);
  const req:Omit<VisionRequest,"samples">={kind:n.op as VisionKind,ref:reference.pts,seed,source:{path:a.path,digest:a.digest,stream:v.index,
    timeBase:v.timeBase,width:v.size[0],height:v.size[1],rotation:v.rotation,color:v.color}};
  for(const k of ["provider","part","mode","motion","corners","positive","negative","mirrored","constraints","calibration","focal"]){
    if(n.p[k]!==undefined)Object.assign(req,{[k]:e.prop(n.id,k)});
  }
  const fingerprint=hash({...req,source:{...req.source,path:undefined},subject:who?e.project.bindings[who]:undefined});
  return {req,occ,a,v,fingerprint,ref};
}
export function visionTask(e:Evaluation,n:Node,range?:Range){
  const {req,occ,a,v,fingerprint}=requestIdentity(e,n);
  requireColor(v,a.id);
  const spans:Range[]=[];
  for(const piece of occ.pieces){
    const active=intersect(piece.out,range??e.format.range);
    if(!active)continue;
    const left=mapLinear(active[0],piece.out,piece.source),right=mapLinear(active[1],piece.out,piece.source);
    const first=sampleAt(e.dir,a,left);
    const start=sub(instant(v,first.pts),a.origin);
    spans.push([min(start,right),max(start,right)]);
  }
  if(!spans.length)fail("evidence_range","Requested preparation does not intersect the clip.",{node:n.id});
  const {frames}=getIndex(e.dir,v);
  const samples=frames.flatMap(({pts,endPTS},displayID)=>{
    const time=sub(instant(v,pts),a.origin),end=sub(instant(v,endPTS),a.origin);
    return spans.some(([l,h])=>(cmp(end,l)>0&&cmp(time,h)<0)||(cmp(l,h)===0&&cmp(time,l)===0))?[{pts,displayID}]:[];
  });
  if(!samples.length)fail("evidence_range","No presentations in this range.",{node:n.id});
  const domain:Range=[sub(instant(v,samples[0].pts),a.origin),sub(instant(v,frames[samples.at(-1)!.displayID].endPTS),a.origin)];
  const request:VisionRequest={...req,samples};
  const who=direct(n.p.subject);
  if(who&&e.project.bindings[who])request.subject=visionData(e,who);
  return {id:n.id,kind:n.op,request,domain,source:a.id,fingerprint};
}
export function visionData(e:Evaluation,id:string):VisionArtifact{
  let map=cached.get(e.project);
  if(!map){map=new Map();cached.set(e.project,map)}
  const n=e.node(id),binding=e.project.bindings[id],a=e.project.artifacts[binding];
  const found=map.get(binding);if(found&&a)return found;
  const task=requestIdentity(e,n);
  if(!a)needed(n,id,task.a.id,sourceBounds(task.occ));
  if(a.fingerprint!==task.fingerprint)fail("evidence_stale","Evidence was prepared for a different source basis or request.",{
    node:id,requestId:id,observed:a.fingerprint,required:task.fingerprint,repair:"Prepare the edited request."},3);
  const artifact=readBlob<VisionArtifact>(e.dir,a.blob);
  if(artifact.digest!==a.digest||artifact.source.digest!==task.a.digest)fail("evidence_stale","Invalid source digest.",{node:id},3);
  map.set(binding,artifact);
  return artifact;
}
export function observation(e:Evaluation,id:string,t=e.t){
  const n=e.node(id),clip=direct(n.p.clip);
  if(!clip)fail("track_required","A prepared track must name a source occurrence.",{node:id});
  const a=visionData(e,id),ref=e.source(clip,t);
  let lo=0,hi=a.samples.length;
  while(lo<hi){const j=(lo+hi)>>1;if(a.samples[j].pts<ref.pts)lo=j+1;else hi=j}
  const s=a.samples[lo];
  if(!s||s.pts!==ref.pts||s.displayID!==ref.displayID||!s.visible){
    const end=getIndex(e.dir,e.occurrence(clip).asset.video!).frames[ref.displayID].endPTS;
    fail("track_gap","No usable observation for this presentation.",{node:id,requestId:id,observed:s?.pts===ref.pts?s.reason:"outside prepared range",
      source:{asset:ref.asset,ticks:[ref.pts,end],timeBase:ref.timeBase},project:[t,t],
      repair:"Prepare the missing interval or choose a supported anchor and range."},3);
  }
  return {sample:s,clip,artifact:a,ref};
}
