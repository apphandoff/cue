import path from "node:path";
import fs from "node:fs";
import sharp from "sharp";
import {add,cmp,contains,div,intersect,literal,max,min,sub,value,type Range,type Rat} from "./clock.js";
import {measuredAudio,sourceDomain} from "./anchors.js";
import {getNode} from "./direct.js";
import {mapLinear,type Occurrence} from "./editorial.js";
import {checkAbort,CueError,fail} from "./errors.js";
import type {Session} from "./evaluation.js";
import {sourceMatrix} from "./geometry.js";
import {evidence,type Evidence,type Instant} from "./graph.js";
import {atomic,sha} from "./io.js";
import {run} from "./media/ffprobe.js";
import {getIndex,instant,sampleAt} from "./media/index.js";
import {dataFor,observation,visionSlices} from "./observations.js";
import {verifyAssets} from "./project.js";
import {project,type M4} from "./renderer/mat.js";
import {gapFootprint,projected,type GapHit} from "./renderer/support.js";

export function windowAt(o:Occurrence,output:Range){
  return {source:sourceDomain(o,output),output};
}
/** Source rectangles use xywh. Output bounds include bilinear support
 * and use ltrb, matching the original crossing diagnostic. */
export class Footprint {
  sourceBox:GapHit["sourceBox"]=[Infinity,Infinity,0,0];
  outputBox:GapHit["outputBox"]=[Infinity,Infinity,-Infinity,-Infinity];
  add({sourceBox:[x,y,w,h],outputBox:box}:Pick<GapHit,"sourceBox"|"outputBox">) {
    const [l,t,u,v]=this.sourceBox;
    const left=Math.min(l,x),top=Math.min(t,y);
    this.sourceBox=[left,top,Math.max(x+w,l===Infinity?0:l+u)-left,Math.max(y+h,t===Infinity?0:t+v)-top];
    this.outputBox=[Math.min(this.outputBox[0],box[0]),Math.min(this.outputBox[1],box[1]),
      Math.max(this.outputBox[2],box[2]),Math.max(this.outputBox[3],box[3])];
  }
}
function toOutput(o:Occurrence,time:Rat) {
  const p=o.pieces[0];
  return mapLinear(time,p.source,p.out);
}
function mapped(o:Occurrence,source:Range) {
  return {source,output:source.map(t=>toOutput(o,t)) as Range};
}
function support(o:Occurrence,domain:Range,valid:Range[],gaps:{range:Range;code:string}[]) {
  const clip=(ranges:Range[])=>ranges.flatMap(r=>{
    const span=intersect(r,domain);
    return span?[mapped(o,span)]:[];
  });
  const observed=clip(valid);
  const missing=gaps.flatMap(g=>clip([g.range]).map(span=>({...span,code:g.code})));
  const repair=missing.map(({output,code})=>({
    code,range:output,
    validBefore:observed.filter(span=>cmp(span.output[1],output[0])<=0).at(-1)?.output[1]??null,
    validAfter:observed.find(span=>cmp(span.output[0],output[1])>=0)?.output[0]??null
  }));
  return {valid:observed,gaps:missing,repair,state:!observed.length?"unknown":missing.length?"partial":"observed"};
}
function speech(s:Session,o:Occurrence,domain:Range) {
  const id="speech:"+o.id;
  if(!o.asset.audio||!s.p.bindings[id]?.length){
    const code=o.asset.audio?"evidence_pending":"stream_missing";
    return {id,...support(o,domain,[],[{range:domain,code}]),words:[],pauses:[]};
  }
  const data=measuredAudio(s,o.id);
  const scoped=support(o,domain,data.valid,data.gaps),window=mapped(o,domain).output;
  function item(t:typeof data.pauses[number]) {
    const output=intersect([t.start,t.end],window);
    if(!output)return;
    const partial=!!(cmp(output[0],t.start)||cmp(output[1],t.end));
    return {...windowAt(o,output),...(partial?{partial}:{anchor:{clip:o.id,token:t.token},peak:t.peak})};
  }
  const words=data.words.flatMap(t=>{
    const timing=item(t);
    return timing?[{...timing,word:t.word}]:[];
  });
  const pauses=data.pauses.flatMap(t=>item(t)??[]);
  return {id,...scoped,provider:data.provider,artifact:data.artifact,words,pauses,
    state:data.state==="silent"&&scoped.state==="observed"?"silent":scoped.state};
}

