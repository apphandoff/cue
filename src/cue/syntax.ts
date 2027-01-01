import {fail,type SourceSpan} from "../errors.js";

export type Arg={name?:string;value:Expr;span:SourceSpan};
export type Expr={span:SourceSpan}&(
  | {kind:"number";raw:string;unit:string}
  | {kind:"literal";value:string|boolean}
  | {kind:"name";name:string}
  | {kind:"call";name:string;args:Arg[]}
  | {kind:"list";items:Expr[]}
  | {kind:"record";entries:Arg[]}
  | {kind:"select";base:Expr;key:string|number|[number,number]}
  | {kind:"binary";op:string;left:Expr;right:Expr}
  | {kind:"unary";op:string;value:Expr});
export type Binding={kind:"bind";name:string;value:Expr;span:SourceSpan};
export type Statement=Binding|{span:SourceSpan}&(
  | {kind:"change";path:Expr;value:Expr}
  | {kind:"couple";event:Expr;body:Binding[]}
  | {kind:"tool";name:string;version:number;params:Record<string,string>;body:Binding[]});

type Token={text:string;span:SourceSpan};
const identifier=/^[A-Za-z_]\w*$/;
const precedence=new Map([["+",1],["-",1],["*",2],["/",2]]);
function syntax(span:SourceSpan,message:string):never{fail("cue_syntax",message,{span})}
function checkDepth(span:SourceSpan,depth:number){
  if(depth>24)fail("expression_limit","Nesting exceeds 24.",{span,required:24});
}
// Postfix selectors and left-associative operators deepen an already-parsed
// subtree, independently of recursive descent's stack limit.
function checkTree(e:Expr,depth=1){
  checkDepth(e.span,depth);
  const child=(x:Expr)=>checkTree(x,depth+1);
  switch(e.kind){
    case "select":child(e.base);break;
    case "unary":child(e.value);break;
    case "binary":child(e.left);child(e.right);break;
    case "list":e.items.forEach(child);break;
    case "call":e.args.forEach(a=>child(a.value));break;
    case "record":e.entries.forEach(a=>child(a.value));break;
  }
}

// Keep offsets in the original string, including both halves of CRLF.
function tokenize(source:string){
  const tokens:Token[]=[];
  const lex=/[ \t\uFEFF]+|\r\n?|\n|[a-z_]\w*|(?:\d+(?:\.\d+)?|\.\d+)[a-z_0-9]*|"(?:[^"\\\r\n]|\\.)*"|#\w*|./iy;
  let line=1,start=0,bol=0;
  while(true){
    const span={start,end:start,line,column:start-bol+1};
    if(source.length>1048576||tokens.length>131072)
      fail("cue_limit","Cue source exceeds the request limit.",{span,required:{characters:1048576,tokens:131072}});
    if(start===source.length)return [...tokens,{text:"",span}];
    const text=lex.exec(source)?.[0]??syntax(span,"Unexpected character.");
    span.end=start=lex.lastIndex;
    if(/^[\r\n]/.test(text)){line++;bol=start;continue}
    if(!/^[ \t\uFEFF]/.test(text))tokens.push({text,span});
  }
}

