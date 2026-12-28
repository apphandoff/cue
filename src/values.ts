import {add,sub,div,mul,time,value,decimal,cmp,type Rat} from "./clock.js";
import {fail} from "./errors.js";
import {parseColor,srgbToLinear,type RGBA} from "./color.js";
import {type Expr,type Quantity,type Address,obj} from "./language.js";
import {type Box,type Outline,parsePath,pathLength,point,tangent} from "./ink/index.js";
import {random,noise,type Ease} from "./kinematics/index.js";

export interface Handle {handle:string;part?:string}
export interface Stamp {time:Rat;instant?:boolean}
export interface Coverage {coverage:Handle}
export interface Gradient {gradient:[RGBA,RGBA]}
export interface Picture {picture:string}
export interface Swatch {linear:RGBA}
export interface Dictionary {[key:string]:Datum}
export type Datum = boolean|number|string|Stamp|Handle|Coverage|Gradient|Picture|Swatch|Outline|Box|Datum[]|Dictionary|Ease;
export type Environment=Record<string,Datum>;
export const isRecord=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==="object"&&!Array.isArray(x);
export const stamp=(t:Rat,instant=false):Stamp=>({time:t,instant});
export const isTime=(x:unknown):x is Stamp=>isRecord(x)&&Array.isArray(x.time);
export const isHandle=(x:unknown):x is Handle=>isRecord(x)&&typeof x.handle==="string";
export const isOutline=(x:unknown):x is Outline=>isRecord(x)&&Array.isArray(x.contours);
export function num(x:unknown,name="value"):number{
  if(typeof x!=="number"||!Number.isFinite(x))fail("number_required","Expected a finite number for "+name+".",{observed:x});
  return x;
}
export function vec(x:unknown,n?:number):number[]{
  if(!Array.isArray(x)||(n!=null&&x.length!==n)||!x.length)fail("vector_required","Expected a numeric vector.",{observed:x,required:n});
  return x.map(v=>num(v));
}
export function str(x:unknown,field="value"):string{
  if(typeof x!=="string")fail("string_required","Expected a string for "+field+".",{observed:x});return x;
}
export function handle(x:unknown):Handle{
  if(!isHandle(x))fail("reference_required","Expected an object reference.",{observed:x});return x;
}
export function seconds(x:unknown):Rat{
  if(!isTime(x))fail("time_required","Expected an exact time quantity.",{observed:x,repair:"Supply a duration in f, ms or s."});return x.time;
}
export const nonnegative=(x:number,property:string)=>{
  if(x<0||!Number.isFinite(x))fail("property_range","Expected a nonnegative value.",{address:property,observed:x});
  return x;
};
export const positive=(x:number,property:string)=>{
  if(x<=0||!Number.isFinite(x))fail("property_range","Expected a positive value.",{address:property,observed:x});
  return x;
};
export function linear(x:unknown):RGBA{
  if(isRecord(x)&&Array.isArray(x.linear))return vec(x.linear,4) as RGBA;
  try {
    const [r,g,b,a]=parseColor(str(x));
    if([r,g,b,a].some(c=>!Number.isFinite(c)||c<0||c>1))throw Error();
    return [srgbToLinear(r),srgbToLinear(g),srgbToLinear(b),a];
  }catch{fail("color_invalid","Expected a valid sRGB swatch.",{observed:x,repair:"Use #RRGGBB or #RRGGBBAA."})}
}
export function axis(x:Datum,key:string):Datum {
  if(Array.isArray(x)&&["x","y","z","w"].includes(key)){
    const i=["x","y","z","w"].indexOf(key);
    if(i>=x.length)fail("component_invalid","The vector has no "+key+" component.",{observed:x});
    return x[i];
  }
  if(typeof x==="number"&&["x","y","z"].includes(key))return x;
  if(isRecord(x)&&Object.hasOwn(x,key))return (x as Dictionary)[key];
  if(Array.isArray(x)&&/^\d+$/.test(key)&&Number(key)<x.length)return x[Number(key)];
  fail("output_missing","This value has no readable "+key+".",{observed:key});
}
export function literalValue(x:Quantity,fps:Rat):Datum{
  if(["s","ms","f","samples","sample"].includes(x.unit))return stamp(time(x.q,x.unit,fps));
  return num(value(x.q))*(x.unit==="rad"?180/Math.PI:1);
}
const compare=(op:string,a:number,b:number)=>{
  if(op==="<")return a<b;
  if(op===">")return a>b;
  if(op==="<=")return a<=b;
  if(op===">=")return a>=b;
  if(op==="==")return a===b;
  if(op==="!=")return a!==b;
};
export function binary(op:string,a:Datum,b:Datum):Datum{
  if(isTime(a)||isTime(b)){
    if(isTime(a)&&isTime(b)){
      const c=compare(op,cmp(a.time,b.time),0);if(c!=null)return c;
      if(op==="+"){
        if(a.instant&&b.instant)fail("instant_sum","Two project instants cannot be added.");
        return stamp(add(a.time,b.time),a.instant||b.instant);
      }
      if(op==="-")return stamp(sub(a.time,b.time),a.instant&&!b.instant);
      if(op==="/")return value(div(a.time,b.time));
    }else if(isTime(a)&&typeof b==="number"&&(op==="*"||op==="/"))
      return stamp((op==="*"?mul:div)(a.time,decimal(String(b))),a.instant);
    else if(isTime(b)&&op==="*"&&typeof a==="number")return stamp(mul(b.time,decimal(String(a))),b.instant);
    fail("time_arithmetic","Incompatible operands in time expression.",{observed:[a,op,b]});
  }
  if(Array.isArray(a)||Array.isArray(b)){
    if(Array.isArray(a)&&Array.isArray(b)&&a.length!==b.length)fail("basis_mismatch","Different vector dimensions.");
    const n=Array.isArray(a)?a.length:(b as Datum[]).length;
    return Array.from({length:n},(_,i)=>binary(op,Array.isArray(a)?a[i]:a,Array.isArray(b)?b[i]:b));
  }
  if(op==="==")return a===b;
  if(op==="!=")return a!==b;
  const x=num(a),y=num(b);
  const c=compare(op,x,y);if(c!==undefined)return c;
  if(op==="/"&&!y)fail("division_by_zero","Cannot divide by zero.");
  if(!["-","+","/","*"].includes(op))fail("operator","Unknown operator.",{observed:op});
  return num(op==="+"?x+y:op==="-"?x-y:op==="*"?x*y:x/y);
}
/** Keep dimensionless arithmetic exact when scaling a clock by a literal expression. */
export function exactScalar(x:Expr):Rat|undefined{
  if(typeof x==="number")return decimal(String(x));
  if(!obj(x))return;
  if("q" in x&&!x.unit)return x.q;
  if("op" in x){
    const a=exactScalar(x.args[0]);if(!a)return;
    if(x.op==="neg")return mul(a,[-1,1]);
    const b=exactScalar(x.args[1]);if(!b)return;
    if(x.op==="+")return add(a,b);
    if(x.op==="-")return sub(a,b);
    if(x.op==="*")return mul(a,b);
    if(x.op==="/")return div(a,b);
  }
}
export function arithmetic(op:string,args:Expr[],evalArg:(e:Expr)=>Datum):Datum{
  const a=evalArg(args[0]);
  if(op==="neg")return binary("*",-1,a);
  const b=evalArg(args[1]);
  if(isTime(a)&&(op==="*"||op==="/")){
    const r=exactScalar(args[1]);if(r)return stamp((op==="*"?mul:div)(a.time,r),a.instant);
  }
  if(isTime(b)&&op==="*"){
    const r=exactScalar(args[0]);if(r)return stamp(mul(b.time,r),b.instant);
  }
  return binary(op,a,b);
}
export function builtin(call:string,args:Datum[],seed:number):Datum{
  const [a,b,c]=args;
  switch(call){
    case "path":return parsePath(str(a));
    case "gradient":return {gradient:[linear(a),linear(b)]};
    case "picture":return {picture:handle(a).handle};
    case "point":case "tangent":
      if(!isOutline(a))fail("path_required","Supply an outline.");
      return (call==="point"?point:tangent)(a,num(b));
    case "distance":return Math.hypot(...vec(binary("-",a,b)));
    case "length":return isOutline(a)?pathLength(a):Math.hypot(...vec(a));
    case "overlap":{
      const x=a as Box,y=b as Box;
      return num(Math.max(0,Math.min(x.right,y.right)-Math.max(x.left,y.left))*Math.max(0,Math.min(x.bottom,y.bottom)-Math.max(x.top,y.top)));
    }
    case "bezier":case "hermite":case "spring":return {call,args:args.map(v=>Array.isArray(v)?vec(v):num(v))};
    case "dot":return vec(binary("*",a,b)).reduce((x,y)=>x+y,0);
    case "cross":{
      const [x,y,z]=vec(a,3),[l,m,n]=vec(b,3);return [y*n-z*m,z*l-x*n,x*m-y*l];
    }
    case "normalize":return binary("/",a,positive(Math.hypot(...vec(a)),"vector length"));
    case "lerp":return binary("+",a,binary("*",binary("-",b,a),num(c)));
    case "clamp":return Math.min(num(c),Math.max(num(b),num(a)));
    case "smoothstep":{
      const x=Math.min(1,Math.max(0,(num(c)-num(a))/positive(num(b)-num(a),"smoothstep width")));
      return x*x*(3-2*x);
    }
    case "sin":return Math.sin(num(a));
    case "cos":return Math.cos(num(a));
    case "radians":return num(a)*Math.PI/180;
    case "degrees":return num(a)*180/Math.PI;
    case "abs":return Math.abs(num(a));
    case "min":case "max":return args.reduce((x,y)=>binary(call==="min"?"<":">",x,y)?x:y);
    case "floor":return Math.floor(num(a));
    case "vec2":case "vec3":return vec(args);
    case "random":return random(seed,num(a),String(b));
    case "noise":return noise(seed,num(a),args.length===3?String(b):"",Array.isArray(c??b)?vec(c??b):num(c??b));
    default:fail("unknown_expression","Unknown expression.",{observed:call});
  }
}
