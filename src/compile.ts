import {constructors,argumentsOf,expressions} from "./catalog.js";
import {checkAbort,fail,type SourceSpan} from "./errors.js";
import {addresses,direct,fieldType,node,ordered,overlapping,reconcileParts,validateAddress,writable,type LayoutFn} from "./addresses.js";
import {hash,stable} from "./io.js";
import type {Project,Node,Origin} from "./project.js";
import {addrKey,addressText,mapExpr,mapFields,obj,parse,refText,type Address,type Bind,type Call,type Definition,type Expr,type Fields,type Reference,type Statement} from "./language.js";
import {rat,value} from "./clock.js";

export interface Patch {
  set?:{address:Address;value:Expr}[];unset?:Address[];remove?:string[];
}
export interface Program {
  project:Project;changed:Address[];affected:string[];patch:Patch;
}
const special=new Set(["p","i","n","key","t"]);
const isCall=<T extends string>(x:Expr,call:T):x is Call & {call:T}=>obj(x)&&"call" in x&&x.call===call;
const clone=<T>(x:T):T=>structuredClone(x);
function invalid(message:string,span?:SourceSpan,observed?:unknown):never{
  fail("invalid_patch",message,{span,observed});
}
function canonical(x:unknown):Expr{
  if(typeof x==="number"&&Number.isFinite(x)||typeof x==="string"||typeof x==="boolean")return x;
  if(Array.isArray(x))return x.map(canonical);
  if(!x||typeof x!=="object")invalid("Expected a canonical Cue value.");
  const e=x as Expr;
  if(obj(e)){
    if("q" in e&&Array.isArray(e.q)&&e.q.length===2&&typeof e.unit==="string")return {q:rat(...e.q),unit:e.unit};
    if("ref" in e&&typeof e.ref==="string")return e;
    if("tool" in e&&typeof e.tool==="string")return e;
    if("read" in e&&Array.isArray(e.read))return {read:checkAddress(e.read)};
    if("op" in e&&Array.isArray(e.args))return {op:({add:"+",sub:"-",mul:"*",div:"/"} as Record<string,string>)[e.op]??e.op,args:e.args.map(canonical)};
    if("call" in e&&typeof e.call==="string"&&Array.isArray(e.args))return {call:e.call,args:e.args.map(canonical),named:mapFields(e.named??{},canonical)};
    if("record" in e&&Array.isArray(e.record))return {record:e.record.map(([k,v])=>[k,canonical(v)])};
    if("keys" in e&&Array.isArray(e.keys))return {keys:e.keys.map(k=>({id:k.id,dt:canonical(k.dt),value:canonical(k.value)}))};
  }
  invalid("Unsupported canonical expression.",undefined,x);
}
function checkAddress(a:Address){
  if(!Array.isArray(a)||a.length<2||a.some((x,i)=>!(i===1&&x===null)&&(typeof x!=="string"||!x||["__proto__","prototype","constructor"].includes(x))))
    invalid("Expected [owner,part|null,...property].",undefined,a);
  return a;
}
function validateBudget(e:Expr,span?:SourceSpan,limit=256){
  let count=0,samples=0;
  mapExpr(e,x=>{count++;if(obj(x)&&"call" in x&&["sample","velocity","acceleration"].includes(x.call))samples++;return x});
  function depth(x:Expr):number{
    let kids:Expr[]=[];
    if(Array.isArray(x))kids=x;
    if(obj(x)){
      if("args" in x)kids="named" in x?[...x.args,...Object.values(x.named)]:x.args;
      if("get" in x)kids=[x.get];
      if("record" in x)kids=x.record.map(k=>k[1]);
    }
    return 1+Math.max(0,...kids.map(depth));
  }
  const nesting=depth(e);
  if(count>limit||samples>16||nesting>24)fail("expression_budget","Expression exceeds the bounded evaluation budget.",{
    observed:{count,samples,nesting},required:{count:limit,samples:16,nesting:24},span});
}
function validateDefinition(p:Project,d:Definition){
  const same=p.tools[d.id],digest=hash([d.id,d.params,d.body.map(({id,value})=>[id,value])]);
  if(same){
    if(same.digest!==digest)fail("tool_immutable","This tool version already has a different definition.",{node:d.id,span:d.span});
    return false;
  }
  if(!d.body.length)fail("tool_empty","A tool needs at least one binding.",{node:d.id,span:d.span});
  const local=new Set<string>();
  for(const param of d.params){
    const type=param.type.replace(/^Map<(.+)>$/,"$1");
    if(!["Px","Vec2Px","Vec3U","Duration","Instant","Scalar","Color","Asset","Track","Subject","Collection","String","Event","Object","Camera","Clip","Scene","Angle","Bool","Length","Font"].includes(type))
      fail("tool_type","Unknown parameter type.",{span:d.span,observed:type});
    if(param.max!=null&&(!(param.max>0)||param.max>128))fail("tool_budget","Map capacity must be between 1 and 128.",{span:d.span,observed:param.max});
    if(local.has(param.name))fail("duplicate_id","Duplicate tool parameter.",{node:param.name,span:d.span});
    if(param.default!==undefined)mapExpr(param.default,x=>{
      if(obj(x)&&("ref" in x||"call" in x||"read" in x))fail("tool_default","Parameter defaults must be constants.",{span:d.span});return x;
    });
    local.add(param.name);
  }
  for(const bind of d.body){
    if(local.has(bind.id))fail("duplicate_id","Tool binding shadows an input or another binding.",{node:bind.id,span:bind.span});
    local.add(bind.id);
  }
  let cost=0;
  for(const b of d.body){
    validateBudget(b.value,b.span);
    let width=1;
    mapExpr(b.value,x=>{
      if(!obj(x))return x;
      if("ref" in x&&!special.has(x.ref)&&!local.has(x.ref))fail("tool_capture","Declare every external tool input.",{span:b.span,observed:x.ref});
      if("tool" in x&&!p.tools[x.tool])fail("tool_dependency","Tools may reference only an existing version.",{span:b.span,observed:x.tool});
      if("call" in x){
        if(x.call==="each"){
          const arg=x.args[0];
          if(obj(arg)&&"ref" in arg)width=Math.max(width,d.params.find(t=>t.name===arg.ref)?.max??128);
          if(obj(arg)&&"record" in arg)width=Math.max(width,arg.record.length);
        }
        if(!Object.hasOwn(constructors,x.call)&&!Object.hasOwn(expressions,x.call))fail("unknown_constructor","Unknown call in tool.",{span:b.span,observed:x.call});
      }
      return x;
    });
    cost+=width;
    if(obj(b.value)&&"call" in b.value&&Object.hasOwn(constructors,b.value.call)&&b.value.call!=="use")argumentsOf(b.value,b.span);
  }
  if(cost>2048)fail("tool_budget","The worst-case expansion exceeds 2048 nodes.",{observed:cost,required:2048,span:d.span});
  p.tools[d.id]={...d,digest};
  return true;
}

