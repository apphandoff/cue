import {z} from "zod";
import {checked,color,id,literalTime,nodeSchema,type NodeOf} from "./graph.js";
import {fail} from "./errors.js";
import {parseExpression} from "./expression.js";
import {literal} from "./clock.js";
import {hash} from "./io.js";
import type {Project} from "./project.js";

type ObjectInput=Record<string,unknown>;
type Instance=NodeOf<"use">;
export interface Origin {author:"tool";instance:string;version:string;digest:string;localID:string;slot:string|null}
const numeric=["number","px","deg","u","m"] as const;
const param=z.enum([...numeric,"boolean","string","vec2","vec3","color","time","track","collection","video","matte","node","asset","font"]);
const definition=z.strictObject({type:z.literal("add_tool"),id,version:z.int().positive(),
  params:z.record(id,param),body:z.array(z.record(id,z.json())).min(1).max(2048)});
export type Tool=z.infer<typeof definition>&{digest:string;depth:number;count:number};
const refs=new Set(["track","collection","video","matte","node"]);
const literals:Record<string,z.ZodType>={...Object.fromEntries(numeric.map(k=>[k,z.number()])),boolean:z.boolean(),string:z.string(),color,time:literalTime,
  vec2:z.tuple([z.number(),z.number()]),vec3:z.tuple([z.number(),z.number(),z.number()])};
const token=/(?<![\w])([$@])([a-zA-Z_]\w*)/g;
const scope=(instance:string,local:string)=>instance+"__"+local;
function lookup(p:Project,name:string){
  const tool=p.tools?.[name];
  if(!Object.hasOwn(p.tools??{},name)||!tool)fail("tool_missing","Use an earlier pinned tool version.",{observed:name});
  return tool;
}

/** Resolve placeholders as typed values. Only identifiers and numeric constants
 * may enter an expression or address. Never interpret string arguments as code. */
function bind(x:unknown,d:Tool|z.infer<typeof definition>,names:Set<string>,instance?:Instance,key="",depth=0):unknown {
  if(depth>24)fail("tool_limit","A template can nest at most 24 levels.",{node:d.id,observed:depth});
  if(Array.isArray(x))return x.map(v=>bind(v,d,names,instance,key,depth+1));
  if(x&&typeof x==="object")return Object.fromEntries(Object.entries(x).map(([k,v])=>{
    if((k==="asset"||k==="font")&&key!=="args"){
      if(typeof v!=="string"||!v.startsWith("$")||d.params[v.slice(1)]!==k)
        fail("tool_asset","Pass registered assets and fonts through typed parameters.",{node:d.id,observed:v});
    }
    return [k,bind(v,d,names,instance,k,depth+1)];
  }));
  if(typeof x!=="string")return x;
  let whole:unknown;
  const result=x.replace(token,(match,prefix:string,name:string)=>{
    if(prefix==="@"){
      if(!names.has(name))fail("tool_local","Unknown tool local.",{node:d.id,observed:name});
      return instance?scope(instance.id,name):name;
    }
    if(!Object.hasOwn(d.params,name))fail("tool_parameter","Unknown tool parameter.",{node:d.id,observed:name});
    const kind=d.params[name];
    if(match===x&&key!=="expression"){whole=structuredClone(instance?.args[name]);return match}
    const v=instance?.args[name];
    const scalar=numeric.some(t=>t===kind);
    if(key==="expression"){
      if(scalar)return "("+(v??0)+")";
      if(kind==="vec2"||kind==="vec3")return JSON.stringify(v??[0,0]);
      if(typeof v==="string"&&!/^\w+$/.test(v))fail("tool_parameter","Use simple identifiers in expressions.",{node:d.id,observed:v});
    }
    if(!scalar&&!refs.has(kind))fail("tool_parameter","Only numeric values and node IDs can be embedded.",{node:d.id,observed:name});
    return v===undefined?name:String(v);
  });
  if(key==="expression"&&!instance)parseExpression(result,d.id);
  return whole??result;
}

