import {controls,getNode,links} from "./direct.js";
import {coverage,dialogue,endpoint,selector} from "./anchors.js";
import {sourceRanges} from "./editorial.js";
import {visionSlices} from "./observations.js";
import {visible,evidence,optical,focusID,type Evidence} from "./graph.js";
import type {Session} from "./evaluation.js";

export const audioKey=/^(speech|transient):([a-zA-Z_][\w-]*)$/;
type AudioTask={kind:"speech"|"transient";key:string;clip:string};
export type Input={kind:"vision";key:string;n:Evidence}|AudioTask;

/** Named inspection follows the same source-window ownership as observation:
 * latest observation first on overlap, previous observations everywhere else. */
export function bindingEvidence(s:Session,key:string) {
  const refs=s.p.bindings[key]??[];
  const match=audioKey.exec(key),n=s.p.nodes[key];
  const clip=match?match[2]:evidence(n)?n.clip:undefined;
  if(!clip)return [];
  const occ=s.occurrence(clip);
  const ranges=sourceRanges(occ,s.p.format.range,!!match);
  if(!refs.length)return ranges.map(domain=>({source:occ.asset.id,assetDigest:occ.asset.digest,domain,state:"pending" as const,
    valid:[],gaps:[{range:domain,code:"evidence_pending"}]}));
  if(match) {
    const a=s.p.artifacts[refs[0]];
    return ranges.map(domain=>({...a,...coverage(a,domain)}));
  }
  return evidence(n)?ranges.flatMap(domain=>visionSlices(s,n,domain)):[];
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
    if(n.type==="audio"&&typeof n.sync==="object"&&!Array.isArray(n.sync))visit("transient:"+key);
    if(evidence(n)){
      visit(n.clip,"time");
      if(n.type==="reconstruct"){
        if(n.subject)visit(n.subject);
        if(scope!=="time")visit(n.clip,"basis");
      }
      inputs.set(key,{kind:"vision",n,key});
      return;
    }
    if(n.type==="use")for(const [output,origin] of Object.entries(s.p.origins??{})){
      if(origin.instance===n.id)visit(output);
    }
    if(n.type==="field"||n.type==="property_relationship"){
      if(n.type==="field")visit(n.items,"basis");
      for(const path of s.relationships.programs.get(n.id)!.reads)visit(path.split(".")[0]);
    }
    if(optical(n))for(const ref of links(n))visit(ref,ref===n.target?"basis":"object");
    if(n.type==="motion")for(const {value} of n.keys)
      if(typeof value==="object"&&!Array.isArray(value))visit(focusID(value)!);
    if(n.type==="transition"){
      visit(n.a);visit(n.b);
      if(n.keep)visit(n.keep.split(".")[0]);
    }
    if(n.type==="collection")for(const {ref} of n.slots)visit(ref);
    if(n.type==="distribute_collection"&&scope==="object")visit(n.items.split(".")[0]);
    for(const t of controls(n)) {
      const a=selector(t);
      if(a)visit((a.transient?"transient:":"speech:")+dialogue(s.p,a.clip));
      const link=endpoint(t);if(link)visit(link.id,"time");
    }
    if(visible(n)&&n.parent)visit(n.parent,scope==="time"?"time":"basis");
    if(scope==="time")return;
    if(visible(n)) {
      if(n.camera)visit(n.camera);
      if(scope==="object")for(const effect of s.optics)if(effect.target===key)visit(effect.id);
      if(n.type==="compose.video")visit(n.clip,"time");
      if(n.type==="shape"||n.type==="text")for(const color of [n.fill,n.stroke])
        if(color&&typeof color==="object"&&"picture" in color)visit(color.picture,"time");
      if(n.view)visit(n.view,"basis");
      if(n.follow?.scene)visit(n.follow.scene);
      if(n.pin){
        visit(n.pin.track);
        const t=getNode(s.p,n.pin.track);
        if(t.type==="track")visit(n.pin.view??t.clip,"basis");
      }
      if(n.follow?.view)visit(n.follow.view,"basis");
      if(n.at_depth){visit(n.at_depth.track);visit(n.at_depth.scene)}
      if(n.depth_occlusion){visit(n.depth_occlusion.subject);visit(n.depth_occlusion.scene)}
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
    const layout=s.distributions.get(n.id);
    if(layout)visit(layout.id,"basis");
    const textLayout=s.distributions.get("@"+n.id);
    if(textLayout)visit(textLayout.id,"basis");
    for(const field of s.relationships.targets.get(n.id)??[])
      for(const {relation} of s.relationships.bindings.get(n.id+"."+field)!)visit(relation.id);
    for(const channel of s.writers.get(n.id)??[]) {
      if(scope==="basis"&&!/\.(?:position|scale|rotation|yaw|tilt|z|lock\.(?:anchor|zoom)|follow\.offset)(?:\.[xyz])?$/.test(channel.target))continue;
      visit(channel.id);
    }
    if(scope==="object")for(const part of s.parts.get(n.id)??[]){
      for(const channel of s.writers.get("@"+part.id)??[])visit(channel.id);
      for(const field of s.relationships.targets.get("@"+part.id)??[])
        for(const {relation} of s.relationships.bindings.get("@"+part.id+"."+field)!)visit(relation.id);
    }
  }
  for(const id of ids)visit(id);
  return [...inputs.values()];
}
