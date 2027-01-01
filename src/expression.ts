import {fail} from "./errors.js";
import type {Numeric} from "./kinematics/curve.js";

type Term={op:string;args:Term[];start:number;name?:string;number?:number};
export type Program={root:Term;reads:string[]};
const arity=new Map(Object.entries({sin:1,cos:1,normalize:1,length:1,distance:2,cross:2,dot:2,
  sample:2,velocity:2,random:2,clamp:3,lerp:3,smoothstep:3,vec2:2,vec3:3,vec4:4}));
const variables=new Set(["t","p","p.x","p.y","p.z","i","n","key","pi"]);
const precedence=new Map([["+",1],["-",1],["*",2],["/",2],["%",2]]);
// Identifiers are graph addresses, never host property lookups. Parse each source once.
export function parseExpression(source:string,node:string):Program{
  const token=/\s*(?:(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|[a-z_]\w*(?:\.[a-z_]\w*|\[\d+\])*|[^\s])/iy;
  let at=0,count=0,samples=0;
  const reads=new Set<string>();
  function error(message:string,start=at,limit?:number):never{
    fail(limit?"expression_limit":"expression_invalid",message,{node,span:{start,end:start+1,line:1,column:start+1},required:limit});
  }
  function peek(){
    token.lastIndex=at;
    const text=token.exec(source)?.[0]??"";
    return text.trim();
  }
  function take(){
    const x=peek();
    if(!x)error("Expected a value.");
    at=token.lastIndex;
    return x;
  }
  function parse(depth:number,min=0):Term{
    if(depth>24)error("Nesting exceeds 24.",at,24);
    const start=at,x=take();
    if(++count>256)error("More than 256 expression nodes.",start,256);
    let term:Term;
    if(x==="("){
      term=parse(depth+1);
      if(take()!==")")error("Expected a closing parenthesis.");
    }else if(x==="-"||x==="+"){
      term={op:x==="-"?"neg":"pos",args:[parse(depth+1,3)],start};
    }else if(Number.isFinite(Number(x))){
      term={op:"number",number:Number(x),args:[],start};
    }else if(x==="["||peek()==="("){
      const close=x==="["?"]":")",args:Term[]=[];
      if(x!=="["){
        if(!arity.has(x))error("Unknown function "+x,start);
        take();
      }
      do{
        if(args.length)take();
        args.push(parse(depth+1));
      }while(peek()===",");
      if(take()!==close)error("Expected "+close);
      if(x==="["?args.length<2||args.length>4:arity.get(x)!==args.length)error("Wrong argument count for "+x,start);
      if(x==="sample"||x==="velocity"){
        if(!args[0].name||variables.has(args[0].name))error("Expected a graph path.",start);
        if(++samples>16)error("More than 16 property samples.",start,16);
      }
      term={op:x==="["||x.startsWith("vec")?"vector":x,args,start};
    }else if(/^[a-z_]/i.test(x)){
      if(!variables.has(x))reads.add(x);
      term={op:"read",name:x,args:[],start};
    }else error("Unexpected token "+x,start);
    while((precedence.get(peek())??0)>min){
      const op=take();
      if(++count>256)error("More than 256 expression nodes.",start,256);
      term={op,args:[term,parse(depth+1,precedence.get(op))],start};
    }
    return term;
  }
  const root=parse(1);
  if(peek())error("Unexpected trailing input.");
  function check(term:Term,d:number){
    if(d>24)error("Nesting exceeds 24.",term.start,24);
    for(const child of term.args)check(child,d+1);
  }
  check(root,1);
  return {root,reads:[...reads]};
}

function random(seed:number,x:number,key:string|number){
  let h=seed>>>0;
  for(const c of JSON.stringify([x,key]))h=Math.imul(h^c.charCodeAt(0),16777619);
  const state=(Math.imul(h,747796405)+2891336453)>>>0;
  const word=Math.imul((state>>>((state>>>28)+4))^state,277803737)>>>0;
  return ((word^(word>>>22))>>>0)/4294967296;
}

export interface Context {
  node:string;seed:number;t:number;i:number;n:number;key:string;
  position:()=>Numeric;
  read:(path:string,time?:number,velocity?:boolean)=>Numeric;
}
export function evaluate(program:Program,c:Context):Numeric{
  let ops=0,start=0;
  function error(message:string,limit=false):never{
    fail(limit?"expression_limit":"expression_value",message,{node:c.node,project:c.t,
      observed:{key:c.key,ops},span:{start,end:start+1,line:1,column:start+1},required:limit?2048:undefined});
  }
  function charge(n:number){
    if((ops+=n)>2048)error("More than 2048 scalar operations.",true);
  }
  const scalar=(v:Numeric)=>typeof v==="number"?v:error("Expected a scalar.");
  const vector=(v:Numeric)=>typeof v==="number"?error("Expected a vector."):v;
  function run(term:Term):Numeric{
    const v=compute(term);
    start=term.start;
    if(!(typeof v==="number"?Number.isFinite(v):v.every(Number.isFinite)))error("Non-finite expression result.");
    return v;
  }
  function compute({op,args,name,number,start:offset}:Term):Numeric{
    start=offset;
    if(op==="number")return number!;
    if(op==="read"){
      if(name==="p")return c.position();
      if(name!.startsWith("p."))return vector(c.position())["xyz".indexOf(name![2])]??error("Missing position component.");
      if(name==="key")error("Use a slot key as a random seed key.");
      if(name==="pi")return Math.PI;
      if(name==="t"||name==="i"||name==="n")return c[name];
      return c.read(name!);
    }
    if(op==="sample"||op==="velocity")return c.read(args[0].name!,scalar(run(args[1])),op==="velocity");
    if(op==="random"){
      const seed=scalar(run(args[0])),key=args[1].name==="key"?c.key:scalar(run(args[1]));
      charge(12);
      return random(c.seed,seed,key);
    }
    const values=args.map(run),[a,b]=values;
    start=offset;
    if(op==="vector")return values.map(scalar);
    const width=values.find(x=>typeof x!=="number")?.length;
    if(values.some(v=>typeof v!=="number"&&v.length!==width))error("Mismatched vector dimensions.");
    charge((width??1)*(op==="smoothstep"?9:op==="lerp"||op==="normalize"||op==="distance"?4:op==="cross"?3:2));
    if(op==="length"||op==="normalize"){
      const v=vector(a),l=Math.hypot(...v);
      if(op==="length")return l;
      if(l===0)error("Cannot normalize the zero vector.");
      return v.map(x=>x/l);
    }
    if(["distance","dot","cross"].includes(op)){
      const v=vector(a),w=vector(b);
      if(op==="distance")return Math.hypot(...v.map((x,i)=>x-w[i]));
      if(op==="dot")return v.reduce((s,x,i)=>s+x*w[i],0);
      if(width!==3)error("Cross requires 3-vectors.");
      return [0,1,2].map(i=>v[(i+1)%3]*w[(i+2)%3]-w[(i+1)%3]*v[(i+2)%3]);
    }
    function component(i:number){
      const [x,y,z]=values.map(v=>typeof v==="number"?v:v[i]);
      switch(op){
        case "neg":return -x;
        case "pos":return x;
        case "+":return x+y;
        case "-":return x-y;
        case "*":return x*y;
        case "/":return x/y;
        case "%":return x%y;
        case "sin":return Math.sin(x);
        case "cos":return Math.cos(x);
        case "clamp":return Math.max(y,Math.min(z,x));
        case "lerp":return x+(y-x)*z;
        case "smoothstep":{
          if(x>=y)error("Increasing smoothstep edges required.");
          const f=Math.max(0,Math.min(1,(z-x)/(y-x)));
          return f*f*(3-2*f);
        }
        default:return error("Unknown operation.");
      }
    }
    return width?Array.from({length:width},(_,i)=>component(i)):component(0);
  }
  return run(program.root);
}