function lowerKeys(x:Expr,span?:SourceSpan):Expr{
  if(obj(x)&&"keys" in x)return x;
  if(!Array.isArray(x)||!x.length)fail("keys_required","Motion needs a nonempty list of (duration,value) keys.",{span});
  return {keys:x.map((pair,i)=>{
    if(!Array.isArray(pair)||pair.length!==2)fail("key_invalid","Expected (duration, value).",{span,observed:pair});
    return {id:"k"+i,dt:pair[0],value:pair[1]};
  })};
}
function newNode(p:Project,id:string,value:Expr,origin:Origin,order?:number):Node{
  const op=obj(value)&&"call" in value&&Object.hasOwn(constructors,value.call)?value.call:"value";
  if(obj(value)&&"call" in value&&op==="value"&&!Object.hasOwn(expressions,value.call)&&value.call!=="value")
    fail("unknown_constructor","Unknown Cue operation.",{node:id,observed:value.call,span:origin.span});
  let fields:Fields;
  if(op==="use"){
    const c=value as Call,ver=c.args[0]??c.named.version;
    if(!obj(ver)||!("tool" in ver)||!p.tools[ver.tool])fail("tool_missing","Use an exact declared tool version.",{node:id,span:origin.span});
    const def=p.tools[ver.tool];
    const sig={...constructors.use,fields:["version",...def.params.map(a=>a.name)],required:["version",...def.params.filter(a=>a.default===undefined).map(a=>a.name)]};
    fields=argumentsOf(c,origin.span,sig);
    for(const a of def.params)if(!(a.name in fields)&&a.default!==undefined)fields[a.name]=a.default;
  }else fields=op==="value"?{value}:argumentsOf(value as Call,origin.span);
  if(op==="motion")fields.keys=lowerKeys(fields.keys,origin.span);
  const n:Node={id,op,kind:constructors[op].kind,p:fields,order:order??p.nextOrder++,origin};
  if(op==="collection"){
    const items=fields.items;
    if(!obj(items)||!("record" in items))fail("collection_items","Use a keyed record of object references.",{node:id});
    n.slots=items.record.map(([key,x])=>{
      const ref=direct(x);
      if(!ref)fail("reference_required","A collection member names an owned object.",{node:id,observed:key});
      return {key,ref};
    });
  }
  return n;
}

