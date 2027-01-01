import {ZERO,ONE,rat,add,sub,mul,div,cmp,min,max,tick,contains,intersect,type Rat,type Range} from "./clock.js";
import {fail} from "./errors.js";
import type {MediaAsset} from "./media/index.js";
import type {AudioSpan} from "./sound/index.js";
export interface Knot {local:Rat;source:Rat}
export interface Segment {id:string;knots:Knot[];muted?:boolean}
export interface Piece {key:string;muted?:boolean;out:Range;source:Range;rate:Rat}
export interface Occurrence {
  id:string;asset:MediaAsset;at:Rat;end:Rat;audio:boolean;pieces:Piece[];
}
export interface Timing {
  id:string;asset:MediaAsset;at:Rat;until?:Rat;source:Range;limit:Range;rate?:Rat;
  segments?:Segment[];audio:boolean;sync?:Rat;
}
export const mapLinear=(x:Rat,a:Range,b:Range)=>add(b[0],mul(sub(x,a[0]),div(sub(b[1],b[0]),sub(a[1],a[0]))));
export function mapOccurrence(input:Timing):Occurrence{
  const {id,asset,source,limit,rate=ONE,until,sync,audio}=input;
  let {segments,at}=input;
  const bad=(msg:string,observed?:unknown,code="map_invalid"):never=>fail(code,msg,{node:id,address:id+(segments?".map":".src"),observed,required:limit});
  if(!segments){
    if(cmp(rate,ZERO)<=0||cmp(source[0],source[1])>=0)bad("Use an increasing source range and positive rate, or provide an explicit map.");
    if(sync){
      if(!contains(source,sync))bad("The sync marker lies outside the source range.",sync,"sync_range");
      at=sub(at,div(sub(sync,source[0]),rate));
    }
    const duration=div(sub(source[1],source[0]),rate);
    segments=[{id:"main",knots:[{local:ZERO,source:source[0]},{local:duration,source:source[1]}]}];
  }else if(sync)bad("Explicit maps position their own markers. Remove sync.");
  if(!segments.length)bad("A map requires at least one segment.");
  let last=ZERO;
  const pieces:Piece[]=[];
  for(const seg of segments){
    if(seg.knots.length<2||cmp(seg.knots[0].local,last)!==0)
      bad("Segments must join at the same project instant and begin at zero.",{segment:seg.id,required:last});
    for(let i=1;i<seg.knots.length;i++){
      const a=seg.knots[i-1],b=seg.knots[i];
      if(cmp(a.local,b.local)>=0)bad("Local map times must increase.",{segment:seg.id,knots:[i-1,i]});
      if(!contains(limit,a.source)||cmp(b.source,limit[0])<0||cmp(b.source,limit[1])>0)
        bad("A source knot lies outside the stream.",{segment:seg.id,range:[a.source,b.source]},"source_range");
      const speed=div(sub(b.source,a.source),sub(b.local,a.local));
      if(cmp(speed,ZERO)<=0&&audio&&!seg.muted)
        bad("Set audio:false on the occurrence or this map segment for reverse or freeze.",seg.id,"audio_reverse");
      const left=add(at,a.local),right=add(at,b.local);
      if(!until||cmp(left,until)<0){
        const end=until?min(until,right):right;
        pieces.push({key:seg.id,...seg.muted?{muted:true}:{},out:[left,end],source:[a.source,add(a.source,mul(speed,sub(end,left)))],rate:speed});
      }
      last=b.local;
    }
  }
  const available=add(at,last);
  if(until&&(cmp(until,available)>0||cmp(until,at)<=0))bad("The occurrence end must lie within the available map.",{at,until,available},"media_window");
  return {id,asset,at,end:until??available,audio:audio&&!!asset.audio&&pieces.some(p=>!p.muted),pieces};
}
export function pieceAt(occ:Occurrence,t:Rat){
  let lo=0,hi=occ.pieces.length;
  while(lo<hi){
    const mid=(lo+hi)>>>1;
    if(cmp(occ.pieces[mid].out[1],t)<=0)lo=mid+1;
    else hi=mid;
  }
  const p=occ.pieces[lo];
  if(!p||!contains(p.out,t))fail("occurrence_inactive","This occurrence has no image at the requested time.",{
    node:occ.id,project:[t,t],required:[occ.at,occ.end],repair:"Use a project instant inside this occurrence or extend the authored source range."});
  return p;
}
export function sourceAt(occ:Occurrence,t:Rat){
  const p=pieceAt(occ,t);
  return {source:add(p.source[0],mul(p.rate,sub(t,p.out[0]))),segment:p.key};
}
/** Project intervals are half open. On a reverse segment the upper source
 * endpoint belongs to the edit. Include its exact PTS (or held sample)
 * without extending the request across the next presentation. */
