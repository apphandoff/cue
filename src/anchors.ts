import {add,cmp,contains,intersect,literal,rat,sub,tick,type Rat,type Range} from "./clock.js";
import {getNode} from "./direct.js";
import {inverseCandidates, mapLinear, type Occurrence} from "./editorial.js";
import {fail} from "./errors.js";
import {checked,instant,mediaNode,type AnchorSelector,type Instant} from "./graph.js";
import {readBlob,type Project,type Artifact} from "./project.js";
import {normalizeWord,type AudioEvidence} from "./sound/index.js";

export type Timing = {p:Project;dir:string;occurrence:(id:string)=>Occurrence;window:(id:string)=>Range};
export function dialogue(p:Project,clip?:string) {
  if(clip) {
    const n=getNode(p,clip);
    if(!mediaNode(n)||!p.assets[n.asset]?.audio)fail("stream_missing","This occurrence has no audio.",{node:clip});
    return clip;
  }
  const options=p.order.filter(key=>{
    const n=p.nodes[key];
    return mediaNode(n)&&(n.type==="audio"||n.audio!==false)&&p.assets[n.asset]?.audio;
  });
  if(options.length!==1)fail("dialogue_ambiguous","Specify the clip in a structured word anchor.",{observed:options});
  return options[0];
}
export function sourceDomain(occ:Occurrence,range:Range) {
  const piece=occ.pieces[0], active=intersect(piece.out,range);
  if(!active)fail("evidence_range","The interval does not intersect the occurrence.",{node:occ.id,project:range});
  return active.map(t=>mapLinear(t,piece.out,piece.source)) as Range;
}
export function pending(key:string,node:string,domain?:Range):never {
  fail("evidence_pending","Prepare this consumer on the missing interval.",{node,requestId:key,observed:{domain}},3);
}
const cache=new WeakMap<Project,Map<string,AudioEvidence>>();
export function audioArtifact(ctx:Timing,a:Artifact) {
  let store=cache.get(ctx.p);
  if(!store)cache.set(ctx.p,store=new Map());
  let data=store.get(a.digest);
  if(!data) {
    data=readBlob<AudioEvidence>(ctx.dir,a.blob);
    if(data.digest!==a.digest||data.metadata.source!==a.assetDigest)fail("evidence_stale","Audio source identity changed.",{observed:a.digest},3);
    store.set(a.digest,data);
  }
  return data;
}
export function measuredAudio(ctx:Timing,clip:string,kind:"speech"|"transient"="speech") {
  const occ=ctx.occurrence(clip),key=kind+":"+clip, binding=ctx.p.bindings[key];
  if(!binding?.length)pending(key,clip,occ.pieces[0].source);
  const a=ctx.p.artifacts[binding[0]];
  if(!a||a.assetDigest!==occ.asset.digest||a.stream!==occ.asset.audio?.index||a.kind!==kind)
    fail("evidence_stale","Audio must be prepared on the selected source.",{node:clip,requestId:key},3);
  const data=audioArtifact(ctx,a);
  const mapped=(start:number,end:number,peak?:number)=>inverseCandidates(occ,{start,end,peak}).result
    .map(t=>({...t,source:[start,end],clip}));
  const words=data.tokens.flatMap(x=>mapped(x.startSample,x.endSample,x.peakSample)
    .map(t=>({...t,word:x.original,normalized:x.normalized,token:x.id})));
  const pauses=data.pauses.flatMap(([start,end])=>mapped(start,end));
  const transients=data.transients.flatMap(x=>mapped(x.sample,x.sample).map(t=>({...t,strength:x.strength,channel:x.channel})));
  return {words,pauses,transients,state:data.state,provider:data.provider,sampleRate:data.sampleRate,artifact:a.digest,
    unresolved:data.unresolved,valid:a.valid,gaps:a.gaps};
}
export function selector(t:Instant):AnchorSelector|undefined {
  if(Array.isArray(t))return;
  if(typeof t==="string") {
    const match=/^word:(.+)\.(start|end|mid|peak)([+-](?:\d+(?:\.\d+)?|\.\d+)(?:s|ms|f|samples?))?$/.exec(t);
    if(!match)return;
    return {word:match[1],phase:match[2] as AnchorSelector["phase"],offset:match[3]};
  }
  if([t.word,t.token,t.pause,t.transient].filter(x=>x!==undefined).length!==1||
    t.nth!==undefined&&t.word===undefined)
    fail("anchor_invalid","Name one word, token, pause or transient. Only a word accepts nth.",{observed:t});
  return t;
}
export function endpoint(t:Instant) {
  if(typeof t!=="string")return;
  const m=/^([A-Za-z_][\w-]*)\.(start|end)([+-].+)?$/.exec(t);
  if(m)return {id:m[1],end:m[2]==="end",offset:m[3]};
}
export function resolve(ctx:Timing,raw:Instant):Rat {
  const t=checked(instant,raw,"time_invalid"), fps=ctx.p.format.fps;
  const ref=endpoint(t);
  if(ref)return add(ctx.window(ref.id)[+ref.end],literal(ref.offset??"0s",fps));
  const a=selector(t);
  if(!a)return literal(t,fps);
  const clip=dialogue(ctx.p,a.clip),offset=literal(a.offset??"0s",fps);
  const measured=measuredAudio(ctx,clip,a.transient?"transient":"speech");
  if(measured.state==="silent")fail("speech_silent","The requested audio interval is silent.",{node:clip},3);
  const matches=a.transient?measured.transients:a.pause?measured.pauses:
    measured.words.filter(t=>a.token?t.token===a.token:t.normalized===normalizeWord(a.word!));
  const nth=a.transient??a.pause??a.nth;
  const m=nth?matches[nth-1]:matches.length===1?matches[0]:undefined;
  if(!m) {
    const code=a.transient?"transient_missing":a.pause?"pause_missing":!nth&&matches.length>1?"word_ambiguous":
      measured.unresolved.length?"speech_ambiguous":"word_missing";
    fail(code,"No unique supported speech or audio anchor.",{node:clip,observed:{selector:a,candidates:matches},
      repair:"Measure the prepared interval and select a token or an explicit ordinal."},3);
  }
  const target=m[a.phase??"start"];
  if(!target)fail("phase_unsupported","No such measured phase.",{node:clip,observed:a},3);
  return add(target,offset);
}