function expand(p:Project,n:Node,old:Project,depth=0,root=n.id){
  const span=n.origin.span;
  if(depth>8)fail("tool_budget","Nesting exceeds 8 tools.",{node:root,span});
  if(n.op==="use"){
    const version=n.p.version;
    if(!obj(version)||!("tool" in version)||!p.tools[version.tool])fail("tool_missing","Choose a declared tool version.",{node:n.id,span});
    const d=p.tools[version.tool],paramNames=d.params.map(a=>a.name);
    const extra=Object.keys(n.p).filter(x=>x!=="version"&&!paramNames.includes(x));
    if(extra.length)fail("migration_incompatible","Parameters do not exist in this version.",{node:n.id,observed:extra});
    for(const a of d.params){
      if(!Object.hasOwn(n.p,a.name)&&a.default!==undefined)n.p[a.name]=a.default;
      const v=n.p[a.name];
      if(v===undefined)fail("missing_argument","Supply tool parameter "+a.name+".",{node:n.id,span});
      if(a.max!=null){
        if(!obj(v)||!("record" in v))fail("tool_type","Expected a bounded keyed map.",{node:n.id,address:a.name});
        if(v.record.length>a.max)fail("tool_budget","Tool input exceeds its declared capacity.",{node:n.id,address:a.name,observed:v.record.length,required:a.max});
      }
    }
    n.locals=Object.fromEntries(d.body.map(b=>[b.id,n.id+"/"+b.id]));
    for(const b of d.body){
      const id=n.locals[b.id];
      const value=mapExpr(b.value,x=>{
        if(!obj(x)||!("ref" in x))return x;
        if(n.locals![x.ref])return {...x,ref:n.locals![x.ref]};
        if(paramNames.includes(x.ref)){
          const v=n.p[x.ref];
          if(x.sel?.length){
            if(obj(v)&&"ref" in v)return {ref:v.ref,sel:[...(v.sel??[]),...x.sel]};
            return {get:v,sel:x.sel};
          }
          return clone(v);
        }
        return x;
      });
      const child=p.nodes[id]=newNode(p,id,value,{author:"tool",instance:n.id,localID:b.id,version:d.id,span:b.span},old.nodes[id]?.order);
      expand(p,child,old,depth+1,root);
    }
    if(Object.keys(p.nodes).filter(id=>id.startsWith(root+"/")).length>2048)
      fail("tool_budget","Too many generated nodes.",{node:root,required:2048});
    return;
  }
  const source=n.shared??n.p;
  const maps=new Map<string,Map<string,Expr>>();
  let keys:string[]|undefined;
  for(const [name,x] of Object.entries(source)){
    if(!isCall(x,"each"))continue;
    const arg=x.args[0];
    if(!obj(arg)||!("record" in arg)||x.args.length!==1)fail("each_record","each expects a keyed record.",{node:n.id,span});
    const entries=new Map(arg.record);
    if(entries.size>128)fail("each_budget","Too many members.",{node:n.id,observed:entries.size,required:128,span});
    keys??=Array.from(entries.keys());
    if(entries.size!==keys.length||keys.some(k=>!entries.has(k)))fail("each_keys","All each arguments need identical keys.",{node:n.id,span});
    maps.set(name,entries);
  }
  if(!keys)return;
  const op=n.memberOp??n.op;
  n.memberOp=op;n.shared=source;n.kind="collection";n.p={};
  n.slots=keys.map(key=>{
    const id=n.id+"/"+key;
    const fields=mapFields(source,(x,name)=>clone(maps.get(name)?.get(key)??x));
    p.nodes[id]={id,kind:constructors[op].kind,op,p:fields,origin:{...n.origin,owner:n.id,slot:key},order:old.nodes[id]?.order??p.nextOrder++};
    return {key,ref:id};
  });
}

