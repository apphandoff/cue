import {sub,div,cmp,value,intersect,max,type Range} from "./clock.js";
import {getIndex,instant,sampleAt,requireColor} from "./media/index.js";
import {pieceAt,sourceAt} from "./editorial.js";
import {pending,coverage,uncovered} from "./anchors.js";
import {readBlob,type Artifact} from "./project.js";
import {fail} from "./errors.js";
import {hash} from "./io.js";
import {evidence,type Evidence} from "./graph.js";
import {getNode} from "./direct.js";
import type {Session,Evaluation} from "./evaluation.js";
import type {VisionArtifact,VisionRequest,VisionSample} from "./vision/index.js";

export function identity(s:Session,n:Evidence,deferMatte=false) {
  return s.cached((deferMatte?"plan/":"identity/")+n.id,()=>{
    const video=getNode(s.p,n.clip);
    if(video.type!=="video")fail("video_required","Vision needs a video occurrence.",{node:n.id});
    const occ=s.occurrence(n.clip),asset=occ.asset,v=asset.video!;
    requireColor(v,asset.id);
    const ref=n.ref===undefined?occ.at:s.time(n.ref);
    const reference=sampleAt(s.dir,asset,sourceAt(occ,ref).source);
    const source={path:asset.path,digest:asset.digest,stream:v.index,timeBase:v.timeBase,width:v.size[0],height:v.size[1],
      rotation:v.rotation,color:v.color};
    const common={ref:reference.pts,source,seed:n.type==="reconstruct"?undefined:n.seed};
    let spec:Omit<VisionRequest,"samples">;
    if(n.type==="reconstruct"){
      let region=n.region;
      if(n.subject&&!deferMatte){
        const matte=getNode(s.p,n.subject);
        if(matte.type!=="matte"||matte.clip!==n.clip)
          fail("matte_required","Use a matte from the reconstructed clip.",{node:n.id});
        if(region)fail("scale_conflict","Choose a subject or a reference region.",{node:n.id});
        const {sample,artifact}=observation(s.at(ref),n.subject);
        if(!sample.core)fail("matte_gap","Missing reference silhouette.",{node:n.id,requestId:n.subject},3);
        const [x,y,w,h]=sample.core,[W,H]=artifact.size;
        // Inner torso region in the reference silhouette, fixed for the entire shot.
        region=[(x+.35*w)/W,(y+.4*h)/H,.3*w/W,.25*h/H];
      }
      spec={kind:"reconstruct",source,ref:reference.pts,region};
    } else if(n.type==="matte") {
      spec={...common,kind:"isolate_subject",provider:"rvm"};
    } else if(n.part==="point"||n.part==="plane") {
      if(n.mirrored!==undefined||n.part==="point"&&(!n.seed||n.corners)||n.part==="plane"&&(!n.corners||n.seed))
        fail("prompt_invalid","Choose a point seed or four cyclic plane corners.",{node:n.id});
      spec=n.part==="point"?{...common,kind:"track_point"}:{...common,kind:"track_surface",corners:n.corners,mode:"plane"};
    } else {
      if(n.corners)fail("prompt_invalid","Only plane tracks take corners.",{node:n.id});
      spec={...common,kind:"track_person",part:n.part,mirrored:n.mirrored};
    }
    // A prompt has a particular source presentation. Without a pinned
    // reference the caller can start an independent observation at each cut.
    // Store the actual reference PTS in every interval's artifact.
    const referenceMode=n.ref===undefined&&n.type!=="reconstruct"?"interval-start":"pinned";
    const fingerprintAt=(ref:number|"interval-start")=>hash({...spec,ref,source:{...source,path:undefined}});
    const fingerprint=fingerprintAt(referenceMode==="pinned"?spec.ref:referenceMode);
    return {occ,asset,v,spec,referenceMode,fingerprint,fingerprintAt};
  });
}
export function visionTask(s:Session,n:Evidence,domain:Range,deferMatte=false) {
  const {asset,v,spec,fingerprint}=identity(s,n,deferMatte);
  const {frames}=getIndex(s.dir,v);
  const first=sampleAt(s.dir,asset,domain[0]).displayID;
  const samples:VisionRequest["samples"]=[];
  let i=first;
  for(;i<frames.length&&cmp(sub(instant(v,frames[i].pts),asset.origin),domain[1])<0;i++) {
    samples.push({pts:frames[i].pts,displayID:i});
  }
  if(!samples.length)fail("evidence_range","No source presentations in this range.",{node:n.id});
  const request:VisionRequest={...spec,ref:n.ref===undefined&&n.type!=="reconstruct"?samples[0].pts:spec.ref,samples};
  return {request,domain,source:asset.id,fingerprint,frames};
}
export function description(s:Session,n:Evidence,data:VisionArtifact,blob:string):Artifact {
  const {asset,v,fingerprint}=identity(s,n),{frames}=getIndex(s.dir,v);
  const valid:Range[]=[],gaps:Artifact["gaps"]=[];
  const domain=(x:VisionSample):Range=>[sub(instant(v,x.pts),asset.origin),sub(instant(v,frames[x.displayID].endPTS),asset.origin)];
  for(const sample of data.samples) {
    const range=domain(sample);
    if(!sample.visible) {
      const code=sample.reason??"observation_gap",last=gaps.at(-1);
      if(last?.code===code&&!cmp(last.range[1],range[0]))last.range[1]=range[1];else gaps.push({code,range});
    } else {
      const last=valid.at(-1);
      if(last&&!cmp(last[1],range[0]))last[1]=range[1];else valid.push(range);
    }
  }
  return {digest:data.digest,blob,kind:data.kind,source:asset.id,assetDigest:asset.digest,stream:v.index,
    domain:[domain(data.samples[0])[0],domain(data.samples.at(-1)!)[1]],method:data.method,state:gaps.length?"partial":"ready",valid,gaps,fingerprint};
}
export function dataFor(s:Session,a:Artifact) {
  return s.cached("vision/"+a.digest,()=>{
    const data=readBlob<VisionArtifact>(s.dir,a.blob);
    if(data.digest!==a.digest||data.source.digest!==a.assetDigest||data.source.stream!==a.stream)
      fail("evidence_stale","Vision source basis mismatch.",{observed:a.digest},3);
    return data;
  });
}
/** A pinned request and an interval-start request can produce the very same
 * manifest. They can share it only at the identical source presentation. */