/** Select thumbnails by the actual source index. Score every intervening
 * presentation in the requested window. A visual change is a candidate,
 * independent of the authored in/out points and of the codec's keyframes. */
async function pictures(s:Session,o:Occurrence,source:Range,detail:boolean,signal?:AbortSignal) {
  const a=o.asset,v=a.video!,{frames}=getIndex(s.dir,v);
  const start=sampleAt(s.dir,a,source[0]).displayID;
  const points:{pts:number;at:Rat;source:Rat;displayID:number}[]=[];
  for(let i=start;i<frames.length;i++){
    const {pts}=frames[i],t=sub(instant(v,pts),a.origin);
    if(cmp(t,source[1])>=0)break;
    const time=max(t,source[0]),at=toOutput(o,time);
    points.push({pts,at,source:time,displayID:i});
  }
  const count=detail?1:Math.min(6,points.length);
  const picks=Array.from({length:count},(_,i)=>points[Math.round(i*(points.length-1)/Math.max(1,count-1))]);
  const first=points[0].pts,last=points.at(-1)!.pts;
  const seek=Math.max(0,value(instant(v,first-v.startPTS))-.01);
  const stop=value(sub(add(source[1],a.origin),instant(v,v.startPTS)));
  const scale=Math.min(1,(detail?1280:640)/Math.max(...v.displaySize));
  const [width,height]=v.displaySize.map(d=>Math.max(2,2*Math.round(d*scale/2)));
  const filter=["select='between(pts,"+first+","+last+")'","scale="+width+":"+height,
    "scdet","metadata=print:key=lavfi.scd.score","select='"+picks.map(p=>"eq(pts,"+p.pts+")").join("+")+"'",
    "showinfo=checksum=0"].join(",");
  const {stdout,stderr}=await run("ffmpeg",["-nostdin","-hide_banner","-nostats","-xerror","-copyts",
    "-threads","4","-ss",seek.toFixed(6),"-t",(stop-seek).toFixed(6),"-i",a.path,"-map","0:"+v.index,"-an","-sn","-dn",
    "-vf",filter,"-fps_mode","passthrough","-frames:v",String(count),"-pix_fmt","rgb24",
    "-threads:v","1","-f","rawvideo","pipe:1"],{signal});
  checkAbort(signal);
  const pts=[...stderr.matchAll(/showinfo.*\bn:\s*\d+\s+pts:\s*(-?\d+)/g)].map(m=>+m[1]);
  const measured=[...stderr.matchAll(/metadata.*frame:\s*\d+\s+pts:\s*(-?\d+).*\r?\n.*lavfi.scd.score=([\d.]+)/g)];
  const stride=width*height*3;
  if(stdout.length!==count*stride||pts.length!==count||picks.some((p,i)=>pts[i]!==p.pts)||
     measured.length!==points.length||measured.some((m,i)=>+m[1]!==points[i].pts))
    fail("decode_identity","The context pictures or scene scores differ from the indexed presentations.",{node:o.id},4);
  const threshold=10;
  const candidates=measured.flatMap((m,i)=>+m[2]>=threshold?[{...points[i],score:+m[2]}]:[]);
  const strongest=measured.slice(1).map((m,i)=>({...points[i+1],score:+m[2]}))
    .sort((a,b)=>b.score-a.score).slice(0,3);
  const columns=Math.min(count,width>height?2:3),rows=Math.ceil(count/columns);
  const image=await sharp({create:{width:width*columns,height:height*rows,channels:3,background:"#000"}})
    .composite(picks.map((_,i)=>({input:stdout.subarray(i*stride,(i+1)*stride),
      raw:{width,height,channels:3 as const},left:(i%columns)*width,top:Math.floor(i/columns)*height})))
    .jpeg({quality:90}).toBuffer();
  checkAbort(signal);
  const file=path.join(s.dir,"cache","context",sha(image)+".jpg");
  fs.mkdirSync(path.dirname(file),{recursive:true});
  if(!fs.existsSync(file)||sha(fs.readFileSync(file))!==sha(image))atomic(file,image);
  const sheet={path:file,columns,cell:[width,height]};
  const matrices=picks.map(p=>projection(s,o.id,p.at)),firstMatrix=matrices[0];
  const constant=matrices.every(m=>JSON.stringify(m)===JSON.stringify(firstMatrix));
  const views=picks.map((p,i)=>({...p,uvToOutput:constant?undefined:matrices[i]}));
  return {points,views,sheet,uvToOutput:constant?firstMatrix:undefined,shots:{method:"ffmpeg-scdet",threshold,comparisons:points.length-1,
    state:points.length>1?"observed":"unknown",candidates,strongest}};
}
function projection(s:Session,clip:string,at:Rat) {
  const e=s.at(at),v=e.node(clip);
  if(v.type!=="video")fail("video_required","Choose a video occurrence.",{node:clip});
  try{return sourceMatrix(e,v)}
  catch(err){
    if(err instanceof CueError&&err.status===3)return null;
    throw err;
  }
}