export function define(p:Project,raw:ObjectInput,expand:(x:ObjectInput)=>ObjectInput[]){
  const d=checked(definition,raw,"tool_invalid"),key=d.id+"@"+d.version;
  if(p.tools?.[key])fail("tool_pinned","Define a new version instead of overwriting a pinned one.",{node:key});
  const names=new Set<string>();
  let depth=1,count=0;
  for(const x of d.body){
    const local=checked(id,x.id,"tool_local");
    if(names.has(local))fail("duplicate_id","Duplicate local tool ID.",{node:key,observed:local});
    names.add(local);
    const type=x.type??(x.keys?"motion":undefined);
    const schema=nodeSchema.options.find(o=>o.shape.type.value===type);
    if(!schema||Object.keys(x).some(k=>!Object.hasOwn(schema.shape,k)))
      fail("tool_invalid","Tool bodies accept ordinary graph constructors and their declared inputs.",{node:key,observed:local});
    let width=Array.isArray(x.slots)?x.slots.length:0;
    if(type!=="use")for(const v of Object.values(x))if(v&&typeof v==="object"&&"each" in v){
      width=Math.max(width,Object.keys(v.each??{}).length);
    }
    if(width>128)fail("tool_limit","A tool constructor accepts at most 128 slots.",{node:key,observed:width,required:128});
    if(type==="use"){
      if(x.tool===key)fail("tool_cycle","Recursive tools are forbidden.",{node:key});
      const child=lookup(p,checked(z.string(),x.tool,"tool_invalid"));
      count+=child.count;depth=Math.max(depth,1+child.depth);
    }
    count+=1+(Array.isArray(x.slots)?0:width);
    if(depth>8||count>2048)fail("tool_limit","A tool permits eight levels and 2048 nodes.",{node:key,observed:{count,depth}});
  }
  // Canonical JSON sorts keys. Record each slot order before serializing.
  d.body=d.body.flatMap(x=>x.type==="use"?[x]:expand(x)) as typeof d.body;
  for(const x of d.body)bind(x,d,names);
  raw.body=d.body;
  const digest=hash(d);
  (p.tools??={})[key]={...d,digest,count,depth};
  return key;
}

export function checkArgs(p:Project,n:Instance,removed?:Set<string>){
  const d=lookup(p,n.tool),args=n.args,dependencies=new Set<string>();
  for(const name of new Set([...Object.keys(args),...Object.keys(d.params)])){
    const kind=d.params[name],x=args[name];
    const schema=Object.hasOwn(literals,kind)?literals[kind as keyof typeof literals]:id;
    if(!kind||!schema.safeParse(x).success)
      fail("tool_argument","Supply exactly the declared arguments.",{node:n.id,address:name,required:kind,observed:x});
    if(kind==="time")literal(x,p.format.fps);
    if(typeof x!=="string")continue;
    if(refs.has(kind)){
      dependencies.add(x);
      if(removed&&!removed.has(x)&&(!p.nodes[x]||kind!=="node"&&p.nodes[x].type!==kind))
        fail("tool_argument","The argument names the wrong kind of node.",{node:n.id,address:name,required:kind,observed:x});
    }
    if(kind==="asset"&&!p.assets[x]||kind==="font"&&!p.fonts[x])
      fail("tool_asset","Use a registered asset or font.",{node:n.id,address:name,observed:x});
  }
  return dependencies;
}

export function outputs(p:Project,n:Instance){
  const d=lookup(p,n.tool),names=new Set(d.body.map(v=>String(v.id)));
  const slots=new Map<string,{localID:string;slot:string}>();
  return d.body.map(template=>{
    const localID=String(template.id),name=scope(n.id,localID);
    const raw=bind(template,d,names,n) as ObjectInput;
    raw.id=name;
    // Generated slot references are local to the instance.
    if(raw.type==="collection"&&Array.isArray(raw.slots))for(const slot of raw.slots){
      if(slot.inherited&&slot.ref===scope(localID,slot.key)){
        slots.set(slot.ref,{localID,slot:slot.key});
        slot.ref=scope(n.id,slot.ref);
      }
    }
    const origin:Origin={author:"tool",instance:n.id,version:n.tool,digest:d.digest,localID,slot:null,...slots.get(localID)};
    return {name,raw,origin};
  });
}