function mutate(p:Project,a:Address,v:Expr|undefined,save=true){
  const [id,part,field,...tail]=a,n=node(p,id);
  const generated=n.origin.author==="tool"||n.origin.slot!==undefined;
  const data=part?p.parts[part].p:n.shared??n.p;
  if(!field)fail("address_required","Edit a property, or remove the explicit object.",{node:id});
  if(generated&&save){
    if(v===undefined)delete p.overrides[addrKey(a)];else p.overrides[addrKey(a)]=v;
    if(v===undefined)return;
  }
  if(field==="keys"&&tail.length){
    const keys=n.p.keys;
    if(!obj(keys)||!("keys" in keys)||v===undefined)fail("key_invalid","Supply a key value.",{address:addressText(a)});
    const k=keys.keys.find(k=>k.id===tail[0])!;
    if(tail[1]==="value")k.value=v;else k.dt=v;
    return;
  }
  const key=[field,...tail].join(".");
  if(!tail.length)for(const name of Object.keys(data))if(name.startsWith(key+"."))delete data[name];
  if(v===undefined)delete data[key];
  else data[key]=field==="keys"?lowerKeys(v):v;
  if(n.op==="footage"||n.op==="sound"){
    if(field==="map"&&v!==undefined){delete data.src;delete data.rate}
  }
}
function removeTree(p:Project,id:string){
  for(const key of Object.keys(p.nodes))if(key===id||key.startsWith(id+"/")){delete p.nodes[key];delete p.bindings[key];delete p.anchors[key]}
}
export function dependencies(n:Node){
  const refs=new Set<string>();
  for(const expr of Object.values(n.p))mapExpr(expr,e=>{
    if(obj(e)){
      if("ref" in e&&!special.has(e.ref))refs.add(e.ref);
      if("read" in e)refs.add(e.read[0]);
      if("many" in e)e.many.forEach(a=>refs.add(a[0]));
    }
    return e;
  });
  for(const s of n.slots??[])refs.add(s.ref);
  if(n.origin.instance)refs.add(n.origin.instance);
  if(n.origin.owner)refs.add(n.origin.owner);
  return refs;
}
export function affectedBy(p:Project,ids:string[]){
  const set=new Set(ids);let more=true;
  while(more){
    more=false;
    for(const n of Object.values(p.nodes)){
      if(!set.has(n.id)&&[...dependencies(n)].some(x=>set.has(x))){set.add(n.id);more=true}
      if(set.has(n.id))for(const k of ["path","target","a","b"]){
        const e=n.p[k];
        if(!obj(e))continue;
        const owners="many" in e?e.many.map(a=>a[0]):"read" in e?[e.read[0]]:"ref" in e?[e.ref]:[];
        for(const owner of owners)if(!set.has(owner)){set.add(owner);more=true}
      }
    }
  }
  return [...set];
}