type Pictures=Awaited<ReturnType<typeof pictures>>;
function observationWindow(s:Session,o:Occurrence,n:Evidence,source:Range,media:Pictures,detail:boolean,signal?:AbortSignal) {
  const slices=visionSlices(s,n,source);
  const gaps=slices.length?slices.flatMap(a=>a.gaps):[{code:"evidence_pending",range:source}];
  const coverage=support(o,source,slices.flatMap(a=>a.valid),gaps);
  const samples=[],interpolationGaps=[],unsupportedSpans:Range[]=[];
  let extentOfGaps:Footprint|undefined;
  const canInterpolate=n.type==="track"&&n.part!=="plane";
  for(const [index,point] of media.points.entries()){
    checkAbort(signal);
    const {at,pts}=point;
    if(canInterpolate){
      // Point tracks need the next presentation for every nonzero
      // fractional offset. The left endpoint itself may still be measured.
      const end=media.points[index+1]?.source??source[1];
      try{observation(s.at(toOutput(o,div(add(point.source,end),[2,1]))),n.id)}
      catch(err){
        if(!(err instanceof CueError&&["track_gap","evidence_pending"].includes(err.code)))throw err;
        if(coverage.valid.some(v=>cmp(v.source[0],point.source)<=0&&cmp(point.source,v.source[1])<0))
          interpolationGaps.push({...mapped(o,[point.source,end]),code:err.code,
            reason:typeof err.diagnostic.observed==="string"?err.diagnostic.observed:undefined});
      }
    }
    let obs;
    try{obs=observation(s.at(at),n.id)}
    catch(err){
      if(!(err instanceof CueError&&["track_gap","matte_gap","evidence_pending"].includes(err.code)))throw err;
      if(detail)samples.push({...point,code:err.code});
      continue;
    }
    const {sample,artifact}=obs,{uv,H,confidence,separation,planes}=sample;
    const m=projection(s,o.id,at);
    const uncertain=separation?.ownership?.runs??[];
    if(separation?.unsupported||uncertain.length){
      const last=unsupportedSpans.at(-1),end=media.points[index+1]?.source??source[1];
      if(last&&!cmp(last[1],point.source))last[1]=end;
      else unsupportedSpans.push([point.source,end]);
      if(m)for(const sourceBox of [...(separation?.gaps??[]),...uncertain]){
        extentOfGaps??=new Footprint();
        extentOfGaps.add({sourceBox,outputBox:gapFootprint(m,artifact.size,sourceBox)});
      }
    }
    if(!media.views.some(v=>v.pts===pts))continue;
    const base={at,pts,confidence:detail?confidence:confidence&&+confidence.toFixed(3)};
    if(n.type==="track"){
      const sourcePoint=uv&&uv.map((x,i)=>x*artifact.size[i]);
      const xy=uv&&m&&project(m,...uv);
      samples.push({...base,H,uv:detail?uv:uv?.map(x=>+x.toFixed(5)),
        sourcePoint:detail?sourcePoint:undefined,output:detail?xy:xy?.map(x=>+x.toFixed(2))});
      continue;
    }
    const unsupported:{sourceBox:GapHit["sourceBox"];outputBox:GapHit["outputBox"]|null;reason?:GapHit["reason"]}[]|null=detail&&separation&&(!separation.unsupported||separation.gaps?.length)?
      (separation.gaps??[]).map(sourceBox=>({sourceBox,outputBox:m&&gapFootprint(m,artifact.size,sourceBox)})):null;
    // The half-opacity core is a visual cue, not a guarantee of ownership.
    const box=separation?.ownership?.core,[w,h]=artifact.size;
    const core=box&&{sourceBox:box,outputBox:m&&projected(m,box[0]/w,box[1]/h,(box[0]+box[2])/w,(box[1]+box[3])/h)};
    if(unsupported)for(const sourceBox of uncertain)
      unsupported.push({sourceBox,outputBox:m&&gapFootprint(m,artifact.size,sourceBox),reason:"ownership_unresolved"});
    samples.push({...base,core,unsupportedPixels:separation?.unsupported??null,
      ...(uncertain.length&&{ownershipUnresolved:true}),
      ...(separation&&!separation.ownership&&{ownershipMissing:true}),...(detail&&{unsupported})});
  }
  const artifacts=slices.map(a=>{
    const data=dataFor(s,a);
    return {digest:a.digest,provider:a.method,ref:data.ref,
      ...mapped(o,intersect(a.domain,s.p.artifacts[a.digest].domain)!)};
  });
  return {id:n.id,...coverage,...(n.type==="track"?{part:n.part,interpolationGaps}:
    {unsupported:unsupportedSpans.map(r=>mapped(o,r)),unsupportedBounds:extentOfGaps}),artifacts,samples};
}
export async function context(s:Session,id:string,range:[string|Rat,string|Rat]|undefined,at:Instant|undefined,signal?:AbortSignal) {
  const n=getNode(s.p,id),{size,fps}=s.p.format;
  if(n.type!=="video")fail("video_required","Choose a video occurrence.",{node:id});
  const live=s.live(n),o=s.occurrence(id),a=o.asset,v=a.video!,detail=at!==undefined;
  const start=detail?s.time(at):literal(range![0],fps);
  const requested:Range=[start,detail?o.end:literal(range![1],fps)];
  const output=live&&intersect(live,requested);
  if(!output||detail&&!contains(output,start))fail("evidence_range","Choose a range overlapping this video.",{node:id,project:requested});
  const domain=sourceDomain(o,output),index=getIndex(s.dir,v);
  const first=sampleAt(s.dir,a,domain[0]).displayID;
  const stop=index.frames[first+(detail?0:179)]?.endPTS;
  const end=stop==null?output[1]:min(output[1],toOutput(o,sub(instant(v,stop),a.origin)));
  const next=!detail&&cmp(end,output[1])<0?{op:"measure",what:"context",id,rev:s.p.rev,range:[end,output[1]]}:undefined;
  output[1]=end;
  const source=sourceDomain(o,output);
  await verifyAssets(s.p,signal,new Set([a.id]));
  const media=await pictures(s,o,source,detail,signal);
  const cuts=[o.at,o.end].flatMap((at,i)=>cmp(at,output[0])>=0&&cmp(at,output[1])<=0?
    [{at,source:source[i],anchor:id+(i?".end":".start")}]:[]);
  const spoken=speech(s,o,source);
  type EvidenceMap=Record<string,Awaited<ReturnType<typeof observationWindow>>>;
  const tracks:EvidenceMap={},subjects:EvidenceMap={};
  for(const item of s.list)if(evidence(item)&&item.clip===id){
    const target=item.type==="track"?tracks:subjects;
    target[item.id]=observationWindow(s,o,item,source,media,detail,signal);
  }
  const gaps=[spoken,...Object.values(tracks),...Object.values(subjects)].flatMap(x=>
    x.gaps.map(g=>({id:x.id,...g})));
  const interpolation=Object.values(tracks).flatMap(x=>"interpolationGaps" in x?x.interpolationGaps.map(g=>({id:x.id,...g,use:"interpolation"})):[]);
  const unrequested=Object.entries({tracks,subjects}).filter(([,items])=>!Object.keys(items).length).map(([kind])=>kind);
  const firstGap=Object.values(subjects).find(x=>"unsupported" in x&&x.unsupported.length);
  const detailAt=!detail&&firstGap&&"unsupported" in firstGap?firstGap.unsupported[0].output[0]:undefined;
  return {id,asset:a.id,digest:a.digest,size,fps,sourceSize:v.displaySize,timeBase:v.timeBase,origin:a.origin,unrequested,
    source,output,rate:o.pieces[0].rate,cuts,shots:media.shots,sheet:media.sheet,views:media.views,uvToOutput:media.uvToOutput,
    speech:spoken,tracks,subjects,next,detail:detailAt&&{op:"measure",what:"context",id,rev:s.p.rev,at:detailAt},
    state:gaps.length||interpolation.length?"partial":"ready",
    gaps:[...new Set([...gaps,...interpolation].map(g=>g.id+" "+g.code))]};
}

