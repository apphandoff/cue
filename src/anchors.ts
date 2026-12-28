import type {Anchor,Project,Node,Artifact} from "./project.js";
import {readBlob} from "./project.js";
import {cmp,rat,tick,sub,type Range,type Rat} from "./clock.js";
import {node,ordered,direct} from "./addresses.js";
import {streamRange} from "./media/index.js";
import {inverseCandidates,invert,mapOccurrence,sourceBounds,type Occurrence,type Mapped} from "./editorial.js";
import {normalizeWord,type AudioEvidence,type AudioToken,type PrepareAudioRequest} from "./sound/index.js";
import {hash} from "./io.js";
import {fail} from "./errors.js";
import {str,num,seconds,stamp,type Datum} from "./values.js";
import type {Expr} from "./language.js";

export interface AnchorContext {
  project:Project;dir:string;
  occurrence(id:string):Occurrence;
  expr(e:Expr):Datum;
  anchor(id:string):Anchor;
}
export function dialogue(p:Project,n:Node){
  const explicit=direct(n.p.in??n.p.clip);
  if(explicit)return explicit;
  const options=ordered(p).filter(item=>item.op==="footage"&&item.p.audio!==false&&typeof item.p.asset==="string"&&p.assets[item.p.asset]?.audio);
  if(options.length!==1)fail("dialogue_ambiguous","Name the dialogue occurrence with in=.",{node:n.id,observed:options.map(x=>x.id)});
  return options[0].id;
}
export const isSpeech=(op:string)=>["word","pause","speech_align","transient"].includes(op);
export interface AudioTask {
  id:string;kind:"speech"|"transient";source:string;occ:Occurrence;domain:Range;fingerprint:string;request:PrepareAudioRequest;
}
export function audioTask(ctx:AnchorContext,n:Node):AudioTask {
  const p=ctx.project;
  if(n.op==="pause"){
    const parent=direct(n.p.after);
    if(!parent||node(p,parent).op!=="word")fail("pause_binding","A pause requires a specific spoken word.",{node:n.id});
    return audioTask(ctx,node(p,parent));
  }
  const kind=n.op==="transient"?"transient":"speech";
  let occ:Occurrence;
  if(kind==="transient"&&typeof n.p.in==="string"){
    const asset=p.assets[n.p.in];
    if(!asset?.audio)fail("stream_missing","No audio stream for this marker.",{node:n.id});
    const range=streamRange(asset,asset.audio);
    occ=mapOccurrence({asset,id:"@"+asset.id,audio:true,source:range,limit:range,at:range[0]});
  }else occ=ctx.occurrence(dialogue(p,n));
  const asset=p.assets[occ.asset.id],stream=asset.audio;
  if(!stream)fail("stream_missing","The requested source has no audio stream.",{node:n.id,observed:asset.id});
  const chosen=n.op==="speech_align"?n:ordered(p).find(x=>x.op==="speech_align"&&direct(x.p.clip)===occ.id);
  const get=(field:string)=>chosen?.p[field]!=null?str(ctx.expr(chosen.p[field])):undefined;
  const provider=get("provider")??"local";
  if(provider!=="local"&&provider!=="groq")fail("provider_unavailable","Unsupported speech provider.",{node:n.id,observed:provider},3);
  const domain=sourceBounds(occ),start=tick(domain[0]),end=tick(domain[1]);
  const request:PrepareAudioRequest={path:asset.path,digest:asset.digest,stream:stream.index,origin:stream.origin,channels:stream.channels,
    start,end,kind,provider,language:get("language"),transcript:get("transcript")??asset.transcript,timed:asset.tokens};
  const identity={...request,path:undefined,start:undefined,end:undefined};
  return {id:kind==="speech"&&chosen?chosen.id:kind+":"+occ.id,kind,source:asset.id,occ,domain,fingerprint:hash(identity),request};
}
export function boundAudio(p:Project,task:AudioTask,full=true){
  const compatible=(a:Artifact|undefined)=>a&&a.fingerprint===task.fingerprint&&(!full||
    cmp(a.domain[0],task.domain[0])<=0&&cmp(a.domain[1],task.domain[1])>=0);
  const current=p.artifacts[p.bindings[task.id]];
  return compatible(current)?current:Object.values(p.artifacts).find(a=>compatible(a));
}
export function needed(n:Node,id:string,source:string,domain:Range):never{
  fail("evidence_pending","This binding needs prepared source observations.",{
    node:n.id,requestId:id,observed:{source,domain},repair:"Prepare "+n.id+" and inspect the resulting observations."},3);
}
const evidence=new WeakMap<Project,Map<string,AudioEvidence>>();
export function audioData(dir:string,p:Project,a:Artifact){
  let stored=evidence.get(p);
  if(!stored){stored=new Map();evidence.set(p,stored)}
  const prior=stored.get(a.blob);
  if(prior)return prior;
  const data=readBlob<AudioEvidence>(dir,a.blob);
  if(data.digest!==a.digest||data.metadata.source!==a.assetDigest)fail("evidence_stale","Audio evidence no longer matches its source.",{observed:a.digest},3);
  stored.set(a.blob,data);return data;
}
function observed(t:AudioToken){return {start:t.startSample,end:t.endSample,peak:t.peakSample}}
function bind(n:Node,task:AudioTask,a:Artifact,data:AudioEvidence,ctx:AnchorContext):Anchor{
  const occ=task.occ,query=hash(n.p);
  const pick=(token:string,segment:string,start:number,end:number,peak?:number,strength?:number):Anchor=>
    ({anchor:[occ.id,segment,a.digest,token,"start"],query,start,end,peak,strength});
  const nth=n.p.nth!=null?num(ctx.expr(n.p.nth)):undefined;
  if(nth!==undefined&&(!Number.isInteger(nth)||nth<1))fail("ordinal_invalid","nth is one-based.",{node:n.id});
  if(n.op==="pause"){
    const prev=ctx.anchor(direct(n.p.after)!);
    const min=n.p.min==null?8640:tick(seconds(ctx.expr(n.p.min)));
    const gap=data.pauses.find(([start,end])=>start>=prev.end&&end-start>=min);
    if(!gap)fail("pause_missing","No measured speech-free gap meets the minimum.",{node:n.id,observed:{after:prev.end,min}},3);
    const mapped=invert(occ,{start:gap[0],end:gap[1]},prev.anchor[1],n.id);
    return pick("gap:"+gap[0],mapped.segment,...gap);
  }
  if(n.op==="transient"){
    const all=data.transients.flatMap(onset=>inverseCandidates(occ,{start:onset.sample,end:onset.sample}).result.map(t=>({onset,t})))
      .sort((a,b)=>cmp(a.t.start,b.t.start));
    const found=all[(nth??1)-1];
    if(!found)fail("transient_missing","No supported onset at that ordinal.",{node:n.id,observed:all.length},3);
    const {sample,strength}=found.onset;
    return pick("onset:"+sample,found.t.segment,sample,sample,sample,strength);
  }
  if(data.state==="silent"||data.state==="unvoiced")fail("speech_"+data.state,"There is no supported speech in the requested source interval.",{node:n.id},3);
  if((n.p.word==null)===(n.p.token==null))fail("word_selector","Supply exactly one spelling or token ID.",{node:n.id});
  const speaker=n.p.speaker==null?undefined:str(ctx.expr(n.p.speaker));
  if(speaker&&!data.tokens.some(t=>t.speaker))fail("speaker_unknown","This recording has no speaker assignments.",{node:n.id},3);
  const text=n.p.word==null?undefined:normalizeWord(str(ctx.expr(n.p.word)));
  const id=n.p.token!=null?str(ctx.expr(n.p.token)):undefined;
  const matched=data.tokens.filter(t=>(speaker==null||speaker===t.speaker)&&(id?t.id===id:t.normalized===text));
  const candidates=matched.flatMap(t=>inverseCandidates(occ,observed(t)).result.map(m=>({t,m}))).sort((x,y)=>cmp(x.m.start,y.m.start));
  const selected=nth?candidates[nth-1]:candidates.length===1?candidates[0]:undefined;
  if(!selected){
    if(!candidates.length&&matched.length===1)invert(occ,observed(matched[0]),undefined,n.id);
    fail(!nth&&candidates.length>1?"word_ambiguous":"word_missing","Select one supported spoken occurrence.",{node:n.id,
      observed:{candidates:candidates.map(({t,m})=>({token:t.id,sample:t.startSample,segment:m.segment}))},
      repair:"Inspect speech tokens and specify nth or token."},3);
  }
  const {t,m}=selected;
  return pick(t.id,m.segment,t.startSample,t.endSample,t.peakSample);
}

