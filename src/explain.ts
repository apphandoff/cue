import {address,getNode} from "./direct.js";
import {fail} from "./errors.js";
import {animatable,type Contribution,type Evaluation,type Session} from "./evaluation.js";
import {camera,cameraID,matrix,pieces,placement,plateToOutput} from "./geometry.js";
import {visible,type Instant} from "./graph.js";
import {bindingEvidence,inputsFor} from "./inputs.js";
import type {Part} from "./project.js";
import {read,valueAt} from "./queries.js";
import {splitComponent} from "./relationships.js";
import {mul} from "./renderer/mat.js";

function transformAt(e:Evaluation,id:string,part?:Part){
  const n=e.node(id);
  if(n.type==="camera")return camera(e,id);
  if(!visible(n))return null;
  const surface=plateToOutput(e,n);
  const glyphs=part?pieces(e,n,part).map(p=>({index:p.glyph,matrix:mul(surface,p.matrix)})):undefined;
  return {parent:n.parent??null,camera:cameraID(e,n)??null,...placement(e,n),
    matrix:glyphs?.[0]?.matrix??mul(surface,matrix(e,n)),glyphs};
}

/** Trace the first evaluation of this property, before placement or any
 * dependent reads populate the frame cache. Values are in the target basis. */
export function explain(s:Session,path:string,at:Instant){
  const selected=splitComponent(path),a=address(s.p,selected.path),{owner,field,part}=a;
  const n=getNode(s.p,owner),e=s.at(s.time(at)),key=part?"@"+part.id:owner;
  if(!field)fail("path_invalid","Choose a property to explain.",{address:path});
  const trace:Contribution[]=[],drivers:Contribution[]=[],relationships:Contribution[]=[];
  const driven=s.relationships.targets.get(key)?.has(field)||s.writers.get(key)?.some(w=>s.driver(w).target.field===field);
  if(driven)e.property(n,field,part,trace);

  const authored=part?.style??(n.type==="use"?n.args:n);
  const effective=valueAt(e,{...a,field:""});
  const numeric=animatable(n,!!part).includes(field);
  const final=n.type==="depth_blur"&&field==="focus"?e.property(n,field):
    read(effective,field,numeric&&!field.includes(".")?()=>s.base(n,field,part):undefined);
  const base=read(authored,field,()=>numeric&&(driven||field==="position"||field==="z")?s.base(n,field,part):final);
  function project(x:unknown){
    if(selected.component==null)return x;
    if(!Array.isArray(x)||selected.component>=x.length)
      fail("value_shape","Missing property component.",{address:path});
    return x[selected.component];
  }
  for(const step of trace){
    if(selected.component!=null&&step.component!=null&&step.component!==selected.component)continue;
    const out=s.p.nodes[step.id].type==="motion"?drivers:relationships;
    out.push({...step,value:Array.isArray(step.value)?project(step.value):step.value,result:project(step.result)});
  }
  const evidence=Object.fromEntries(inputsFor(s,[owner]).filter(({key})=>s.p.bindings[key]?.length)
    .map(({key})=>[key,bindingEvidence(s,key)]));
  return {path,at:e.t,base:project(base),drivers,relationships,transform:transformAt(e,owner,part),final:project(final),evidence};
}
