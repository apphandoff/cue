import {controls,getNode} from "./direct.js";
import {audioDomain,coverage,dialogue,endpoint,selector,sourceDomain} from "./anchors.js";
import {visionSlices} from "./observations.js";
import {visible,evidence,type Evidence} from "./graph.js";
import type {Session} from "./evaluation.js";

export const audioKey=/^(speech|transient):([a-zA-Z_][\w-]*)$/;
type AudioTask={kind:"speech"|"transient";key:string;clip:string};
export type Input={kind:"vision";key:string;n:Evidence}|AudioTask;

/** Named inspection follows the same source-window ownership as observation:
 * latest observation first on overlap, previous observations everywhere else. */
export function bindingEvidence(s:Session,key:string) {
  const refs=s.p.bindings[key]??[];
  const match=audioKey.exec(key),n=s.p.nodes[key];
  if(!refs.length){
    const clip=match?match[2]:evidence(n)?n.clip:undefined;
    if(!clip)return [];
    const occ=s.occurrence(clip);
    const domain=(match?audioDomain:sourceDomain)(occ,s.p.format.range);
    return [{source:occ.asset.id,assetDigest:occ.asset.digest,domain,state:"pending" as const,
      valid:[],gaps:[{range:domain,code:"evidence_pending"}]}];
  }
  if(match) {
    const a=s.p.artifacts[refs[0]],domain=audioDomain(s.occurrence(match[2]),s.p.format.range);
    return [{...a,...coverage(a,domain)}];
  }
  return evidence(n)?visionSlices(s,n,sourceDomain(s.occurrence(n.clip),s.p.format.range)):[];
}

/** A reference to talk.end depends on its timing, never on talk's crop.
 * Keep the same distinction when preparing, inspecting and recording a patch. */
export function inputsFor(s:Session,ids:string[],consumers?:Set<string>) {
  const inputs=new Map<string,Input>(),seen=new Set<string>();
  function visit(key:string,scope:"time"|"basis"|"object"="object") {
    const id=scope+"/"+key;
    if(seen.has(id))return;
    seen.add(id);
    const match=audioKey.exec(key);
    if(match) {
      const clip=dialogue(s.p,match[2]);
      visit(clip,"time");
      inputs.set(key,{key,kind:match[1] as AudioTask["kind"],clip});
      return;
    }
    const n=getNode(s.p,key);
    consumers?.add(key);
    if(evidence(n)){
      visit(n.clip,"time");
      inputs.set(key,{kind:"vision",n,key});
      return;
    }
    for(const t of controls(n)) {
      const a=selector(t);
      if(a)visit((a.transient?"transient:":"speech:")+dialogue(s.p,a.clip));
      const link=endpoint(t);if(link)visit(link.id,"time");
    }
    if(visible(n)&&n.parent)visit(n.parent,scope==="time"?"time":"basis");
    if(scope==="time")return;
    if(visible(n)) {
      if(n.camera)visit(n.camera);
      if(n.type==="video"&&n.lock)visit(n.lock.track);
      if(n.follow) {
        visit(n.follow.track);
        const track=getNode(s.p,n.follow.track);
        if(track.type==="track")visit(track.clip,"basis");
      }
      if(scope==="object"){
        if(n.behind) {
          visit(n.behind);
          const matte=getNode(s.p,n.behind);
          if(matte.type==="matte")visit(matte.clip,"basis");
        }
        if(n.type==="video"&&n.cutout)visit(n.cutout);
        if(n.mask)visit(n.mask.source.split(".")[0]);
        if(n.type==="group")for(const child of s.children.get(n.id)??[])visit(child.id);
      }
    }
    for(const channel of s.list)if(channel.type==="motion"&&channel.target.startsWith(n.id+".")) {
      if(scope==="basis"&&!/\.(?:position|scale|rotation|yaw|tilt|z|lock\.(?:anchor|zoom)|follow\.offset)$/.test(channel.target))continue;
      visit(channel.id);
    }
  }
  for(const id of ids)visit(id);
  return [...inputs.values()];
}
