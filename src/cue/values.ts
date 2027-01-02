import {add,sub,mul,div,decimal,time,value,ZERO,type Rat} from "../clock.js";
import {CueError,fail,type SourceSpan} from "../errors.js";
import type {Instant,AnchorSelector} from "../graph.js";
import type {Project} from "../project.js";
import type {Arg,Expr} from "./syntax.js";

export type Call=Extract<Expr,{kind:"call"}>;
export type Dict=Record<string,unknown>;
export class Ref {constructor(readonly path:string){}}
export class Quantity {constructor(readonly q:Rat,readonly unit=""){}}
// Preserve both endpoints of a key duration across speech preparation and trims.
export class Difference {
  constructor(readonly at:Instant,readonly from:Instant,private c:Context){}
  duration(){return sub(this.c.resolve(this.at),this.c.resolve(this.from))}
}
export class Moment {
  constructor(readonly origin:string|AnchorSelector,readonly offset=ZERO){}
  instant():Instant {
    const [n,d]=this.offset;
    if(!Number(n))return this.origin;
    if(typeof this.origin==="object")return {...this.origin,offset:this.offset};
    return this.origin+(Number(n)>0?"+":"")+n+"/"+d+"s";
  }
}
export function located<T>(span:SourceSpan,fn:()=>T):T{
  try{return fn()}catch(err){
    if(err instanceof CueError)err.diagnostic.span??=span;
    throw err;
  }
}
export function argumentsOf(call:Call,signature:string,extra:string[]=[]){
  const keys=signature.split(" ").filter(Boolean),args:Record<string,Arg>=Object.create(null);
  for(const [i,a] of call.args.entries()){
    const name=a.name??keys[i];
    if(!name||!keys.includes(name)&&!extra.includes(name))
      fail("unknown_argument","Unexpected argument for "+call.name+".",{span:a.span,observed:name??i,required:[...keys,...extra]});
    if(args[name])fail("duplicate_argument","An argument was supplied twice.",{span:a.span,observed:name});
    args[name]=a;
  }
  return args;
}
export function property(name:string,type?:string){
  if(name==="pos"&&type!=="world_light")return "position";
  if(name==="turn")return "rotation";
  return name;
}
// Node names, collection slots and tool arguments have their own namespaces.
export function cuePath(p:Project,path:string){
  const [name,...fields]=path.split(".");
  let root=p.aliases?.[name]??name;
  while(p.nodes[root]?.type==="use"&&fields.length){
    const local=root+"__"+fields[0];
    if(p.origins?.[local]?.instance===root){root=local;fields.shift()}
    else return [root,...fields].join(".");
  }
  if(root.endsWith(".grain")&&["rms","seed"].includes(fields[0])){
    if(fields.shift()==="seed")root+="Seed";
  }
  const n=p.nodes[root.split(".")[0]];
  if(n?.type==="collection"&&fields.length){
    const slot=n.slots.find(s=>s.key===fields[0]);
    if(slot){root=slot.ref;fields.shift()}
  }
  if(fields.length&&/^(?:words|chars|glyphs|(?:word|char|glyph|part)\[.+\])$/.test(fields[0]))
    root+="."+fields.shift();
  if(fields.length){
    fields[0]=property(fields[0],n?.type);
    if(fields[0]==="position"&&fields[1]==="z"&&n?.type!=="camera")fields.splice(0,2,"z");
    if(fields[0]==="spread")fields[0]="glow.spread";
    if(fields.length===1&&fields[0]==="glow")fields[0]="glow.strength";
  }
  return [root,...fields].join(".");
}

export function plain(input:unknown):unknown {
  // Aliases can reuse an earlier list more than once. Bound the expanded
  // value, even when each individual expression was small.
  let remaining=8192;
  function lower(x:unknown,depth:number):unknown{
    if(--remaining<0||depth>24)fail("expression_limit","Value expansion exceeds 8192 terms or 24 levels.");
    if(x instanceof Difference)return x.duration();
    if(x instanceof Quantity){
      if(x.unit==="m")fail("calibration_missing","Metres require a calibrated scene.",{
        repair:"Use u for relative stage distances or px for design pixels."});
      return x.unit==="s"?x.q:value(x.q);
    }
    if(x instanceof Ref)return x.path;
    if(x instanceof Moment)return x.instant();
    if(x&&typeof x==="object"){
      const entries=Object.entries(x),out=entries.map(([k,v])=>[k,lower(v,depth+1)]);
      // Unchanged geometry carries its measured coordinate basis by identity.
      if(out.every(([,v],i)=>v===entries[i][1]))return x;
      return Array.isArray(x)?out.map(([,v])=>v):Object.fromEntries(out);
    }
    return x;
  }
  return lower(input,0);
}
export function numeric(x:unknown){
  if(x instanceof Quantity)return x;
  if(typeof x==="number")return new Quantity(decimal(String(x)));
  fail("type_mismatch","Expected a scalar or duration.");
}

