import type {Project,Node,Part} from "./project.js";
import {fail} from "./errors.js";
import {constructors,partTypes} from "./catalog.js";
import {obj,addressText,refText,type Address,type Reference,type Expr,type Selector} from "./language.js";
import {select,remapPart,type Layout,type PartKind} from "./ink/index.js";
export type LayoutFn=(id:string)=>Layout;
export function node(p:Project,id:string):Node {
  if(!Object.hasOwn(p.nodes,id))fail("unknown_id","Unknown binding "+id+".",{node:id,repair:"Declare the binding or use an existing ID."});
  return p.nodes[id];
}
export const ordered=(p:Project)=>Object.values(p.nodes).sort((a,b)=>a.order-b.order);
export function direct(x:Expr|undefined){
  if(obj(x)&&"ref" in x&&!x.sel?.length)return x.ref;
  if(obj(x)&&"read" in x&&!x.read[1]&&x.read.length===2)return x.read[0];
  return undefined;
}
export function fieldType(n:Node,field:string,part?:string|null){
  const type=part?(partTypes as Record<string,string>)[field]:constructors[n.memberOp??n.op]?.types[field];
  return type??(n.op==="use"&&Object.hasOwn(n.p,field)?"value":undefined);
}
export function targets(x:Expr):Address[]{
  if(obj(x)&&"read" in x)return [x.read];
  if(obj(x)&&"many" in x)return x.many;
  fail("address_required","A writable target must be a property address.",{observed:x});
}
export const components=["x","y","z"];
export function validateAddress(p:Project,a:Address,write:boolean){
  const [owner,part,field,...tail]=a,n=node(p,owner);
  if(part&&p.parts[part]?.owner!==owner)fail("part_orphaned","Part no longer belongs to this object.",{node:owner,address:addressText(a)});
  if(!field){
    if(write&&part)fail("address_required","Choose a property of this part.",{address:addressText(a)});
    return;
  }
  const sig=constructors[n.memberOp??n.op],type=fieldType(n,field,part);
  if(!type&&!( !write&&sig?.readable.includes(field)))fail("unknown_address","Unknown or read-only field.",{
    address:addressText(a),node:owner,observed:field,required:part?Object.keys(partTypes):sig?.fields});
  if(!tail.length)return;
  if(n.op==="motion"&&field==="keys"&&obj(n.p.keys)&&"keys" in n.p.keys){
    if(!n.p.keys.keys.find(k=>k.id===tail[0])||tail.length!==2||!["dt","value"].includes(tail[1]))
      fail("key_missing","Choose a key ID and its dt or value.",{node:owner,address:addressText(a),observed:tail});
    return;
  }
  if(!write)return;
  if(tail.length!==1||!components.includes(tail[0])||!["position","scale","size","px2","vector","canvasSize","uv"].includes(type??""))
    fail("component_invalid","No such writable vector component.",{node:owner,address:addressText(a)});
}
function partID(p:Project,owner:string,kind:PartKind,index:number|[number,number],layout:Layout,create:boolean){
  select(layout,kind,index);
  const hit=Object.values(p.parts).find(v=>v.owner===owner&&v.kind===kind&&String(v.index)===String(index));
  if(hit)return hit.id;
  const id=create?owner+"/p"+p.nextPart++:owner+"/query/"+kind+"/"+index;
  p.parts[id]={id,owner,kind,index,p:{}};
  return id;
}
/** Resolve once at the authoring boundary. Saved reads and drivers use IDs, never array offsets. */
export function addresses(p:Project,r:Reference,layout:LayoutFn,create=false,write=false):Address[]{
  const walk=(id:string,sel:Selector[]):Address[]=>{
    const n=node(p,id);
    if(!sel.length)return [[id,null]];
    const key=sel[0];
    if(typeof key!=="string")fail("selector_invalid","Select a property or named slot first.",{address:refText(r)});
    if(n.locals&&Object.hasOwn(n.locals,key))return walk(n.locals[key],sel.slice(1));
    // Aliasing a structured expression preserves its readable outputs, never a second editable object.
    if(!write&&n.op==="value"&&key!=="value")return [[id,null,"value",...sel.map(String)]];
    if(n.slots){
      const slot=n.slots.find(s=>s.key===key);
      if(slot)return walk(slot.ref,sel.slice(1));
      if(key!=="slots"&&key!=="count"&&key!=="items"){
        if(!n.slots.length)fail("empty_selection","Collection has no members.",{node:id});
        return n.slots.flatMap(slot=>walk(slot.ref,sel));
      }
    }
    if(n.op==="compose.text"&&["word","char","glyph","words"].includes(key)){
      const kind=(key==="words"?"word":key) as PartKind;
      const shaped=layout(id),count=kind==="word"?shaped.words.length:kind==="glyph"?shaped.glyphs.length:shaped.chars.length;
      const selector=key==="words"?[0,count] as [number,number]:sel[1];
      if(typeof selector!=="number"&&!Array.isArray(selector))fail("selector_invalid","Supply a zero-based index or half-open slice.",{address:refText(r)});
      const tail=sel.slice(key==="words"?1:2).map(String);
      const values:(number|[number,number])[]=[];
      if(Array.isArray(selector)&&tail.length&&tail[0]!=="coverage"&&tail[0]!=="outline"){
        if(selector[1]<=selector[0]||selector[1]>count)fail("selector_range","Part slice lies outside the shaped run.",{node:id,observed:selector,required:count});
        select(shaped,kind,selector);
        for(let i=selector[0];i<selector[1];){
          let next=i+1;
          if(kind==="char"){
            for(let j=i;j<next;j++)for(const glyph of shaped.chars[j].glyphs)
              next=Math.max(next,shaped.glyphs[glyph].range[1]);
          }
          values.push(next===i+1?i:[i,next]);
          i=next;
        }
      }else values.push(selector);
      return values.map(i=>[id,partID(p,id,kind,i,shaped,create),...tail] as Address);
    }
    if(n.op==="motion"&&key==="keys"&&typeof sel[1]==="number"){
      const keyId=obj(n.p.keys)&&"keys" in n.p.keys&&n.p.keys.keys[sel[1]]?.id;
      if(!keyId)fail("key_missing","Key index is outside the driver.",{node:id,observed:sel[1]});
      return [[id,null,"keys",keyId,...sel.slice(2).map(String)]];
    }
    return [[id,null,...sel.map(String)]];
  };
  const result=walk(r.ref,r.sel??[]);
  for(const a of result)validateAddress(p,a,write);
  return result;
}
export function writable(p:Project,a:Address){
  const [id,part,field,...tail]=a;
  let text=id.replaceAll("/",".");
  if(!field&&!part)return text;
  const n=node(p,id);
  if(part){
    const v=p.parts[part];
    if(v)text+="."+v.kind+"["+(Array.isArray(v.index)?v.index.join(":"):v.index)+"]";
  }
  if(!field)return text;
  text+="."+field;
  if(field==="keys"&&tail.length&&obj(n.p.keys)&&"keys" in n.p.keys){
    const i=n.p.keys.keys.findIndex(k=>k.id===tail[0]);
    return text+"["+i+"]."+tail.slice(1).join(".");
  }
  return text+(tail.length?"."+tail.join("."):"");
}
export function reconcileParts(p:Project,old:Project,before:LayoutFn,after:LayoutFn,referenced:Set<string>){
  for(const part of Object.values(p.parts)){
    if(!p.nodes[part.owner]){delete p.parts[part.id];continue}
    if(!Object.keys(part.p).length&&!referenced.has(part.id)){delete p.parts[part.id];continue}
    if(!old.nodes[part.owner])continue;
    const a=before(part.owner),b=after(part.owner);
    if(a===b)continue;
    const relocate=(index:number)=>remapPart(a,b,part.kind,index);
    if(Array.isArray(part.index)){
      const [lo,hi]=part.index,indices=Array.from({length:hi-lo},(_,i)=>relocate(i+lo));
      if(!indices.every((x,i)=>x===indices[0]+i))fail("part_orphaned","The selected parts are no longer contiguous.",{observed:indices,node:part.owner});
      part.index=[indices[0],indices.at(-1)!+1];
    }else part.index=relocate(part.index);
    select(b,part.kind,part.index);
  }
}
export function overlapping(a:Address,b:Address){
  return a.every((x,i)=>i>=b.length||x===b[i]);
}
