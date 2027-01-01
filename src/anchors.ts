import {add,cmp,intersect,literal,max,tick,type Rat,type Range} from "./clock.js";
import {controls,getNode} from "./direct.js";
import {inverseCandidates, invert, sourceRanges, type Occurrence} from "./editorial.js";
import {fail,CueError} from "./errors.js";
import {checked,instant,mediaNode,type AnchorSelector,type Instant} from "./graph.js";
import {readBlob,type Project,type Artifact} from "./project.js";
import {normalizeWord,type AudioEvidence} from "./sound/index.js";
import {hash} from "./io.js";

export type Timing = {p:Project;dir:string;occurrence:(id:string)=>Occurrence;window:(id:string)=>Range;event:(id:string)=>{start:Rat;peak:Rat;release:Rat}};
export function dialogue(p:Project,clip?:string) {
  if(clip) {
    const n=getNode(p,clip);
    if(!mediaNode(n)||!p.assets[n.asset]?.audio)fail("stream_missing","This occurrence has no audio.",{node:clip});
    return clip;
  }
  const options=p.order.filter(key=>{
    const n=p.nodes[key];
    return mediaNode(n)&&n.audio!==false&&p.assets[n.asset]?.audio;
  });
  if(options.length!==1)fail("dialogue_ambiguous","Specify the clip in a structured word anchor.",{observed:options});
  return options[0];
}
export function sourceDomain(occ:Occurrence,range:Range) {
  const spans=sourceRanges(occ,range);
  return [spans[0][0],spans.at(-1)![1]] as Range;
}
/** Half-open complement, also used to keep newer source observations from
 * claiming earlier, independent intervals when a request overlaps them. */
export function uncovered(domain:Range,covered:Range[]) {
  const result:Range[]=[];
  let cursor=domain[0];
  for(const span of covered.slice().sort((a,b)=>cmp(a[0],b[0]))) {
    const hit=intersect(domain,span);
    if(!hit)continue;
    if(cmp(cursor,hit[0])<0)result.push([cursor,hit[0]]);
    cursor=max(cursor,hit[1]);
  }
  if(cmp(cursor,domain[1])<0)result.push([cursor,domain[1]]);
  return result;
}
/** Artifact support is immutable. A request can expose just a subrange,
 * extend into unobserved source, or span several disjoint observations. */