export function sourceRanges(occ:Occurrence,range:Range,audio=false){
  const spans:Range[]=[];
  const unit:Rat=audio?[1,48000]:occ.asset.video?.timeBase??[1,48000];
  const origin=audio?ZERO:occ.asset.origin;
  const after=(x:Rat)=>sub(mul(unit,rat(1-tick(sub(ZERO,add(x,origin)),[unit[1],unit[0]]))),origin);
  for(const piece of occ.pieces){
    const active=intersect(piece.out,range);
    if(!active)continue;
    const [a,b]=active.map(t=>mapLinear(t,piece.out,piece.source));
    const span:Range=cmp(a,b)<0?[a,b]:[b,after(a)];
    if(audio)for(let i=0;i<2;i++)span[i]=rat(tick(span[i]),48000);
    if(cmp(...span)<0)spans.push(span);
  }
  if(!spans.length)fail("evidence_range","No source samples in this interval.",{node:occ.id,project:range});
  // Coalesce only touching or overlapping support. Never submit a cut
  // sentence to speech recognition or run vision over a deleted interval.
  const merged:Range[]=[];
  for(const span of spans.sort((a,b)=>cmp(a[0],b[0]))){
    const last=merged.at(-1);
    if(last&&cmp(span[0],last[1])<=0)last[1]=max(last[1],span[1]);
    else merged.push(span);
  }
  return merged;
}
/** A measured source interval may reappear more than once in the edit. */
export function projectRanges(occ:Occurrence,range:Range) {
  return occ.pieces.flatMap(p=>{
    const [a,b]=p.source;
    if(!cmp(a,b))return contains(range,a)?[{source:p.source,output:p.out}]:[];
    const source=intersect(range,[min(a,b),max(a,b)]);
    if(!source)return [];
    const output=source.map(t=>mapLinear(t,p.source,p.out)) as Range;
    if(cmp(a,b)>0)output.reverse();
    return [{source,output}];
  });
}
export function sourceBounds(occ:Occurrence):Range{
  const xs=occ.pieces.flatMap(p=>p.source);
  return [xs.reduce(min),xs.reduce(max)];
}
export function cuts(occ:Occurrence){
  const result=[occ.at,occ.end];
  for(let i=1;i<occ.pieces.length;i++){
    const a=occ.pieces[i-1],b=occ.pieces[i];
    if(cmp(a.source[1],b.source[0])!==0)result.push(b.out[0]);
  }
  return result;
}
export interface Mapped {segment:string;start:Rat;end:Rat;mid:Rat;peak?:Rat}
export interface Observation {start:number;end:number;peak?:number}
/** A word can straddle continuous speed knots, but cannot straddle an editorial jump. */
export function inverseCandidates(occ:Occurrence,observation:Observation){
  const a=rat(observation.start,48000),b=rat(observation.end,48000),point=cmp(a,b)===0;
  const result:Mapped[]=[],held:string[]=[],partial:string[]=[],reverse:string[]=[];
  const mid=div(add(a,b),[2,1]),peak=observation.peak==null?undefined:rat(observation.peak,48000);
  for(let i=0;i<occ.pieces.length;i++){
    const p=occ.pieces[i],s=cmp(p.rate,ZERO);
    if(!s){
      if(cmp(a,p.source[0])<=0&&cmp(b,p.source[0])>=0)held.push(p.key);
      continue;
    }
    if(s<0){
      if(point&&cmp(a,p.source[0])<=0&&cmp(a,p.source[1])>0){
        const t=mapLinear(a,p.source,p.out);
        result.push({start:t,end:t,mid:t,segment:p.key});
      }else if(!point&&cmp(b,p.source[1])>0&&cmp(a,p.source[0])<0)reverse.push(p.key);
      continue;
    }
    if(!contains(p.source,a)){
      if(cmp(p.source[0],a)>0&&cmp(p.source[0],b)<0)partial.push(p.key);
      continue;
    }
    const seq=[p];
    let j=i;
    while(cmp(seq.at(-1)!.source[1],b)<0&&j+1<occ.pieces.length){
      const next=occ.pieces[++j];
      if(cmp(next.source[0],seq.at(-1)!.source[1])!==0||cmp(next.rate,ZERO)<=0)break;
      seq.push(next);
    }
    if(cmp(seq.at(-1)!.source[1],b)<0){partial.push(p.key);continue}
    const map=(v:Rat)=>{
      const x=seq.find(q=>cmp(v,q.source[1])<=0)??seq.at(-1)!;
      return mapLinear(v,x.source,x.out);
    };
    result.push({segment:p.key,start:map(a),end:map(b),mid:map(mid),peak:peak&&map(peak)});
  }
  return {result,held,partial,reverse};
}
export function invert(occ:Occurrence,obs:Observation,segment?:string,node=occ.id):Mapped{
  const {result,held,partial,reverse}=inverseCandidates(occ,obs);
  const exact=segment?result.filter(c=>c.segment===segment):result;
  // A simple trim has no authored branch choice. Its first split can yield zero, one or many images.
  const matches=segment==="main"&&!exact.length?result:exact;
  if(matches.length===1&&!held.length)return matches[0];
  const code=held.length?"anchor_held":matches.length>1?"anchor_ambiguous":partial.length?"anchor_cut":reverse.length?"anchor_reverse":"anchor_removed";
  fail(code,"The bound source observation does not map to a unique intact occurrence.",{node,address:node,
    observed:{asset:occ.asset.id,occurrence:occ.id,segment,sourceSamples:[obs.start,obs.end],candidates:result,held,partial,reverse},
    repair:"Keep the complete source interval on the bound branch, or explicitly choose a different token or instant."});
}
export function audioSpans(occ:Occurrence,controls:Pick<AudioSpan,"gain"|"pan"|"duck"|"reduction"|"fade">={}):AudioSpan[]{
  if(!occ.audio)return [];
  const {asset,id}=occ,stream=asset.audio;
  if(!stream)fail("stream_missing","No production audio stream is available.",{node:id,observed:asset.id});
  const audible=occ.pieces.filter(p=>!p.muted);
  return audible.map((p,i)=>({
    sourceJump:i>0&&cmp(audible[i-1].source[1],p.source[0])!==0,
    id,path:asset.path,digest:asset.digest,channels:stream.channels,stream:stream.index,origin:stream.origin,rate:p.rate,
    outStart:tick(p.out[0]),outEnd:tick(p.out[1]),sourceStart:tick(p.source[0]),sourceEnd:tick(p.source[1]),...controls
  })).filter(s=>s.outEnd>s.outStart);
}
