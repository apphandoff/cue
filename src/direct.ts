import {z} from "zod";
import {checked, fields, id, nodeSchema, selection, visible, type Node, type NodeOf} from "./graph.js";
import {shapeText, select, remapPart, type PartKind, type Layout} from "./ink/index.js";
import {fail} from "./errors.js";
import type {Project,Part} from "./project.js";

export interface GraphMutation {
  add?: {id:string;type?:string;[key:string]:unknown}[];
  set?: {path:string;value:unknown}[];
  remove?: string[];
}
export const mutationSchema=z.strictObject({
  add:z.array(z.record(z.string(),z.unknown())).optional(),
  set:z.array(z.strictObject({path:z.string(),value:z.json()})).optional(),
  remove:z.array(z.string()).optional()
});
export function getNode(p:Project,key:string) {
  if(!Object.hasOwn(p.nodes,key))fail("unknown_id","No such object.",{node:key});
  return p.nodes[key];
}
export function layout(p:Project,n:NodeOf<"text">):Layout {
  const font=n.font??p.font;
  if(!font||!Object.hasOwn(p.fonts,font))fail("font_missing","Choose a registered font.",{
    node:n.id,observed:{requested:font??null,available:Object.keys(p.fonts)},
    repair:Object.keys(p.fonts).length
      ? "Set font to one of the available registered fonts."
      : "Create the project with a font or use the bundled default body font."
  });
  const {text,tracking,leading,align,width,size}=n;
  if(size!==undefined&&width!==undefined)fail("fit_conflict","Choose a text width or em size, not both.",{
    node:n.id,
    observed:{width,size},
    repair:"Remove size to fit the authored width, or remove width to use em size."
  });
  return shapeText({text,font,tracking,leading,align,width,size:width===undefined?size??64:undefined},p.fonts);
}

export interface Address {owner:string;part?:Part;field:string}
export function pathOf({owner,part,field}:Address) {
  return owner+(part?".part["+part.id+"]":"")+(field?"."+field:"");
}
const pathPattern=/^([A-Za-z_][\w-]*)(?:\.(word|char|glyph|part)\[(\d+|p\d+)\])?(?:\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[\d+\])*))?$/;
/** Numeric selectors are authoring conveniences. A channel or mask stores a stable part ID. */
export function address(p:Project,path:string,create=false,base=p):Address {
  const match=pathPattern.exec(path);
  if(!match)fail("path_invalid","Choose an object, text selection or direct property.",{address:path});
  const [,owner,kind,index,field=""]=match,n=getNode(p,owner);
  if(!kind)return {owner,field};
  if(n.type!=="text")fail("text_required","Only text supports glyph, character and word selections.",{address:path});
  if(kind==="part") {
    const part=p.parts[index];
    if(!part||part.owner!==owner)fail("part_orphaned","Unknown text part.",{address:path});
    return {owner,part,field};
  }
  const before=base.nodes[owner]??n;
  if(before.type!=="text"||!Number.isSafeInteger(+index))fail("selector_range","Expected a numeric text index.",{address:path});
  const prior=Object.values(p.parts).find(x=>x.owner===owner&&x.kind===kind&&x.index===+index);
  if(prior)return {owner,part:prior,field};
  const selected=select(layout(p,before),kind as PartKind,+index);
  if(create&&!selected.outline.contours.length)fail("ink_empty","The selection has no paintable glyph.",{address:path});
  const part:Part={id:create?"p"+p.nextPart++:"query",owner,kind:kind as PartKind,index:+index,style:{}};
  if(create)p.parts[part.id]=part;
  return {owner,part,field};
}
export const controls=(n:Node)=>n.type==="motion"?n.keys.map(k=>k.at):
  visible(n)||n.type==="audio"?[n.at,n.until].filter(t=>t!=null):[];

