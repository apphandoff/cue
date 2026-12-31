import {cmp,contains,frame,intersect,max,sub,tick,value,type Range,type Rat} from "./clock.js";
import {Footprint,windowAt} from "./context.js";
import {applyDirect} from "./direct.js";
import {mapLinear,sourceAt} from "./editorial.js";
import {checkAbort,CueError,type Diagnostic} from "./errors.js";
import {Session,type Evaluation} from "./evaluation.js";
import {fit,sourceMatrix,tracked} from "./geometry.js";
import {evidence,visible,type NodeOf,type Visual} from "./graph.js";
import {observation,visionSlices} from "./observations.js";
import {Picture} from "./picture.js";
import type {GapHit} from "./renderer/support.js";
import {validate} from "./validate.js";

type Span=ReturnType<typeof windowAt>;
type Failure={at:Rat;source:Rat;pts:number;code:string;footprint:GapHit[]|ReturnType<typeof crop>|null};
type Bound={path:string;value:number|Rat};
export interface FailureSupport {
  node:string;clip:string;asset:string;timeBase:Rat;range:Span;
  valid:Span[];failures:(Span&{samples:Failure[];count:number;bounds?:Footprint})[];
  nearest:Span|null;verified?:Bound[];minimumZoom?:number;
  nearby?:{at:Rat;source:Rat;pts:number;uv?:number[];output:number[]};
  refinement?:{targets:string[];range:Range;edges:"temporal"};
}
function consumer(s:Session,d:Diagnostic,t:Rat) {
  const matches=(n:Visual)=>n.behind===d.requestId||n.follow?.track===d.requestId||
    n.type==="video"&&(n.lock?.track===d.requestId||n.cutout===d.requestId);
  const e=s.at(t),node=s.p.nodes[d.node!];
  if(node&&visible(node)&&(d.code==="crop_unsupported"||matches(node)))return node;
  return s.list.filter(visible).find(n=>matches(n)&&e.activeAt(n.id));
}

/** The lock gate already computed the four output corners in local pixels.
 * Inverse zoom contracts those corners toward the measured track. Solve each
 * border inequality there, then test the rounded bound on the entire graph. */
function crop(e:Evaluation,v:NodeOf<"video">,d:Diagnostic) {
  const {corners,zoom}=d.observed as {corners:number[][];zoom:number};
  const {source,size,uv}=fit(e,v),pin=observation(e,v.lock!.track).sample.uv!;
  let minimumZoom=0;
  const sourceCorners=corners.map(corner=>corner.map((x,i)=>{
    const center=((pin[i]-uv[i])/uv[i+2]-.5)*size[i];
    const edge=Math.sign(x)*size[i]/2;
    if(Math.abs(x)>size[i]/2){
      const ratio=(x-center)/(edge-center);
      minimumZoom=ratio>1?Math.max(minimumZoom,zoom*ratio):Infinity;
    }
    return (uv[i]+(x/size[i]+.5)*uv[i+2])*source[i];
  }));
  return {sourceCorners,sourceBox:uv.map((x,i)=>x*source[i%2]),outputSize:e.format.size,
    minimumZoom:Number.isFinite(minimumZoom)?minimumZoom:null};
}
function verified(s:Session,set:Bound[]) {
  try{
    const {project}=applyDirect(s.p,{set});
    return !validate(new Session(s.dir,project)).length;
  }catch(err){
    if(!(err instanceof CueError))throw err;
    return false;
  }
}

/** Only the failure path pays for the complete support sweep. Keep the
 * original first-hit diagnostic and use the exact same exposure schedule,
 * projection, ink and observation gates as the rejected candidate. */
