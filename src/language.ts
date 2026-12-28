import {decimal,type Rat} from "./clock.js";
import {fail,type SourceSpan} from "./errors.js";

export type Selector=string|number|[number,number];
export type Address=[owner:string,part:string|null,...fields:string[]];
export type Fields=Record<string,Expr>;
export interface Reference {ref:string;sel?:Selector[]}
export interface Call {call:string;args:Expr[];named:Fields}
export interface Key {id:string;dt:Expr;value:Expr}
export interface Quantity {q:Rat;unit:string}
export type Expr=number|string|boolean|Expr[]|Reference|Quantity|Call
  | {record:[string,Expr][]}|{tool:string}|{read:Address}|{many:Address[]}|{keys:Key[]}
  | {op:string;args:Expr[]}|{get:Expr;sel:Selector[]};
export interface Bind {kind:"bind";id:string;value:Expr;span:SourceSpan}
export interface Change {kind:"change";path:Reference;value:Expr;span:SourceSpan}
export interface Parameter {name:string;type:string;max?:number;default?:Expr}
export interface Definition {kind:"definition";id:string;params:Parameter[];body:Bind[];span:SourceSpan}
export type Statement=Bind|Change|Definition;
type Token={kind:"name"|"number"|"symbol"|"string"|"end";text:string;span:SourceSpan};

export function obj(x:unknown):x is Exclude<Expr,string|number|boolean|Expr[]>{
  return x!=null&&typeof x==="object"&&!Array.isArray(x);
}
export function identifier(name:string,span?:SourceSpan){
  if(!/^[A-Za-z_]\w*$/.test(name)||["__proto__","prototype","constructor","true","false","null"].includes(name))
    fail("invalid_name","Expected a Cue identifier.",{span,observed:name});
  return name;
}
const units=new Set(["f","ms","s","sample","samples","u","px","deg","m","em","mm","Hz","dB","rad","K"]);
const precedence:Record<string,number>={"==":1,"!=":1,"<":1,">":1,"<=":1,">=":1,"+":2,"-":2,"*":3,"/":3};
function tokenize(src:string):Token[]{
  const tokens:Token[]=[];
  const re=/[ \t\r]+|\/\/[^\n]*|\n|"(?:[^"\\\r\n]|\\.)*"|(?:\d*\.\d+|\d+)(?:[eE][+-]?\d+)?|[A-Za-z_]\w*|==|!=|<=|>=|[=.,:\[\](){}@+\-*\/<>]/gy;
  let line=1,column=1,i=0,start=0;
  while(i<src.length){
    re.lastIndex=i;
    const match=re.exec(src);
    if(!match)fail("syntax","Unexpected character.",{span:{start,end:start+Buffer.byteLength(src[i]),line,column},observed:src[i]});
    const text=match[0],end=start+Buffer.byteLength(text);
    if(!/^[ \t\r]|^\/\//.test(text)){
      const kind=text.startsWith('"')?"string":/^[\d]|\.\d/.test(text)?"number":/^[a-zA-Z_]/.test(text)?"name":"symbol";
      tokens.push({kind,text,span:{start,end,line,column}});
    }
    if(text==="\n"){line++;column=1}else column+=[...text].length;
    start=end;i=re.lastIndex;
    if(tokens.length>150000)fail("syntax_budget","Cue block exceeds the token budget.",{observed:tokens.length,required:150000});
  }
  tokens.push({kind:"end",text:"",span:{start,end:start,line,column}});
  return tokens;
}

