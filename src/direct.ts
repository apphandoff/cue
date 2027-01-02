import {parseExpression} from "./expression.js";
import {checkArgs,define,outputs} from "./tools.js";
import {z} from "zod";
import {checked, fields, id, checkedNode, selection, visible, optical, focusID, type Node, type NodeOf} from "./graph.js";
import {shapeText, select, remapPart, type PartKind, type Layout} from "./ink/index.js";
import {fail} from "./errors.js";
import type {Project,Part} from "./project.js";

export interface GraphMutation {
  add?: {id:string;type?:string;[key:string]:unknown}[];
  set?: {path:string;value:unknown}[];
  remove?: string[];
  unset?: string[];
  aliases?:Record<string,string|null>;
  maskedBase?:boolean;
}
export const mutationSchema=z.strictObject({
  add:z.array(z.record(z.string(),z.unknown())).optional(),
  set:z.array(z.strictObject({path:z.string(),value:z.json()})).optional(),
  maskedBase:z.boolean().optional(),
  aliases:z.record(id,z.string().nullable()).optional(),
  unset:z.array(z.string()).optional(),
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
  const {text,tracking,leading,align,width,size,spans,features}=n;
  if(size!==undefined&&width!==undefined)fail("fit_conflict","Choose a text width or em size, not both.",{
    node:n.id,
    observed:{width,size},
    repair:"Remove size to fit the authored width, or remove width to use em size."
  });
  return shapeText({text,font,tracking,leading,align,spans,features,width,size:width===undefined?size??64:undefined},p.fonts);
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
  if(!kind&&n.type==="collection"&&field) {
    const [slot,...rest]=field.split(".");
    const member=n.slots.find(s=>s.key===slot);
    if(member)return {owner:member.ref,field:rest.join(".")};
  }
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
export const controls=(n:Node)=>n.type==="event"?[n.at]:n.type==="transition"?[n.at,n.until]:
  n.type==="motion"?[...n.event?[n.event+".start"]:n.at!==undefined?[n.at]:[],
    ...n.keys.flatMap(k=>k.from!==undefined?[k.at,k.from]:n.event||n.at!==undefined?[]:[k.at])]:
  n.type==="track"||n.type==="reconstruct"||n.type==="matte"?n.ref===undefined?[]:[n.ref]:
  visible(n)||n.type==="audio"?[n.at,n.until,visible(n)?n.follow?.ref:undefined].filter(t=>t!=null):[];

export function links(n:Node) {
  const out=new Set<string>();
  if(optical(n)){
    const anchor=n.type==="world_light"?n.anchor:focusID(n.focus);
    for(const id of [n.target,n.scene,n.camera,anchor])if(id)out.add(id);
  }
  if(n.type==="transition"){
    out.add(n.a);out.add(n.b);
    if(n.keep)out.add(n.keep.split(".")[0]);
  }
  if(n.type==="field")out.add(n.items);
  if(n.type==="field"||n.type==="property_relationship")
    for(const path of parseExpression(n.expression,n.id).reads)out.add(path.split(".")[0]);
  if(n.type==="shape"&&n.geometry.endsWith(".outline"))out.add(n.geometry.split(".")[0]);
  if(n.type==="motion"||n.type==="property_relationship")out.add(n.target.split(".")[0]);
  if(n.type==="motion")for(const {value} of n.keys)
    if(typeof value==="object"&&!Array.isArray(value))out.add(focusID(value)!);
  if(n.type==="collection")for(const slot of n.slots)out.add(slot.ref);
  if(n.type==="distribute_collection")out.add(n.items.split(".")[0]);
  if(n.type==="matte"||n.type==="track"||n.type==="reconstruct")out.add(n.clip);
  if(n.type==="reconstruct"&&n.subject)out.add(n.subject);
  if((n.type==="video"||n.type==="audio")&&n.duck)out.add(n.duck);
  if(visible(n)) {
    if(n.type==="compose.video")out.add(n.clip);
    if(n.type==="shape"||n.type==="text")for(const color of [n.fill,n.stroke])
      if(color&&typeof color==="object"&&"picture" in color)out.add(color.picture);
    for(const value of [n.view,n.pin?.track,n.pin?.view,n.follow?.view,n.follow?.scene,n.parent,n.camera,n.behind,n.at_depth?.track,n.at_depth?.scene,
      n.depth_occlusion?.scene,n.depth_occlusion?.subject,n.follow?.track,n.mask?.source.split(".")[0],
      n.type==="video"?n.lock?.track:undefined,n.type==="video"?n.cutout:undefined])if(value)out.add(value);
  }
  for(const t of controls(n)) {
    if(typeof t==="string") {
      const match=/^([A-Za-z_][\w-]*)\.(?:start|end|peak|release)/.exec(t);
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
// Each constructor expands once. Its slots are ordered before canonical JSON
// serialization, which sorts object keys. Generated members are ordinary IDs.
export function expand(object:Record<string,unknown>){
  const {id:name,type,...defaults}=object;
  const each=new Map<string,Record<string,unknown>>();
  for(const [key,x] of Object.entries(defaults)){
    if(!x||typeof x!=="object"||!Object.hasOwn(x,"each"))continue;
    each.set(key,checked(z.strictObject({each:z.record(id,z.json())}),x,"each_invalid").each);
    delete defaults[key];
  }
  if(!each.size)return [object];
  const keys=Object.keys(each.values().next().value!);
  for(const map of each.values())if(!keys.length||keys.length!==Object.keys(map).length||keys.some(k=>!Object.hasOwn(map,k)))
    fail("each_mismatch","Each input needs the same nonempty set of slot names.",{observed:keys});
  const slots=keys.map(key=>({key,ref:name+"__"+key,inherited:Object.keys(defaults)}));
  return [{type:"collection",id:name,slots,defaults},...slots.map(({key,ref})=>({
    type,id:ref,...defaults,...Object.fromEntries([...each].map(([k,map])=>[k,map[key]]))
  }))];
}

// Maintain the authored source of a shared value. An explicit write to a
// member, even one equal to its current default, takes ownership of that field.
function inherit(p:Project,old:Project,touched:Set<string>,writes:Set<string>,unset:Set<string>){
  const updated=new Set<string>();
  for(const n of Object.values(p.nodes)){
    if(n.type!=="collection")continue;
    const keys=new Set<string>(),refs=new Set<string>();
    const prior=old.nodes[n.id];
    const previous=new Map(prior?.type==="collection"?prior.slots.map(s=>[s.ref,s]):[]);
    for(const slot of n.slots){
      if(keys.has(slot.key)||refs.has(slot.ref)||["slots","defaults"].includes(slot.key))
        fail("slot_conflict","Slot keys and references must be unique. slots and defaults are reserved.",{node:n.id,observed:slot});
      keys.add(slot.key);refs.add(slot.ref);
      const member=getNode(p,slot.ref);
      if(!visible(member))fail("picture_required","A slot must reference a visual object.",{node:slot.ref});
      if(!touched.has(n.id)&&!touched.has(slot.ref))continue;
      const inherited=new Set(previous.get(slot.ref)?.inherited??slot.inherited);
      const raw=member as Record<string,unknown>;
      for(const path of writes)if(path.startsWith(slot.ref+"."))inherited.delete(path.slice(slot.ref.length+1).split(/[.\[]/)[0]);
      for(const field of inherited)if(!Object.hasOwn(n.defaults,field)){
        delete raw[field];inherited.delete(field);touched.add(slot.ref);updated.add(slot.ref);
      }
      for(const [field,value] of Object.entries(n.defaults)){
        if(!fields(member).includes(field))fail("unknown_field","Unknown collection default.",{node:n.id,address:slot.ref+"."+field});
        if(!Object.hasOwn(raw,field)||inherited.has(field)||unset.has(slot.ref+"."+field)){
          raw[field]=structuredClone(value);
          updated.add(slot.ref);
          inherited.add(field);
          if(touched.has(n.id))touched.add(slot.ref);
        }
      }
      slot.inherited=[...inherited];
    }
  }
  return updated;
}
export function applyDirect(old:Project,input:GraphMutation) {
  return mutateGraph(old,structuredClone(old),input);
}

// A compiler draft has one private working copy and only accepts new bindings.
// Use the same lowering, inheritance and selector binding as the final mutation.
export function previewDraft(base:Project){
  let p:Project|undefined;
  return (add:NonNullable<GraphMutation["add"]>)=>mutateGraph(base,p??=structuredClone(base),{add}).project;
}
function mutateGraph(old:Project,p:Project,input:GraphMutation) {
  const mutation=checked(mutationSchema,input,"mutation_invalid");
  const changed=new Set<string>(),touched=new Set<string>(),writes=new Set<string>();
  const refresh=new Set<string>(),unset=new Set<string>(),removed=new Set<string>();
  function put(object:Record<string,unknown>,replace=false) {
    const name=checked(id,object.id,"invalid_name");
    if(!replace&&Object.hasOwn(p.nodes,name))fail("duplicate_id","A graph ID is already in use.",{node:name});
    const raw=object.type===undefined&&object.keys?{...object,type:"motion"}:object;
    const n=p.nodes[name]=checkedNode(raw,name);
    if(!replace){p.order.push(name);changed.add(name)}
    touched.add(name);
    if(n.type==="use")generate(n,replace);
  }
  function generate(n:NodeOf<"use">,replace:boolean){
    checkArgs(p,n);
    for(const {name,raw,origin} of outputs(p,n)){
      if(replace){
        // A deleted local stays deleted. Never overwrite an unrelated reuse of its ID.
        if(p.origins?.[name]?.instance!==n.id)continue;
        for(const [key,value] of Object.entries(p.overrides??{}))
          if(key.startsWith(name+"."))mutate(raw,key.slice(name.length+1),structuredClone(value),key);
      }
      (p.origins??={})[name]=origin;
      put(raw,replace);
    }
  }
  if(mutation.add)mutation.add=mutation.add.flatMap(x=>x.type==="add_tool"||x.type==="use"?[x]:expand(x));
  for(const object of mutation.add??[]){
    if(object.type==="add_tool")changed.add(define(p,object,expand));
    else put(object);
  }
  for(const {path,value} of mutation.set??[]) {
    const a=address(p,path,true,old),n=getNode(p,a.owner);
    if(n.type==="collection"&&a.field&&!/^(slots|defaults)\b/.test(a.field))a.field="defaults."+a.field;
    if(n.type==="use"){
      if(!Object.hasOwn(n.args,a.field))fail("tool_argument","Set a declared tool argument.",{node:n.id,address:path});
      refresh.add(n.id);a.field="args."+a.field;
    }
    const full=pathOf(a);
    if(!a.field||!fields(n,!!a.part).includes(a.field.split(/[.\[]/)[0]))
      fail("unknown_field","This property is not writable.",{address:path,required:fields(n,!!a.part)});
    if([...writes].some(k=>k===full||k.startsWith(full+".")||full.startsWith(k+".")||k.startsWith(full+"[")||full.startsWith(k+"[")))
      fail("write_conflict","Two changes write the same property.",{address:path});
    writes.add(full);
    if((n.type==="video"||n.type==="audio")&&a.field==="map"&&value!=null){
      // A map patch replaces a trim in one operation. A simultaneous trim is ambiguous.
      for(const k of ["src","rate"] as const)if(!writes.has(n.id+"."+k)&&n[k]!=null){
        delete n[k];
        changed.add(n.id+"."+k);
      }
    }
    mutate(a.part?.style??n,a.field,value,path);
    if(!a.part&&p.origins?.[n.id]){
      for(const path of Object.keys(p.overrides??{}))if(path.startsWith(full+".")||path.startsWith(full+"["))delete p.overrides![path];
      (p.overrides??={})[full]=structuredClone(value);
    }
    changed.add(full);touched.add(n.id);
  }
  for(const path of mutation.unset??[]){
    const a=address(p,path),n=getNode(p,a.owner);
    if(n.type==="collection"&&!/^(slots|defaults)\b/.test(a.field))a.field="defaults."+a.field;
    if(n.type==="use")a.field="args."+a.field;
    const full=pathOf(a),owner=p.origins?.[a.owner]?.instance;
    if(!a.field||writes.has(full)||unset.has(full))fail("write_conflict","Unset a single override.",{address:path});
    if(owner&&a.part)mutate(a.part.style,a.field,null,path);
    else if(owner&&Object.hasOwn(p.overrides??{},full)){
      delete p.overrides![full];refresh.add(owner);
    }else if(!Object.values(p.nodes).some(item=>item.type==="collection"&&Object.hasOwn(item.defaults,a.field)&&
        item.slots.some(slot=>slot.ref===a.owner&&!slot.inherited?.includes(a.field))))
      fail("no_inheritance","No inherited value for this property.",{address:path});
    unset.add(full);changed.add(full);touched.add(a.owner);
  }
  for(const id of refresh){
    const n=getNode(p,id);
    if(n.type==="use")generate(n,true);
  }
  for(const key of mutation.remove??[]) {
    const a=address(p,key);
    if(a.field)fail("remove_invalid","Remove whole objects or text selections.",{address:key});
    if(a.part) {
      if([...writes].some(k=>k.startsWith(pathOf(a)+".")))fail("write_conflict","Cannot change and remove a selection.",{address:key});
      if(!p.parts[a.part.id])fail("part_orphaned","No such authored selection.",{address:key});
      delete p.parts[a.part.id];
    } else {
      removed.add(a.owner);
    }
    changed.add(pathOf(a));
  }
  if(removed.size){
    for(const name of removed){
      if(touched.has(name))fail("write_conflict","Cannot change and remove the same node.",{node:name});
      if(p.nodes[name].type==="use")for(const [id,origin] of Object.entries(p.origins??{}))
        if(origin.instance===name)removed.add(id);
      delete p.nodes[name];delete p.origins?.[name];
    }
    p.order=p.order.filter(id=>!removed.has(id));
    for(const part of Object.values(p.parts))if(removed.has(part.owner))delete p.parts[part.id];
    for(const key of Object.keys(p.overrides??{}))if(removed.has(key.split(".")[0]))delete p.overrides![key];
  }
  const owners:string[]=[];
  for(const n of Object.values(p.nodes)){
    const refs=n.type==="use"?checkArgs(p,n,removed):removed.size?links(n):[];
    if([...refs].some(k=>removed.has(k)))owners.push(n.id);
  }
  if(owners.length)fail("unknown_id","Removed IDs still have owners.",{observed:{removed:[...removed],owners}});
  for(const [key,path] of Object.entries(mutation.aliases??{})){
    if(path===null)delete p.aliases?.[key];
    else {
      if(p.nodes[key]||p.aliases?.[key])fail("duplicate_id","Name already in use.",{node:key});
      address(p,path);
      (p.aliases??={})[key]=path;
    }
    changed.add(path?.split(".")[0]??key);
  }
  for(const [key,path] of Object.entries(p.aliases??{})){
    if(p.nodes[key])fail("duplicate_id","Name already in use.",{node:key});
    if(removed.has(path.split(".")[0]))delete p.aliases![key];
  }
  if(!changed.size)fail("mutation_empty","Add, set or remove an object or property.");
  if(writes.size)for(const name of touched)if(p.nodes[name].type==="collection")
    p.nodes[name]=checkedNode(p.nodes[name],name);
  const inherited=inherit(p,old,touched,writes,unset);
  for(const name of touched) {
    // put() validated new nodes. Only patches and inherited defaults can
    // have changed them since then.
    if(writes.size||unset.size||inherited.has(name))p.nodes[name]=checkedNode(p.nodes[name],name);
    const n=p.nodes[name];
    if(n.type==="transition"&&n.keep)n.keep=pathOf(address(p,n.keep,true,old));
    if(n.type==="shape"&&n.geometry.endsWith(".outline"))n.geometry=pathOf(address(p,n.geometry,true,old));
    if(n.type==="motion"&&n.targets){
      const first=address(p,n.target,true,old),targets=n.targets.map(path=>address(p,path,true,old));
      n.targets=targets.map(pathOf);
      if(n.targets[0]!==pathOf(first)||targets.some(a=>!a.part||a.owner!==first.owner||a.field!==first.field))
        fail("path_invalid","A motion selection must belong to one text object.",{node:n.id});
    }
    if(n.type==="motion"||n.type==="property_relationship")n.target=pathOf(address(p,n.target,true,old));
    if(visible(n)&&n.mask)n.mask.source=pathOf(address(p,n.mask.source,true,old));
  }
  // Only replacement channels mask direct edits to the authored base.
  const referenced=new Set<string>();
  const masked:{path:string;driver:string;edit:string}[]=[];
  for(const n of Object.values(p.nodes)) {
    const link=n.type==="motion"||n.type==="property_relationship"?n.target:n.type==="transition"?n.keep:visible(n)?n.mask?.source:undefined;
    if(n.type==="motion")for(const target of n.targets??[])referenced.add(address(p,target).part!.id);
    if(n.type==="shape"&&n.geometry.endsWith(".outline")){
      const a=address(p,n.geometry);
      if(!a.part)fail("text_required","Use a text selection outline.",{node:n.id});
      referenced.add(a.part.id);
    }
    if(!link)continue;
    const a=address(p,link);
    if(a.part)referenced.add(a.part.id);
    const owner=getNode(p,a.owner);
    const targets=owner.type==="collection"?[owner.id+".defaults."+a.field,...owner.slots.map(slot=>slot.ref+"."+a.field)]:
      n.type==="motion"&&n.targets?n.targets:[link];
    if(n.type==="motion"&&(n.mode??"replace")==="replace")for(const key of writes) {
      if(targets.some(target=>key===target||key.startsWith(target+"[")||old.nodes[n.id]&&target.startsWith(key+"."))){
        if(input.maskedBase){masked.push({path:key,driver:n.id,edit:n.id+".keys"});continue}
        fail("driven_field","The channel owns this property.",{node:n.id,address:key,
          repair:"Change "+n.id+".keys or remove that channel in the transaction."});
      }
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
  return {project:p,masked,changed:[...changed],patch:mutation};
}