export function explainFailure(s:Session,error:unknown,signal?:AbortSignal) {
  if(!(error instanceof CueError)||!["background_unsupported","crop_unsupported","track_gap","matte_gap"].includes(error.code))return;
  const d=error.diagnostic,project=d.project as Range|undefined;
  if(!project)return;
  const at=project[0],owner=consumer(s,d,at);
  if(!owner)return;
  const cropLock=d.code==="crop_unsupported",request=s.p.nodes[d.requestId!];
  const clip=cropLock?owner.id:request&&evidence(request)?request.clip:undefined;
  if(!clip)return;
  const o=s.occurrence(clip),clipSpan=s.live(s.p.nodes[clip] as Visual),live=s.live(owner);
  if(!live||!clipSpan)return;
  const crossing=d.code==="background_unsupported";
  const range=intersect(clipSpan,live);
  if(!range)return;
  const {fps}=s.p.format,picture=new Picture(s);
  const support:FailureSupport={node:owner.id,clip,asset:o.asset.id,timeBase:o.asset.video!.timeBase,
    range:windowAt(o,range),valid:[],failures:[],nearest:null};
  let zoom=0,refinement:Range|undefined;
  const [start,end]=range.map(t=>tick(t,fps)),[lo,hi]=s.p.format.range.map(t=>tick(t,fps));
  for(let i=Math.max(lo,start-1);i<Math.min(hi,end+1);i++){
    checkAbort(signal);
    const time=frame(i,fps),samples:Failure[]=[];
    const exposures=picture.schedule(time).filter(x=>contains(range,x.time));
    if(!exposures.length)continue;
    for(const sample of exposures){
      const e=s.at(sample.time),v=e.node(clip);
      if(v.type!=="video"||(crossing&&!e.activeAt(owner.id)))continue;
      const hits:GapHit[]=[];
      try{
        if(crossing)new Picture(s,h=>hits.push(h)).object(e,v,false,undefined,[e.visual(owner.id)]);
        else if(cropLock)sourceMatrix(e,v);
        else observation(e,d.requestId!);
      }catch(err){
        if(!(err instanceof CueError)||err.status!==3)throw err;
        let footprint:Failure["footprint"]=hits.length?hits:null;
        if(hits.some(h=>!h.reason)&&!refinement){
          const {artifact}=observation(e,d.requestId!);
          if(artifact.method==="edgesam-matanyone-e"&&!artifact.provenance.temporalEdges){
            const domain=intersect(s.p.artifacts[artifact.digest].domain,support.range.source)!;
            const p=o.pieces[0];
            refinement=domain.map(t=>mapLinear(t,p.source,p.out)) as Range;
          }
        }
        if(err.code==="crop_unsupported"){
          footprint=crop(e,v,err.diagnostic);
          zoom=Math.max(zoom,footprint.minimumZoom??Infinity);
        }
        samples.push({at:e.t,source:sourceAt(o,e.t).source,pts:e.source(clip).pts,code:err.code,footprint});
      }
    }
    const outputFrame:Range=[time,frame(i+1,fps)];
    const interval=intersect(range,outputFrame)??intersect(clipSpan,outputFrame);
    if(!interval)continue;
    const last=(samples.length?support.failures:support.valid).at(-1);
    if(last&&!cmp(last.output[1],interval[0])){
      last.output[1]=interval[1];
      last.source[1]=windowAt(o,interval).source[1];
    }else if(samples.length)support.failures.push({...windowAt(o,interval),samples:[],count:0});
    else support.valid.push(windowAt(o,interval));
    if(samples.length){
      const run=support.failures.at(-1)!;
      run.count+=samples.length;
      for(const sample of samples){
        const footprint=sample.footprint;
        if(Array.isArray(footprint)){
          run.bounds??=new Footprint();
          for(const hit of footprint)run.bounds.add(hit);
        }
        if(!run.samples.length)run.samples.push({...sample,footprint:Array.isArray(footprint)?footprint.slice(0,1):footprint});
      }
    }
  }
  if(!support.failures.length)return;
  const distance=({output:[lo,hi]}:Span)=>value(max(sub(lo,at),sub(at,hi)));
  const candidates=support.valid.slice();
  if(!candidates.length&&!crossing&&!cropLock&&request&&evidence(request)){
    for(const a of visionSlices(s,request,windowAt(o,clipSpan).source))
      for(const source of a.valid){
        const p=o.pieces[0];
        candidates.push({source,output:source.map(t=>mapLinear(t,p.source,p.out)) as Range});
      }
  }
  support.nearest=candidates.sort((a,b)=>distance(a)-distance(b))[0]??null;
  d.support=support;
  if(request?.type==="track"&&support.nearest){
    const [lo,hi]=support.nearest.output;
    const t=frame(cmp(hi,at)<=0?tick(hi,fps)-1:tick(lo,fps),fps);
    if(contains(support.nearest.output,t)){
      const {ref,sample,xy}=tracked(s.at(t),request.id);
      support.nearby={at:t,source:sourceAt(o,t).source,pts:ref.pts,uv:sample.uv,output:xy};
    }
  }
  if(refinement)support.refinement={targets:[d.requestId!],range:refinement,edges:"temporal"};
  if(cropLock&&zoom>0&&Number.isFinite(zoom)){
    support.minimumZoom=zoom;
    const set=[{path:clip+".lock.zoom",value:Math.ceil(zoom*10000)/10000}];
    if(verified(s,set))support.verified=set;
  }else if(support.nearest&&owner.type!=="video"){
    const set=support.nearest.output.flatMap((t,i)=>tick(t,fps)!==tick(live[i],fps)?
      [{path:owner.id+(i?".until":".at"),value:t}]:[]);
    if(set.length&&verified(s,set))support.verified=set;
  }
  if(support.verified)d.repair="Reapply the rejected edit with the verified field values in support.verified.";
  else if(support.nearest)d.repair="The nearest supported interval for this constraint is in support.nearest.";
}