export function compatible(s:Session,n:Evidence,a:Artifact) {
  const {asset,v,fingerprint,fingerprintAt,spec}=identity(s,n);
  if(a.assetDigest!==asset.digest||a.stream!==v.index)return false;
  if(a.fingerprint===fingerprint)return true;
  if(n.type==="reconstruct")return false;
  const first=sampleAt(s.dir,asset,a.domain[0]).pts;
  return n.ref===undefined?a.fingerprint===fingerprintAt(first):
    first===spec.ref&&a.fingerprint===fingerprintAt("interval-start");
}
/** Mirror the per-presentation ownership in index(): last observation wins
 * only on overlap. Keep each independent witness when revisiting a cut. */
export function visionSlices(s:Session,n:Evidence,domain:Range) {
  const spans:{a:Artifact;range:Range}[]=[];
  for(const ref of (s.p.bindings[n.id]??[]).slice().reverse()) {
    const a=s.p.artifacts[ref],active=intersect(domain,a.domain);
    if(active)for(const range of uncovered(active,spans.map(x=>x.range)))spans.push({a,range});
  }
  spans.sort((x,y)=>cmp(x.range[0],y.range[0]));
  return spans.map(({a,range},i)=>{
    // Expose uncovered time between observations as a pending interval.
    const slice:Range=[i?range[0]:domain[0],spans[i+1]?.range[0]??domain[1]];
    return {...a,...coverage(a,slice)};
  });
}
function index(s:Session,n:Evidence) {
  return s.cached("samples/"+n.id,()=>{
    const records=new Map<number,{sample:VisionSample;artifact:VisionArtifact}>();
    for(const key of s.p.bindings[n.id]??[]){
      const a=s.p.artifacts[key];
      if(!a||!compatible(s,n,a))fail("evidence_stale","Prepare the changed request.",{node:n.id},3);
      const artifact=dataFor(s,a);
      for(const sample of artifact.samples)records.set(sample.displayID,{sample,artifact});
    }
    return records;
  });
}
export function observation(e:Evaluation,id:string) {
  return e.memo("observation/"+id,()=>{
    const s=e.session,n=getNode(e.p,id);
    if(!evidence(n))fail("track_required","Name a track, matte or reconstructed scene.",{node:id});
    const clip=n.clip, {occ,v,asset}=identity(s,n), ref=e.source(clip);
    const samples=index(s,n);
    const {frames}=getIndex(s.dir,v);
    const stop=frames[ref.displayID].endPTS;
    const range:Range=[sub(instant(v,ref.pts),asset.origin),sub(instant(v,stop),asset.origin)];
    const err=(reason:string):never=>fail(n.type==="matte"?"matte_gap":n.type==="reconstruct"?"depth_gap":n.part==="plane"?"surface_lost":"track_gap","The selected frame has insufficient evidence.",
      {node:id,requestId:id,source:{asset:asset.id,ticks:[ref.pts,stop],timeBase:v.timeBase},project:[e.t,e.t],observed:reason,
       repair:"Prepare this presentation or move the edit to a supported interval."},3);
    const entry=samples.get(ref.displayID);
    if(!entry)pending(id,id,range);
    const {artifact,sample}=entry;
    if(sample.pts!==ref.pts||!sample.visible)err(sample.reason??"invalid presentation");
    if(n.type==="track"&&n.part!=="plane"&&!sample.uv)err("point missing");
    if(n.type==="track"&&n.part==="plane"&&!sample.H)err("homography missing");
    if(sample.confidence!=null&&(!Number.isFinite(sample.confidence)||sample.confidence<=0))err("confidence missing");
    const actual=sourceAt(occ,e.t).source;
    const following=samples.get(ref.displayID+1),next=following?.sample;
    // Interpolate only contiguous source presentations. Neither an occlusion
    // nor a missing next sample may be silently bridged by an old position.
    const piece=pieceAt(occ,e.t);
    let end=max(...piece.source);
    // A continuous speed change may fall between two source PTS.
    if(cmp(range[1],end)>=0){
      const next=occ.pieces[occ.pieces.indexOf(piece)+1];
      if(next&&!cmp(piece.source[1],next.source[0]))end=max(end,next.source[1]);
    }
    if(sample.uv&&cmp(actual,range[0])>0&&cmp(range[1],end)<0&&ref.displayID+1<frames.length) {
      if(!next)pending(id,id,[range[1],sub(instant(v,frames[ref.displayID+1].endPTS),asset.origin)]);
      if(following!.artifact.ref!==artifact.ref)err("independent track intervals");
      if(!next.visible||!next.uv||next.pts!==stop)err(next.reason??"unsupported interpolation");
      const mix=value(div(sub(actual,range[0]),sub(range[1],range[0])));
      const uv=sample.uv.map((x,i)=>x+(next.uv![i]-x)*mix) as [number,number];
      return {artifact,sample:{...sample,uv},ref,clip};
    }
    return {artifact,sample,ref,clip};
  });
}