type ContextPage=Awaited<ReturnType<typeof context>>;
function unionBox(boxes:unknown[]) {
  const valid=boxes.filter((x):x is number[]=>Array.isArray(x)&&x.length===4&&x.every(v=>typeof v==="number"&&Number.isFinite(v)));
  if(!valid.length)return undefined;
  const left=Math.min(...valid.map(x=>x[0])),top=Math.min(...valid.map(x=>x[1]));
  const right=Math.max(...valid.map(x=>x[0]+x[2])),bottom=Math.max(...valid.map(x=>x[1]+x[3]));
  return [left,top,right-left,bottom-top];
}
function compactEvidence(value:any) {
  const samples=(value.samples??[]).map((sample:any)=>({
    at:sample.at,pts:sample.pts,confidence:sample.confidence,
    ...(sample.uv?{uv:sample.uv}:{}),...(sample.output?{output:sample.output}:{}),
    ...(sample.core?{core:sample.core}:{}),
    ...(sample.unsupportedPixels!=null?{unsupportedPixels:sample.unsupportedPixels}:{}),
    ...(sample.ownershipUnresolved?{ownershipUnresolved:true}:{}),
    ...(sample.ownershipMissing?{ownershipMissing:true}:{}),
    ...(sample.unsupported?.length?{unsupported:sample.unsupported}: {})
  }));
  const coreBounds=unionBox(samples.map((sample:any)=>sample.core?.sourceBox));
  const coreOutputBounds=unionBox(samples.map((sample:any)=>sample.core?.outputBox));
  return {
    id:value.id,state:value.state,...(value.part?{part:value.part}:{}),
    valid:value.valid,gaps:value.gaps,repair:value.repair,
    artifacts:(value.artifacts??[]).map((a:any)=>({digest:a.digest,provider:a.provider,ref:a.ref,source:a.source,output:a.output})),
    ...(coreBounds||coreOutputBounds||value.unsupportedBounds?{support:{
      ...(coreBounds?{coreSourceBox:coreBounds}:{}),
      ...(coreOutputBounds?{coreOutputBox:coreOutputBounds}:{}),
      ...(value.unsupportedBounds?{gapFootprint:value.unsupportedBounds}: {})
    }}:{}),
    samples
  };
}
/** Compact, read-only agent receipt. It preserves source-time identity while
 * keeping repeated per-frame internals behind the existing `at` detail query. */
