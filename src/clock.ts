import {fail} from "./errors.js";

type Limb = number | string;
/** Reduced seconds, FPS, ratios and rates. JSON uses decimal strings only beyond 53 bits. */
export type Rat = [Limb,Limb];
export type Range = [Rat,Rat];
export const ZERO:Rat=[0,1], ONE:Rat=[1,1];
function limb(n:bigint):Limb { return Number.isSafeInteger(Number(n)) ? Number(n) : n.toString() }
function gcd(a:bigint,b:bigint) {while(b){const tmp=b;b=a%b;a=tmp}return a<0n?-a:a}
export function rat(num:Limb|bigint,den:Limb|bigint=1):Rat {
  if([num,den].some(x=>typeof x==="number"?!Number.isSafeInteger(x):typeof x==="string"&&!/^-?\d{1,128}$/.test(x)))
    fail("invalid_rational","Use integer limbs, with large integers as decimal strings.",{observed:[String(num),String(den)]});
  let n=BigInt(num),d=BigInt(den);
  if(!d)fail("division_by_zero","A denominator cannot be zero.");
  if(d<0n){n=-n;d=-d}
  const g=gcd(n,d);
  return [limb(n/g),limb(d/g)];
}
export function decimal(raw:string):Rat {
  const m=/^([+-]?)(\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if(!m||(!m[2]&&!m[3])||raw.length>128||Math.abs(Number(m[4]||0))>128)
    fail("invalid_number","Expected a finite decimal literal.",{observed:raw});
  const frac=m[3]||"",power=Number(m[4]||0)-frac.length;
  const n=BigInt(m[1]+(m[2]||"0")+frac);
  return power>0 ? rat(n*10n**BigInt(power)) : rat(n,10n**BigInt(-power));
}
export function add(a:Rat,b:Rat):Rat {return rat(BigInt(a[0])*BigInt(b[1])+BigInt(b[0])*BigInt(a[1]),BigInt(a[1])*BigInt(b[1]))}
export function sub(a:Rat,b:Rat):Rat {return rat(BigInt(a[0])*BigInt(b[1])-BigInt(b[0])*BigInt(a[1]),BigInt(a[1])*BigInt(b[1]))}
export function mul(a:Rat,b:Rat):Rat {return rat(BigInt(a[0])*BigInt(b[0]),BigInt(a[1])*BigInt(b[1]))}
export function div(a:Rat,b:Rat):Rat {return rat(BigInt(a[0])*BigInt(b[1]),BigInt(a[1])*BigInt(b[0]))}
export function cmp(a:Rat,b:Rat){const x=BigInt(a[0])*BigInt(b[1])-BigInt(a[1])*BigInt(b[0]);return x<0n?-1:x>0n?1:0}
export function min(a:Rat,b:Rat){return cmp(a,b)<0?a:b}
export function max(a:Rat,b:Rat){return cmp(a,b)>0?a:b}
export function value(a:Rat){return Number(a[0])/Number(a[1])}
export function contains([a,b]:Range,t:Rat){return cmp(t,a)>=0&&cmp(t,b)<0}
export function ceil(a:Rat){
  const n=BigInt(a[0]),d=BigInt(a[1]),v=Number(n/d+(n%d>0n?1n:0n));
  if(!Number.isSafeInteger(v))fail("time_overflow","Sample index exceeds the exact device clock.");
  return v;
}
export function tick(t:Rat,hz:Rat=[48000,1]){return ceil(mul(t,hz))}
export function frame(n:number,fps:Rat){return div(rat(n),fps)}
export function time(q:Rat,unit:string,fps:Rat):Rat {
  switch(unit){
    case "s":return q;
    case "ms":return div(q,[1000,1]);
    case "f":return div(q,fps);
    case "samples":case "sample":return div(q,[48000,1]);
    default:fail("unit_mismatch","Expected seconds, milliseconds, frames or samples.",{observed:unit});
  }
}
export function literal(t:unknown,fps:Rat):Rat{
  if(Array.isArray(t)&&t.length===2)return rat(t[0],t[1]);
  const fraction=typeof t==="string"&&/^([+-]?\d+)\/(\d+)s$/.exec(t);
  if(fraction)return rat(fraction[1].replace(/^\+/,""),fraction[2]);
  const m=typeof t==="string"&&/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(s|ms|f|samples?)$/.exec(t.trim());
  if(!m)fail("invalid_time","Use a time with units or an exact pair of integers.",{observed:t});
  return time(decimal(m[1]),m[2],fps);
}
export function intersect(a:Range,b:Range):Range|undefined{
  const lo=max(a[0],b[0]),hi=min(a[1],b[1]);
  return cmp(lo,hi)<0?[lo,hi]:undefined;
}