class Parser {
  private readonly tokens:Token[];
  private index=0;
  private nesting=0;
  private nodes=0;
  private lineStart=0;
  constructor(source:string){this.tokens=tokenize(source)}
  private get next(){return this.tokens[this.index]}
  private get last(){return this.tokens[this.index-1]}
  // Delimiters in an expression allow line breaks. A tool or couple body
  // contains separate statements, so its outer braces do not increase nesting.
  private get sameLine(){return this.nesting||this.index===this.lineStart||this.next.span.line===this.last.span.line}
  private get text(){return this.sameLine?this.next.text:""}
  private span(first:Token){return {...first.span,end:this.last.span.end}}
  private take(text?:string){
    if(!this.text||text!==undefined&&this.text!==text)
      syntax(this.next.span,text?"Expected '"+text+"'.":"Expected a value.");
    return this.tokens[this.index++];
  }
  private eat(text:string){
    if(this.text!==text)return false;
    this.take();
    return true;
  }
  private name(){
    if(!identifier.test(this.text))syntax(this.next.span,"Expected a name.");
    return this.take().text;
  }
  private integer(min=0){
    const n=Number(this.text);
    if(!/^\d+$/.test(this.text)||!Number.isSafeInteger(n)||n<min)
      syntax(this.next.span,min?"Expected a positive version.":"Expected a nonnegative index.");
    this.take();
    return n;
  }
  private string():string{
    const {text,span}=this.take();
    try{return JSON.parse(text)}catch{syntax(span,"Invalid quoted string or escape.")}
  }
  private unique(names:Set<string>,name:string,span:SourceSpan,code="duplicate_argument"){
    if(names.has(name))fail(code,"Duplicate name '"+name+"'.",{span,observed:name});
    names.add(name);
  }
  private delimited<T>(open:string,close:string,read:()=>T){
    this.take(open);
    this.nesting++;
    const value=read();
    this.take(close);
    this.nesting--;
    return value;
  }
  private sequence<T>(open:string,close:string,read:()=>T){
    return this.delimited(open,close,()=>{
      const items:T[]=[];
      while(this.text!==close){
        items.push(read());
        if(!this.eat(","))break;
      }
      return items;
    });
  }
  private args(depth:number,record=false){
    const seen=new Set<string>();
    return this.sequence<Arg>(record?"{":"(",record?"}":")",()=>{
      const start=this.next;
      let name:string|undefined;
      if(record||this.tokens[this.index+1]?.text==="="){
        name=record&&this.text.startsWith('"')?this.string():this.name();
        this.unique(seen,name,start.span);
        this.take(record?":":"=");
      }else if(seen.size)syntax(start.span,"Positional arguments must precede named arguments.");
      const value=this.expression(depth+1);
      return {name,value,span:this.span(start)};
    });
  }
  private limit(depth:number){
    checkDepth(this.next.span,depth);
    if(++this.nodes>256)fail("expression_limit","More than 256 expression nodes.",{span:this.next.span,required:256});
  }
  private selectors(start:Token,base:Expr,depth:number){
    while(this.text==="."||this.text==="["){
      this.limit(++depth);
      const key=this.eat(".")?this.name():this.delimited<string|number|[number,number]>("[","]",()=>{
        if(this.text.startsWith('"'))return this.string();
        const first=this.integer();
        return this.eat(":")?[first,this.integer()]:first;
      });
      base={kind:"select",base,key,span:this.span(start)};
    }
    return base;
  }
  private primary(depth:number):Expr {
    const start=this.next,text=this.text;
    if(text==="+"||text==="-"){
      this.take();
      const value=this.expression(depth+1,2);
      return {kind:"unary",op:text,value,span:this.span(start)};
    }
    if(text==="["||text==="("){
      const items=this.sequence(text,text==="["?"]":")",()=>this.expression(depth+1));
      if(text==="("&&!items.length)syntax(this.span(start),"Empty grouped expression.");
      if(text==="("&&items.length===1)return {...items[0],span:this.span(start)};
      return {kind:"list",items,span:this.span(start)};
    }
    if(text==="{"){
      const entries=this.args(depth,true);
      return {kind:"record",entries,span:this.span(start)};
    }
    if(text.startsWith('"'))return {kind:"literal",value:this.string(),span:start.span};
    if(text==="true"||text==="false"||text.startsWith("#")){
      if(text.startsWith("#")&&!/^#[\da-f]{6}$/i.test(text))syntax(start.span,"Use an sRGB color such as #AC0015.");
      this.take();
      return {kind:"literal",value:text.startsWith("#")?text:text==="true",span:start.span};
    }
    const number=/^(\d+(?:\.\d+)?|\.\d+)(\w*)$/.exec(text);
    if(number){
      const [,raw,unit]=number;
      if(!/^(px|u|m|deg|s|ms|f)?$/.test(unit))
        fail("invalid_unit","Expected px, u, m, deg, s, ms or f.",{span:start.span,observed:unit});
      this.take();
      return {kind:"number",raw,unit,span:start.span};
    }
    const name=this.name();
    if(this.eat("@"))return {kind:"name",name:name+"@"+this.integer(1),span:this.span(start)};
    // Dotted constructor names and paths share a prefix. Only a following
    // argument list turns that prefix into a call.
    const saved=this.index,segments=[name];
    while(this.eat(".")){
      checkDepth(this.next.span,segments.length+1);
      segments.push(this.name());
    }
    if(this.text==="("){
      const args=this.args(depth);
      return {kind:"call",name:segments.join("."),args,span:this.span(start)};
    }
    this.index=saved;
    return {kind:"name",name,span:this.span(start)};
  }
  private expression(depth=1,min=0):Expr {
    if(depth===1)this.nodes=0;
    this.limit(depth);
    const start=this.next;
    let left=this.selectors(start,this.primary(depth),depth);
    while((precedence.get(this.text)??0)>min){
      this.limit(depth+1);
      const op=this.take().text,right=this.expression(depth+1,precedence.get(op));
      left={kind:"binary",op,left,right,span:this.span(start)};
    }
    if(depth===1)checkTree(left);
    return left;
  }
  private binding(scope:Set<string>):Binding{
    const start=this.next,name=this.name();
    this.unique(scope,name,start.span,"duplicate_id");
    this.take("=");
    const value=this.expression();
    return {kind:"bind",name,value,span:this.span(start)};
  }
  private boundary(close=""){
    if(this.next.text&&this.next.text!==close&&this.sameLine)
      syntax(this.next.span,"Separate statements with a newline.");
    this.lineStart=this.index;
  }
  private body(scope:Set<string>,coupled=false){
    this.take("{");
    this.lineStart=this.index;
    const body:Binding[]=[];
    while(this.next.text!=="}"){
      if(!this.next.text)syntax(this.next.span,"Expected '}'.");
      const binding=this.binding(scope);
      if(coupled&&(binding.value.kind!=="call"||binding.value.name!=="drive"))
        syntax(binding.value.span,"Use drive(...) inside couple.");
      body.push(binding);
      this.boundary("}");
    }
    this.take("}");
    return body;
  }
  private statement(scope:Set<string>):Statement{
    const start=this.next;
    if(this.text==="change"&&this.tokens[this.index+1]?.text===":"){
      this.take();this.take(":");
      this.nodes=0;
      const first=this.next;
      const path=this.selectors(first,{kind:"name",name:this.name(),span:first.span},1);
      this.take("=");
      const value=this.expression();
      return {kind:"change",path,value,span:this.span(start)};
    }
    if(this.text==="couple"&&this.tokens[this.index+1]?.text==="("){
      this.take();
      const event=this.delimited("(",")",()=>this.expression()),body=this.body(scope,true);
      return {kind:"couple",event,body,span:this.span(start)};
    }
    if(this.text==="add_tool"&&this.tokens[this.index+1]?.text!=="="){
      this.take();
      const head=this.next,name=this.name();
      this.take("@");
      const version=this.integer(1),locals=new Set<string>();
      this.unique(scope,name+"@"+version,head.span,"duplicate_id");
      const params=Object.fromEntries(this.sequence("(",")",()=>{
        const param=this.next,key=this.name();
        this.unique(locals,key,param.span);
        this.take(":");
        return [key,this.name()];
      }));
      const body=this.body(locals);
      return {kind:"tool",name,version,params,body,span:this.span(start)};
    }
    return this.binding(scope);
  }
  program(){
    const statements:Statement[]=[],scope=new Set<string>();
    while(this.next.text){
      statements.push(this.statement(scope));
      this.boundary();
    }
    return statements;
  }
  value(){
    const value=this.expression();
    if(this.next.text)syntax(this.next.span,"Unexpected trailing input.");
    return value;
  }
}

export function parse(source:string){return new Parser(source).program()}
export function parseValue(source:string){return new Parser(source).value()}