class Parser {
  private tokens:Token[];
  private i=0;
  private grouping=0;
  private depth=0;
  constructor(src:string){this.tokens=tokenize(src)}
  private get token():Token{
    if(this.grouping)this.lines();
    return this.tokens[this.i];
  }
  private lines(){while(this.tokens[this.i].text==="\n")this.i++}
  private error(message:string):never{
    fail("syntax",message,{span:this.token.span,observed:this.token.text||"end of input"});
  }
  private match(s:string){if(this.token.text!==s)return false;this.i++;return true}
  private need(s:string){if(!this.match(s))this.error("Expected "+s+".")}
  private name(){
    const t=this.token;
    if(t.kind!=="name")this.error("Expected a name.");
    this.i++;return identifier(t.text,t.span);
  }
  private integer(){
    const t=this.token;
    if(t.kind!=="number"||!/^\d+$/.test(t.text)||!Number.isSafeInteger(+t.text))this.error("Expected a nonnegative integer.");
    this.i++;return +t.text;
  }
  private string(){
    const t=this.token;
    try{const value:string=JSON.parse(t.text);this.i++;return value}
    catch{this.error("Use double quoted strings with JSON escapes.")}
  }
  private list<T>(close:string,entry:()=>T):T[]{
    const values:T[]=[];this.grouping++;
    while(!this.match(close)){
      values.push(entry());
      if(this.match(close))break;
      this.need(",");
    }
    this.grouping--;return values;
  }
  private selectors():Selector[]{
    const sel:Selector[]=[];
    for(;;){
      if(this.match("."))sel.push(this.name());
      else if(this.match("[")){
        this.grouping++;
        if(this.token.kind==="string")sel.push(this.string());
        else{
          const a=this.integer();
          if(this.match(":"))sel.push([a,this.integer()]);else sel.push(a);
        }
        this.need("]");this.grouping--;
      }else return sel;
    }
  }
  private args(call:string):Call{
    const args:Expr[]=[],named:Fields={};
    this.list(")",()=>{
      if(this.token.kind==="name"&&this.tokens[this.i+1].text==="="){
        const name=this.name();this.need("=");
        if(Object.hasOwn(named,name))fail("duplicate_argument","Argument supplied twice.",{span:this.token.span,address:call+"."+name});
        named[name]=this.expression();
      }else{
        if(Object.keys(named).length)this.error("Positional values must come before named arguments.");
        args.push(this.expression());
      }
    });
    return {call,args,named};
  }
  private atom():Expr{
    const t=this.token;
    if(t.kind==="number"){
      this.i++;const q=decimal(t.text);
      const next=this.token;
      const unit=next.kind==="name"&&next.span.start===t.span.end?next.text:"";
      if(unit&&!units.has(unit))fail("unknown_unit","Unknown quantity unit.",{span:next.span,observed:unit});
      if(unit)this.i++;
      return {q,unit};
    }
    if(t.kind==="string")return this.string();
    if(this.match("-"))return {op:"neg",args:[this.expression(4)]};
    if(this.match("+"))return this.expression(4);
    if(this.match("["))return this.list("]",()=>this.expression());
    if(this.match("(")){
      this.grouping++;const a=this.expression();
      if(this.match(",")){const b=this.expression();this.need(")");this.grouping--;return [a,b]}
      this.need(")");this.grouping--;return a;
    }
    if(this.match("{")){
      const keys=new Set<string>();
      return {record:this.list("}",():[string,Expr]=>{
        const name=this.token.kind==="string"?this.string():this.name();
        if(keys.has(name))fail("duplicate_key","Duplicate record key.",{span:this.token.span,observed:name});
        if(!name||name.includes("/")||["__proto__","constructor","prototype"].includes(name))this.error("Invalid slot key.");
        keys.add(name);this.need(":");return [name,this.expression()];
      })};
    }
    if(this.match("true"))return true;
    if(this.match("false"))return false;
    if(t.kind==="name"){
      const ref=this.name();
      if(this.match("@"))return {tool:ref+"@"+this.integer()};
      const sel=this.selectors();
      if(this.match("(")){
        if(!sel.every(s=>typeof s==="string"))this.error("Invalid call name.");
        return this.args([ref,...sel].join("."));
      }
      return sel.length?{ref,sel}:{ref};
    }
    this.error("Expected an expression.");
  }
  expression(min=0):Expr{
    if(++this.depth>64)fail("expression_budget","Expression nesting exceeds 64 levels.",{span:this.token.span});
    let a=this.atom();
    const sel=this.selectors();
    if(sel.length)a={get:a,sel};
    for(;;){
      const op=this.token.text;
      if(!Object.hasOwn(precedence,op)||precedence[op]<min)break;
      this.i++;
      a={op,args:[a,this.expression(precedence[op]+1)]};
    }
    this.depth--;return a;
  }
  private span(start:SourceSpan){return {...start,end:this.tokens[this.i-1].span.end}}
  private coupled():Bind[]{
    this.need("(");const event=this.expression();this.need(")");
    if(!obj(event)||!("ref" in event))this.error("A coupling needs a named event.");
    this.need("{");
    return this.block(true,true).map(s=>{
      if(s.kind!=="bind"||!obj(s.value)||!("call" in s.value)||s.value.call!=="drive")
        fail("couple_driver","A coupling contains only named drive calls.",{span:s.span});
      const call=s.value, [target,keys,...tail]=call.args;
      const link=(x:Expr):Expr=>obj(x)&&"ref" in x&&["on_peak","on_release"].includes(x.ref)?
        {ref:event.ref,sel:[...(event.sel??[]),x.ref.slice(3)]}:x;
      const named={...call.named};
      const path=target??named.target??named.path,points=keys??named.keys;
      if(!path||!points||tail.length)fail("couple_driver","A drive needs a target and keys.",{span:s.span});
      delete named.keys;delete named.target;delete named.path;
      return {...s,value:mapExpr({call:"motion",args:[path,{ref:event.ref,sel:[...(event.sel??[]),"start"]},points],named},link)};
    });
  }
  private definition(start:SourceSpan):Definition{
    const name=this.name();this.need("@");
    const id=name+"@"+this.integer();
    this.need("(");
    const params=this.list(")",():Parameter=>{
      const name=this.name();this.need(":");let type=this.name(),max:number|undefined;
      if(type==="Map"){this.need("<");type="Map<"+this.name()+">";this.need(",");max=this.integer();this.need(">")}
      const fallback=this.match("=")?this.expression():undefined;
      return {name,type,max,default:fallback};
    });
    this.need("{");
    const body=this.block(true,false).map(s=>{
      if(s.kind!=="bind")fail("tool_statement","A tool can only declare local bindings.",{span:s.span});
      return s;
    });
    return {kind:"definition",id,params,body,span:this.span(start)};
  }
  block(inner=false,driver=false):Statement[]{
    const result:Statement[]=[];
    this.lines();
    while(this.token.kind!=="end"){
      if(inner&&this.match("}"))return result;
      const start=this.token.span;
      if(!driver&&this.match("couple"))result.push(...this.coupled());
      else if(!inner&&this.match("add_tool"))result.push(this.definition(start));
      else if(this.match("change")){
        if(inner)this.error("Changes are not permitted inside a definition.");
        this.need(":");const ref=this.name(),sel=this.selectors();this.need("=");
        result.push({kind:"change",path:{ref,sel},value:this.expression(),span:this.span(start)});
      }else{
        const id=this.name();this.need("=");
        result.push({kind:"bind",id,value:this.expression(),span:this.span(start)});
      }
      if(this.token.text!==""&&this.token.text!=="\n"&&(!inner||this.token.text!=="}"))this.error("Expected a newline between statements.");
      this.lines();
    }
    if(inner)this.error("Missing closing brace.");
    return result;
  }
  one(){
    this.lines();const x=this.expression();this.lines();
    if(this.token.kind!=="end")this.error("Expected one read-only expression.");
    return x;
  }
}
export function parse(src:string){return new Parser(src.replace(/^\uFEFF/,"")).block()}
export function expression(src:string){return new Parser(src).one()}
export function mapExpr(x:Expr,fn:(node:Expr)=>Expr):Expr{
  const rec=(v:Expr):Expr=>mapExpr(v,fn);
  if(Array.isArray(x))return fn(x.map(rec));
  if(!obj(x))return fn(x);
  if("call" in x)return fn({...x,args:x.args.map(rec),named:mapFields(x.named,rec)});
  if("record" in x)return fn({record:x.record.map(([k,v])=>[k,rec(v)])});
  if("keys" in x)return fn({keys:x.keys.map(k=>({...k,dt:rec(k.dt),value:rec(k.value)}))});
  if("op" in x)return fn({...x,args:x.args.map(rec)});
  if("get" in x)return fn({...x,get:rec(x.get)});
  return fn(x);
}
export const mapFields=(f:Fields,fn:(x:Expr,key:string)=>Expr):Fields=>Object.fromEntries(Object.entries(f).map(([k,x])=>[k,fn(x,k)]));
export const addrKey=(a:Address)=>JSON.stringify(a);
export const addressText=([id,part,...fields]:Address)=>[id,part,...fields].filter(x=>x!=null).join(".");
export const refText=(r:Reference)=>r.ref+(r.sel??[]).map(s=>typeof s==="string"?"."+s:"["+(Array.isArray(s)?s.join(":"):s)+"]").join("");