export function coverage(a:Pick<Artifact,"valid"|"gaps"|"state">,domain:Range) {
  const gaps=a.gaps.flatMap(g=>{
    const range=intersect(domain,g.range);
    return range?[{...g,range}]:[];
  });
  const invalid=gaps.map(g=>g.range);
  const valid=a.valid.flatMap(span=>{
    const range=intersect(domain,span);
    return range?uncovered(range,invalid):[];
  });
  for(const range of uncovered(domain,[...valid,...invalid]))gaps.push({range,code:"evidence_pending"});
  gaps.sort((a,b)=>cmp(a.range[0],b.range[0]));
  const state=gaps.length?"partial":a.gaps.length?"ready":a.state;
  return {domain,valid,gaps,state};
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
  const ranges=sourceRanges(occ,ctx.p.format.range,true);
  const domain:Range=[ranges[0][0],ranges.at(-1)![1]];
  if(!binding?.length)pending(key,clip,domain);
  const a=ctx.p.artifacts[binding[0]];
  if(!a||a.assetDigest!==occ.asset.digest||a.stream!==occ.asset.audio?.index||a.kind!==kind)
    fail("evidence_stale","Audio must be prepared on the selected source.",{node:clip,requestId:key},3);
  const data=audioArtifact(ctx,a),slices=ranges.map(r=>coverage(a,r));
  const gaps=slices.flatMap(s=>s.gaps);
  const view={domain,gaps,valid:slices.flatMap(s=>s.valid),state:gaps.length?"partial":slices[0].state};
  const valid=view.valid.map(([lo,hi])=>[tick(lo),tick(hi)]);
  const supported=(start:number,end:number)=>valid.some(([lo,hi])=>lo<=start&&start<hi&&end<=hi);
  const mapped=(start:number,end:number,peak?:number)=>supported(start,end)?
    inverseCandidates(occ,{start,end,peak}).result.map(t=>({...t,source:[start,end],clip})):[];
  const words=data.tokens.flatMap(x=>mapped(x.startSample,x.endSample,x.peakSample)
    .map(t=>({...t,word:x.original,normalized:x.normalized,token:x.id})));
  // Pauses have no provider token. Pin the measured sample pair to its
  // recording so removing earlier pauses cannot silently change this one.
  const pauses=data.pauses.flatMap(([start,end])=>mapped(start,end).map(t=>({...t,
    token:"pause-"+hash([a.assetDigest,a.stream,start,end])})));
  const transients=data.transients.flatMap(x=>mapped(x.sample,x.sample).map(t=>({...t,strength:x.strength,channel:x.channel})));
  const unresolved=view.gaps.some(g=>g.code==="speech_ambiguous")?data.unresolved.slice():[];
  // A reconciled word may itself touch a disputed boundary. Its timing is
  // ambiguous, never a confirmed absence or a usable anchor in that gap.
  for(const list of [words,pauses,transients])list.sort((a,b)=>cmp(a.start,b.start));
  for(const x of data.tokens)if(ranges.some(([a,b])=>x.startSample>=tick(a)&&x.endSample<=tick(b))&&!supported(x.startSample,x.endSample))
    unresolved.push(x.original);
  return {words,pauses,transients,...view,provider:data.provider,sampleRate:data.sampleRate,artifact:a.digest,unresolved};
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
  const m=/^([A-Za-z_][\w-]*)\.(start|end|peak|release)([+-].+)?$/.exec(t);
  if(m)return {id:m[1],phase:m[2],offset:m[3]};
}
export function resolve(ctx:Timing,raw:Instant,pin?:(clip:string,token:string)=>void):Rat {
  const t=checked(instant,raw,"time_invalid"), fps=ctx.p.format.fps;
  const ref=endpoint(t);
  if(ref){
    const dt=literal(ref.offset??"0s",fps);
    if(ref.phase==="peak"||ref.phase==="release")return add(ctx.event(ref.id)[ref.phase],dt);
    return add(ctx.window(ref.id)[+(ref.phase==="end")],dt);
  }
  const a=selector(t);
  if(!a)return literal(t,fps);
  const clip=dialogue(ctx.p,a.clip),offset=literal(a.offset??"0s",fps);
  const kind=a.transient?"transient":"speech",requestId=kind+":"+clip;
  const measured=measuredAudio(ctx,clip,kind);
  if(measured.state==="silent")fail("speech_silent","The requested audio interval is silent.",{node:clip,requestId},3);
  const pauseToken=a.token?.startsWith("pause-");
  if((a.min||a.after)&&!a.pause)fail("anchor_invalid","Only pause accepts after and min.");
  const after=a.after&&resolve(ctx,{...a.after,clip:a.after.clip??clip,phase:a.after.phase??"end"});
  const minimum=a.min&&tick(literal(a.min,fps));
  const pauses=measured.pauses.filter(p=>(!after||cmp(p.start,after)>=0)&&(!minimum||p.source[1]-p.source[0]>=minimum));
  const matches=a.transient?measured.transients:a.pause?pauses:pauseToken?measured.pauses.filter(t=>t.token===a.token):
    measured.words.filter(t=>a.token?t.token===a.token:t.normalized===normalizeWord(a.word!));
  const nth=a.transient??a.pause??a.nth;
  const m=nth?matches[nth-1]:matches.length===1?matches[0]:undefined;
  if(!m) {
    if(a.token&&!pauseToken){
      const artifact=ctx.p.artifacts[ctx.p.bindings[requestId][0]];
      const token=audioArtifact(ctx,artifact).tokens.find(t=>t.id===a.token);
      // Preserve the cut, removed or duplicated branch diagnostic for a
      // pinned source token before considering evidence gaps.
      if(token)invert(ctx.occurrence(clip),{start:token.startSample,end:token.endSample});
    }
    const ambiguous=a.word?measured.unresolved.some(t=>normalizeWord(t)===normalizeWord(a.word!)):measured.unresolved.length;
    const missing=measured.gaps.find(g=>g.code==="evidence_pending");
    if(missing&&(nth||!matches.length)&&!(a.word&&ambiguous))pending(requestId,clip,missing.range);
    const code=a.transient?"transient_missing":a.pause||pauseToken?"pause_missing":!nth&&matches.length>1?"word_ambiguous":
      ambiguous?"speech_ambiguous":"word_missing";
    fail(code,"No unique supported speech or audio anchor.",{node:clip,requestId,observed:{selector:a,candidates:matches},
      repair:"Measure the prepared interval and select a token or an explicit ordinal."},3);
  }
  const target=m[a.phase??"start"];
  if(!target)fail("phase_unsupported","No such measured phase.",{node:clip,observed:a},3);
  if(pin&&"token" in m&&typeof m.token==="string")pin(clip,m.token);
  return add(target,offset);
}

// Resolve named selectors once, only while building a candidate revision.
// A later cut must retain that same token or fail explicitly.
export function pinAnchors(ctx:Timing,ids:string[]){
  for(const id of ids){
    const n=ctx.p.nodes[id];
    if(!n)continue;
    for(const t of controls(n)){
      if(typeof t!=="object"||Array.isArray(t)||!t.word&&!t.pause)continue;
      try{
        resolve(ctx,t,(clip,token)=>{
          delete t.word;delete t.nth;delete t.pause;delete t.after;delete t.min;
          t.clip=clip;t.token=token;
        });
      }catch(err){
        if(!(err instanceof CueError&&err.status===3))throw err;
      }
    }
  }
}