export function resolveAnchor(ctx:AnchorContext,n:Node,commit=false):{binding:Anchor;time:Mapped}{
  const p=ctx.project,task=audioTask(ctx,n);
  const prior=p.anchors[n.id],artifact=prior&&p.artifacts[prior.anchor[2]];
  let binding=prior;
  if(!binding||prior.query!==hash(n.p)||artifact?.fingerprint!==task.fingerprint||prior.anchor[0]!==task.occ.id){
    const a=boundAudio(p,task);
    if(!a)needed(n,task.id,task.source,task.domain);
    binding=bind(n,task,a,audioData(ctx.dir,p,a),ctx);
    if(commit){p.anchors[n.id]=binding;p.bindings[task.id]=a.digest}
  }else audioData(ctx.dir,p,artifact);
  const time=invert(task.occ,binding,binding.anchor[1],n.id);
  if(commit&&time.segment!==binding.anchor[1])binding.anchor[1]=time.segment;
  return {binding,time};
}
export function anchorOutput(ctx:AnchorContext,n:Node,field:string,commit=false):Datum{
  const {binding,time}=resolveAnchor(ctx,n,commit);
  if(field==="token")return binding.anchor[3];
  if(field==="source")return stamp(rat(binding.start,48000));
  if(field==="strength"&&binding.strength!=null)return binding.strength;
  const t=time[field as "start"|"mid"|"end"|"peak"];
  if(!t||!Array.isArray(t))fail("anchor_unsupported","No evidence supports this anchor phase.",{node:n.id,address:n.id+"."+field},3);
  return stamp(t,true);
}