export function links(n:Node) {
  const out=new Set<string>();
  if(n.type==="motion")out.add(n.target.split(".")[0]);
  if(n.type==="matte"||n.type==="track")out.add(n.clip);
  if((n.type==="video"||n.type==="audio")&&n.duck)out.add(n.duck);
  if(visible(n)) {
    for(const value of [n.parent,n.camera,n.behind,n.follow?.track,n.mask?.source.split(".")[0],
      n.type==="video"?n.lock?.track:undefined,n.type==="video"?n.cutout:undefined])if(value)out.add(value);
  }
  for(const t of controls(n)) {
    if(typeof t==="string") {
      const match=/^([A-Za-z_][\w-]*)\.(?:start|end)/.exec(t);
      if(match)out.add(match[1]);
    } else if(!Array.isArray(t)&&t.clip)out.add(t.clip);
  }
  return out;
}
function mutate(source:object,field:string,value:unknown,path:string) {
  const keys=field.replace(/\[(\d+)\]/g,".$1").split(".");
  let obj=source as Record<string,unknown>;
  for(const [i,key] of keys.entries()) {
    if(!key||key in Object.prototype||key==="prototype"||Array.isArray(obj)&&(!/^\d+$/.test(key)||+key>=obj.length))
      fail("path_invalid","Invalid property or index.",{address:path});
    if(i===keys.length-1) {
      if(value===null) {
        if(!Object.hasOwn(obj,key)||Array.isArray(obj))fail("path_invalid","Only an authored optional field can be unset.",{address:path});
        delete obj[key];
      } else obj[key]=value;
    } else {
      const next=obj[key];
      if(!Object.hasOwn(obj,key)||!next||typeof next!=="object")fail("path_invalid","Parent field does not exist.",{address:path});
      obj=next as Record<string,unknown>;
    }
  }
}
export function applyDirect(old:Project,input:GraphMutation) {
  const mutation=checked(mutationSchema,input,"mutation_invalid"), p=structuredClone(old);
  const changed=new Set<string>(),touched=new Set<string>(),writes=new Set<string>();
  for(const object of mutation.add??[]) {
    const name=checked(id,object.id,"invalid_name");
    if(Object.hasOwn(p.nodes,name))fail("duplicate_id","A graph ID is already in use.",{node:name});
    const n=object.type===undefined&&object.keys?{...object,type:"motion"}:object;
    p.nodes[name]=checked(nodeSchema,n,"object_invalid",name);
    p.order.push(name);changed.add(name);touched.add(name);
  }
  for(const {path,value} of mutation.set??[]) {
    const a=address(p,path,true,old), n=getNode(p,a.owner), full=pathOf(a);
    if(!a.field||!fields(n,!!a.part).includes(a.field.split(/[.\[]/)[0]))
      fail("unknown_field","This property is not writable.",{address:path,required:fields(n,!!a.part)});
    if([...writes].some(k=>k===full||k.startsWith(full+".")||full.startsWith(k+".")||k.startsWith(full+"[")||full.startsWith(k+"[")))
      fail("write_conflict","Two changes write the same property.",{address:path});
    writes.add(full);
    mutate(a.part?.style??n,a.field,value,path);
    changed.add(full);touched.add(n.id);
  }
  for(const key of mutation.remove??[]) {
    const a=address(p,key);
    if(a.field)fail("remove_invalid","Remove whole objects or text selections.",{address:key});
    if(a.part) {
      if([...writes].some(k=>k.startsWith(pathOf(a)+".")))fail("write_conflict","Cannot change and remove a selection.",{address:key});
      if(!p.parts[a.part.id])fail("part_orphaned","No such authored selection.",{address:key});
      delete p.parts[a.part.id];
    } else {
      if(touched.has(key))fail("write_conflict","Cannot change and remove the same node.",{node:key});
      delete p.nodes[key]; p.order=p.order.filter(id=>id!==key);
      for(const part of Object.values(p.parts))if(part.owner===key)delete p.parts[part.id];
    }
    changed.add(pathOf(a));
  }
  if(!changed.size)fail("mutation_empty","Add, set or remove an object or property.");
  for(const name of touched) {
    const n=p.nodes[name]=checked(nodeSchema,p.nodes[name],"object_invalid",name);
    if(n.type==="motion")n.target=pathOf(address(p,n.target,true,old));
    if(visible(n)&&n.mask)n.mask.source=pathOf(address(p,n.mask.source,true,old));
  }
  // Channels own their whole target for their lifetime. A set to the
  // underlying property would otherwise be accepted and then disappear.
  const referenced=new Set<string>();
  for(const n of Object.values(p.nodes)) {
    const link=n.type==="motion"?n.target:visible(n)?n.mask?.source:undefined;
    if(!link)continue;
    const a=address(p,link);
    if(a.part)referenced.add(a.part.id);
    if(n.type==="motion")for(const key of writes) {
      if(key===link||key.startsWith(link+"[")||old.nodes[n.id]&&link.startsWith(key+"."))
        fail("driven_field","The channel owns this property.",{node:n.id,address:key,
          repair:"Change "+n.id+".keys or remove that channel in the transaction."});
    }
  }
  for(const part of Object.values(p.parts)) {
    part.style=checked(selection,part.style,"part_invalid",part.id);
    // A deleted mask or channel must release its otherwise invisible selector.
    if(!referenced.has(part.id)&&!Object.keys(part.style).length){delete p.parts[part.id];continue}
    const before=old.nodes[part.owner],after=p.nodes[part.owner];
    if(before?.type==="text"&&after.type==="text"&&touched.has(after.id))
      part.index=remapPart(layout(old,before),layout(p,after),part.kind,part.index);
    if(after.type==="text")select(layout(p,after),part.kind,part.index);
  }
  return {project:p,changed:[...changed],patch:mutation};
}