export async function legibility(s:Session,id:string,range:[string|Rat,string|Rat]|undefined,signal?:AbortSignal) {
  const page=await context(s,id,range,undefined,signal) as ContextPage;
  return {
    surface:"legibility-v1",id:page.id,asset:page.asset,digest:page.digest,
    size:page.size,sourceSize:page.sourceSize,fps:page.fps,timeBase:page.timeBase,origin:page.origin,rate:page.rate,
    source:page.source,output:page.output,cuts:page.cuts,
    views:page.views.map((v:any)=>({pts:v.pts,displayID:v.displayID,source:v.source,output:v.at})),
    sheet:page.sheet,
    speech:{state:page.speech.state,valid:page.speech.valid,gaps:page.speech.gaps,repair:page.speech.repair,
      words:page.speech.words.map((w:any)=>({word:w.word,source:w.source,output:w.output,anchor:w.anchor,peak:w.peak})),
      pauses:page.speech.pauses.map((p:any)=>({source:p.source,output:p.output,anchor:p.anchor,peak:p.peak}))},
    tracks:Object.fromEntries(Object.entries(page.tracks).map(([key,value])=>[key,compactEvidence(value)])),
    subjects:Object.fromEntries(Object.entries(page.subjects).map(([key,value])=>[key,compactEvidence(value)])),
    next:page.next,detail:page.detail,state:page.state,gaps:page.gaps
  };
}