const signatures:Record<string,string>={
  word:"word in nth token",pause:"nth in after min",transient:"nth in",path:"data",picture:"clip",gradient:"a b",
  at_depth:"track scene",each:"values",bezier:"x1 y1 x2 y2",spring:"stiffness damping velocity",hermite:"start end",
  box:"object t",length:"path",point:"path fraction",tangent:"path fraction",project:"cam P t",
  unproject:"cam xy Z t",overlap:"a b",distance:"a b"
};
export interface Context {
  fps:Rat;
  lookup:(name:string)=>unknown;
  resolve:(t:Instant)=>Rat;
  geometry:(name:string,args:unknown[])=>unknown;
  read?:(path:string)=>unknown;
  lift?:(track:string,scene:string)=>unknown;
}
function arithmetic(op:string,a:unknown,b:unknown,c:Context):unknown{
  if(a instanceof Difference)a=new Quantity(a.duration(),"s");
  if(b instanceof Difference)b=new Quantity(b.duration(),"s");
  if(a instanceof Moment&&b instanceof Ref&&op==="+"&&typeof a.origin==="string"&&
      a.origin.endsWith(".start")&&/\.(peak|release)$/.test(b.path)&&a.origin.slice(0,-6)===b.path.split(".")[0])
    return new Moment(b.path,a.offset);
  if(a instanceof Ref&&c.read)a=c.read(a.path);
  if(b instanceof Ref&&c.read)b=c.read(b.path);
  if(a instanceof Moment||b instanceof Moment){
    if(a instanceof Moment&&b instanceof Moment){
      if(op!=="-")fail("time_arithmetic","Only subtraction is defined between two instants.");
      return new Difference(a.instant(),b.instant(),c);
    }
    if(b instanceof Moment&&op==="+")return arithmetic("+",b,a,c);
    if(!(a instanceof Moment)||!(b instanceof Quantity)||b.unit!=="s"||!["+","-"].includes(op))
      fail("time_arithmetic","Shift an instant by adding or subtracting a duration.");
    return new Moment(a.origin,(op==="+"?add:sub)(a.offset,b.q));
  }
  const x=numeric(a),y=numeric(b);
  if(op==="+"||op==="-"){
    if(x.unit!==y.unit)fail("unit_mismatch","Use the same dimensions for addition and subtraction.");
    return new Quantity((op==="+"?add:sub)(x.q,y.q),x.unit);
  }
  if(op==="*"&&x.unit&&y.unit||op==="/"&&y.unit&&x.unit!==y.unit)
    fail("unit_mismatch","Scale by a ratio or divide like quantities.");
  return new Quantity((op==="*"?mul:div)(x.q,y.q),op==="*"?x.unit||y.unit:y.unit?"":x.unit);
}

function callValue(call:Call,c:Context){
  const {name}=call;
  if(!Object.hasOwn(signatures,name))fail("unknown_call","Unknown value constructor.",{observed:name});
  const signature=signatures[name],args=argumentsOf(call,signature);
  const input=Object.fromEntries(Object.entries(args).map(([key,a])=>[key,evaluate(a.value,c)]));
  const data=plain(input) as Dict;
  if(name==="word"||name==="pause"||name==="transient"){
    const {in:inputClip,nth,word,token,after,min}=data;
    const clip=inputClip??(after as Dict)?.clip;
    if(name==="word"&&!!word===!!token)fail("anchor_invalid","Give a word or a pinned token.");
    const selector=name==="word"?{word,token,nth}:{[name]:nth??1,...name==="pause"?{after,min}:{}};
    return new Moment(Object.fromEntries(Object.entries({...selector,clip}).filter(([,v])=>v!==undefined)));
  }
  const list=signature.split(" ").map(key=>data[key]);
  if(signature.split(" ").some(key=>key!=="t"&&data[key]===undefined))fail("missing_argument","Missing argument for "+name+".",{required:signature});
  if(list.at(-1)===undefined)list.pop();
  switch(name){
    case "path":return data.data;
    case "gradient":case "bezier":case "hermite":case "spring":return {[name]:list};
    case "picture":return {picture:data.clip};
    case "at_depth":return c.lift?c.lift(String(data.track),String(data.scene)):data;
    case "each":{
      const values=input.values;
      if(!values||typeof values!=="object"||Array.isArray(values)||values.constructor!==Object||
         !Object.keys(values).length||Object.keys(values).length>128)
        fail("each_invalid","Use a record with 1 to 128 slots.");
      return {each:values};
    }
    default:return c.geometry(name,list);
  }
}
export function evaluate(x:Expr,c:Context):unknown{
  return located(x.span,()=>{
    switch(x.kind){
      case "literal":return x.value;
      case "number":{
        const q=decimal(x.raw);
        return ["ms","f","s"].includes(x.unit)?new Quantity(time(q,x.unit,c.fps),"s"):new Quantity(q,x.unit);
      }
      case "list":return x.items.map(item=>evaluate(item,c));
      case "record":return Object.fromEntries(x.entries.map(a=>[a.name!,evaluate(a.value,c)]));
      case "name":
        if(x.name==="on_peak"||x.name==="on_release")return new Moment(x.name);
        return c.lookup(x.name);
      case "call":return callValue(x,c);
      case "unary":{
        const y=evaluate(x.value,c);
        return arithmetic("*",x.op==="-"?-1:1,y,c);
      }
      case "binary":return arithmetic(x.op,evaluate(x.left,c),evaluate(x.right,c),c);
      case "select":{
        const base=evaluate(x.base,c),k=x.key;
        if(base instanceof Ref){
          if(typeof k==="string"&&!/^[a-z_]\w*$/i.test(k))fail("path_invalid","Use one slot key per selector.");
          if(k==="start"||k==="end")return new Moment(base.path+"."+k);
          return new Ref(base.path+(typeof k==="string"?"."+k:"["+(typeof k==="number"?k:k.join(":"))+"]"));
        }
        if(base instanceof Moment&&typeof base.origin==="object"&&typeof k==="string"&&["start","mid","peak","end"].includes(k))
          return new Moment({...base.origin,phase:k as AnchorSelector["phase"]},base.offset);
        if(Array.isArray(base)&&Array.isArray(k)&&k[1]<=base.length&&k[0]<k[1])return base.slice(...k);
        if(base&&typeof base==="object"&&!(base instanceof Moment||base instanceof Quantity)&&!Array.isArray(k)&&Object.hasOwn(base,k))
          return (base as Dict)[k];
        fail("path_invalid","Unknown selector.",{observed:k});
      }
    }
  });
}