/** New declarations, graph expansion and stable writes are private until the whole candidate validates. */
export function compile(old:Project,source:string|Patch,layouts:(p:Project)=>LayoutFn):Program{
  const p=clone(old),before=layouts(old),after=layouts(p);
  const statements=typeof source==="string"?parse(source):[];
  const changed:Address[]=[],newBindings=new Set<string>(),dirty=new Set<string>();
  const writes:{a:Address;v?:Expr;span?:SourceSpan}[]=[],removed:string[]=[];
  for(const s of statements){
    if(s.kind==="definition"&&validateDefinition(p,s))changed.push([s.id,null]);
    if(s.kind!=="bind")continue;
    if(Object.hasOwn(p.nodes,s.id))fail("duplicate_id","Binding already exists.",{node:s.id,span:s.span});
    validateBudget(s.value,s.span,4096);
    const n=p.nodes[s.id]=newNode(p,s.id,s.value,{author:"agent",span:s.span});
    newBindings.add(s.id);changed.push([s.id,null]);
    expand(p,n,old);
  }
  const write=(address:Address,v?:Expr,span?:SourceSpan)=>{
    let a=checkAddress(address);
    validateAddress(p,a,true);
    const n=node(p,a[0]);
    if(a.length===2&&!a[1]){
      if(v===undefined||isCall(v,"remove")){
        if(n.origin.author!=="agent"||n.origin.slot)fail("generated_remove","Remove the owning instance or slot.",{node:n.id,span});
        removed.push(n.id);v=undefined;
      }else if(n.kind==="value"&&(!obj(v)||!("call" in v)||!Object.hasOwn(constructors,v.call)||constructors[v.call].kind==="value")){
        a=[n.id,null,"value"];
      }else fail("constructor_replace","Change fields of the existing binding.",{node:n.id,span});
    }
    if(writes.some(other=>overlapping(other.a,a)))fail("write_conflict","Two edits overlap.",{address:addressText(a),span});
    if(v&&isCall(v,"remove")&&a.length>2)fail("remove_invalid","Only explicit objects can be removed.",{address:addressText(a),span});
    if(v&&isCall(v,"inherit"))v=undefined;
    if(v!==undefined)validateBudget(v,span,4096);
    writes.push({a,v,span});
  };
  for(const s of statements){
    if(s.kind!=="change")continue;
    const first=p.nodes[s.path.ref];
    if(first?.shared&&s.path.sel?.length===1&&typeof s.path.sel[0]==="string"&&!first.slots?.some(slot=>slot.key===s.path.sel![0])){
      write([first.id,null,s.path.sel[0]],s.value,s.span);
      continue;
    }
    for(const a of addresses(p,s.path,id=>old.nodes[id]?before(id):after(id),true,true))write(a,s.value,s.span);
  }
  if(typeof source!=="string"){
    if(!source||typeof source!=="object"||!Object.keys(source).length||Object.keys(source).some(k=>!["set","remove","unset"].includes(k))||
       Object.values(source).some(x=>!Array.isArray(x)))invalid("Expected a patch with set, unset or remove arrays.");
    for(const item of source.set??[])write(item.address,canonical(item.value));
    for(const a of source.unset??[])write(a);
    for(const id of source.remove??[])write([id,null]);
  }
  for(const {a,v,span} of writes){
    const [id,part,field]=a,n=p.nodes[id];
    changed.push(a);
    if(!field)continue;
    if(field==="value"&&n.kind==="value"&&n.op!=="field"){
      if(v===undefined)fail("missing_argument","A binding requires its value.",{node:id,span});
      removeTree(p,id);
      p.nodes[id]=newNode(p,id,v,{...n.origin,span},n.order);
      continue;
    }
    if(["src","rate"].includes(field)&&n.p.map&&!writes.some(w=>w.a[0]===id&&w.a[2]==="map"&&w.v===undefined))
      fail("map_conflict","Clear the explicit map before setting source range or rate.",{node:id,address:addressText(a),span});
    mutate(p,a,v);
    if(n.op==="use"||n.shared)dirty.add(id);
    if(v===undefined&&(n.origin.author==="tool"||n.origin.slot)){
      let root=n;
      while(root.origin.instance||root.origin.owner)root=p.nodes[(root.origin.owner??root.origin.instance)!];
      dirty.add(root.id);
    }
    if(n.op==="collection"&&field==="items"&&v!==undefined)
      p.nodes[id]=newNode(p,id,{call:"collection",args:[v],named:{}},n.origin,n.order);
    if(n.op==="word"||n.op==="pause"||n.op==="transient"||n.kind==="request"){
      delete p.anchors[id];delete p.bindings[id];
    }
    if(part&&n.op!=="compose.text")invalid("Only shaped type has text parts.",span);
  }
  for(const id of removed){
    removeTree(p,id);
    for(const k of Object.keys(p.overrides))if((JSON.parse(k)[0]+"/").startsWith(id+"/"))delete p.overrides[k];
  }
  for(const id of dirty){
    const n=p.nodes[id];if(!n)continue;
    for(const key of Object.keys(p.nodes))if(key.startsWith(id+"/"))delete p.nodes[key];
    expand(p,n,old);
  }
  for(const [key,v] of Object.entries(p.overrides)){
    const a=JSON.parse(key) as Address;
    if(!p.nodes[a[0]])fail("slot_orphaned","A member override lost its slot.",{address:addressText(a),repair:"Clear its override with inherit() before removing this key."});
    validateAddress(p,a,true);mutate(p,a,v,false);
  }
  for(const n of ordered(p)){
    const fields=n.shared??n.p;
    const sig=constructors[n.op];
    for(const k of sig.required)if(!Object.hasOwn(fields,k))fail("missing_argument","A required property is missing.",{node:n.id,address:n.id+"."+k});
    if((n.op==="footage"||n.op==="sound")&&fields.map&&(fields.src||fields.rate))
      fail("map_conflict","Choose an explicit map or a simple trim and rate.",{node:n.id,span:n.origin.span});
    if(n.op==="compose.text"&&fields.width!==undefined&&fields.size!==undefined)
      fail("text_fit","Choose one of fitted width and em size.",{node:n.id,span:n.origin.span});
  }
  // Inline speech queries become named, independently pinnable evidence consumers.
  const allInline=new Set<string>();
  const lower=(n:Node,port:string,x:Expr)=>{
    let seq=0;
    const rewrite=(e:Expr):Expr=>{
      if(!obj(e))return e;
      if("call" in e){
        if(["word","pause","transient"].includes(e.call)){
          const generated=n.id+"/$"+port+"-"+seq++;
          const prior=p.nodes[generated];
          const request=newNode(p,generated,e,{author:"inline",owner:n.id,span:n.origin.span},prior?.order);
          if(prior&&hash(prior.p)!==hash(request.p)){delete p.anchors[generated];delete p.bindings[generated]}
          p.nodes[generated]=request;allInline.add(generated);
          return {ref:generated};
        }
        const range=expressions[e.call];
        if(!Object.hasOwn(expressions,e.call)||e.call==="each")fail("expression_call","Invalid call in a read-only expression.",{node:n.id,address:port,observed:e.call,span:n.origin.span});
        if(e.args.length<range[0]||e.args.length>range[1]||Object.keys(e.named).length)
          fail("expression_arity","Wrong number of arguments.",{node:n.id,observed:e.call,required:range});
      }
      if("ref" in e){
        if(special.has(e.ref)&&!e.sel?.length&&!Object.hasOwn(p.nodes,e.ref))return e;
        const ref=node(p,e.ref);
        if(ref.origin.author==="inline")allInline.add(ref.id);
        if(!e.sel?.length)return e;
        const resolved=addresses(p,e,after,true,port==="path"&&["motion","property_relationship"].includes(n.op));
        return resolved.length===1?{read:resolved[0]}:{many:resolved};
      }
      if("read" in e)validateAddress(p,e.read,false);
      if("many" in e)e.many.forEach(a=>validateAddress(p,a,false));
      return e;
    };
    return mapExpr(x,rewrite);
  };
  for(const n of ordered(p)){
    if(n.origin.author==="inline")continue;
    n.p=mapFields(n.p,(x,k)=>lower(n,k,x));
  }
  for(const n of ordered(p))if(n.origin.author==="inline"){
    if(!allInline.has(n.id)){
      const referenced=Object.values(p.nodes).some(other=>dependencies(other).has(n.id));
      if(!referenced){removeTree(p,n.id);continue}
    }
    n.p=mapFields(n.p,(x,k)=>lower(n,k,x));
  }
  for(const part of Object.values(p.parts))if(p.nodes[part.owner])
    part.p=mapFields(part.p,(x,k)=>lower(p.nodes[part.owner],part.id+"."+k,x));
  const parts=new Set<string>();
  for(const n of [...Object.values(p.nodes),...Object.values(p.parts)])for(const e of Object.values(n.p)){
    mapExpr(e,x=>{
      if(obj(x))for(const a of "read" in x?[x.read]:"many" in x?x.many:[])if(a[1])parts.add(a[1]);
      return x;
    });
  }
  reconcileParts(p,old,before,after,parts);
  const roots=changed.map(a=>a[0]);
  const affected=[...new Set([...affectedBy(old,roots),...affectedBy(p,roots)])];
  const patch:Patch={set:writes.filter(x=>x.v!==undefined).map(x=>({address:x.a,value:x.v!})),
    unset:writes.filter(x=>x.v===undefined&&x.a.length>2).map(x=>x.a),remove:removed};
  return {project:p,changed,affected,patch};
}
