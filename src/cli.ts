import fs from "node:fs";
import {extname} from "node:path";
import {renderCli} from "./renderer/lease.js";
import {parseArgs} from "node:util";
import type {Reply,Request,ExecuteOptions} from "./backend.js";
import {CueError,fail} from "./errors.js";

function input(file:string,base?:number,cue=false):Request {
  const source=fs.readFileSync(file==="-"?0:file,"utf8").replace(/^\uFEFF/,"");
  if(cue||/\.cue$/i.test(file)||file==="-"&&base!==undefined&&!/^\s*[\[{]/.test(source))
    return {op:"apply",source,base};
  return JSON.parse(source);
}
function pair(value:string,sep:string):[string,string] {
  const fields=value.split(sep);
  if(fields.length!==2||fields.some(x=>!x))fail("cli_invalid","Expected two values separated by "+sep+".",{observed:value});
  return [fields[0],fields[1]];
}
function revision(raw?:string){
  if(raw===undefined)return;
  if(!/^\d+$/.test(raw))fail("cli_invalid","Revisions are nonnegative integers.",{observed:raw});
  return Number(raw);
}
function command(raw:string[]){
  const {values:v,positionals:args}=parseArgs({args:raw,allowPositionals:true,options:{
    project:{type:"string"},request:{type:"string"},quiet:{type:"boolean"},base:{type:"string"},rev:{type:"string"},
    at:{type:"string"},range:{type:"string"},size:{type:"string"},fps:{type:"string"},asset:{type:"string",multiple:true},
    "allow-speech":{type:"boolean"},language:{type:"string"},cache:{type:"string"},lossless:{type:"boolean"},verify:{type:"boolean"}
  }});
  const commands:Record<string,string[]>={
    create:["asset","range","size","fps"],apply:["base"],prepare:["base","range","language","allow-speech"],
    inspect:["at","rev"],measure:["at","rev"],explain:["at","rev"],render:["rev","range","at","size","cache","lossless","verify"]
  };
  const verb=!v.project&&!v.request&&Object.hasOwn(commands,args[0])?args.shift():undefined;
  const dir=v.project??args.shift();
  if(!dir)fail("project_required","Pass a project directory after the command or use --project.");
  const allowed=verb?commands[verb]:["project","request","base"];
  for(const k of Object.keys(v))if(k!=="quiet"&&!allowed.includes(k))
    fail("cli_invalid","Unexpected option --"+k+".",{required:allowed});
  const [arg,...rest]=args,base=revision(v.base),rev=revision(v.rev),at=v.at;
  if(verb!=="prepare"&&(rest.length||arg&&(verb==="create"||v.request)))fail("cli_invalid","Unexpected positional arguments.",{observed:args});
  const range=v.range!==undefined?pair(v.range,","):undefined;
  const size=v.size!==undefined?pair(v.size,"x").map(Number) as [number,number]:undefined;
  const request=():Request=>{
    switch(verb){
      case "create":{
        const fps=v.fps!==undefined?pair(v.fps.includes("/")?v.fps:v.fps+"/1","/").map(Number) as [number,number]:undefined;
        const assets:NonNullable<Request["assets"]>={};
        for(const entry of v.asset??[]){
          const i=entry.indexOf("="),name=entry.slice(0,i),path=entry.slice(i+1);
          if(i<1||!path||name in assets)fail("cli_invalid","Register each asset once with --asset name=path.",{observed:entry});
          assets[name]={path};
        }
        return {op:verb,format:{range,size,fps},assets};
      }
      case "apply":return input(arg??"-",base,true);
      case "prepare":return {op:verb,base,targets:args,range,language:v.language,allowRemote:v["allow-speech"]?["speech"]:undefined};
      case "inspect":return {op:verb,id:arg,at,rev};
      case "measure":case "explain":
        if(!arg)fail("cli_invalid",verb==="measure"?"Supply a Cue expression.":"Supply a property path and --at.");
        return verb==="measure"?{op:verb,expression:arg,at,rev}:{op:verb,path:arg,at,rev};
      case "render":{
        if(!arg)fail("cli_invalid","Supply an output path ending in .mp4, .wav or .png.");
        const kind=extname(arg).slice(1).toLowerCase() as Request["kind"];
        return {op:verb,kind,rev,out:arg,...size&&{size},...range&&{range},...at&&{at},...v.lossless&&{lossless:true},...v.verify&&{verify:true},...v.cache&&{cache:v.cache as Request["cache"]}};
      }
      default:return input(v.request??arg??"-",base);
    }
  };
  return {dir,request:request(),quiet:v.quiet};
}

const controller=new AbortController();
process.on("SIGINT",()=>controller.abort());
process.on("SIGTERM",()=>controller.abort());
let reply:Reply;
try{
  const {dir,request,quiet}=command(process.argv.slice(2));
  const last=new Map<string,number>();
  const options:ExecuteOptions={signal:controller.signal,onProgress:e=>{
    const now=Date.now();
    if(!quiet&&(now-(last.get(e.stage)??0)>1000||e.completed===e.total)){
      process.stderr.write(JSON.stringify(e)+"\n");last.set(e.stage,now);
    }
  }};
  reply=request.op==="render"&&request.kind!=="wav"?await renderCli(dir,request,options):
    await (await import("./backend.js")).execute(dir,request,options);
}catch(error){
  if(error instanceof TypeError&&String((error as NodeJS.ErrnoException).code).startsWith("ERR_PARSE_ARGS_"))
    error=new CueError({code:"cli_invalid",severity:"error",message:error.message});
  reply=(await import("./backend.js")).rejected("request",null,error);
}
process.stdout.write(JSON.stringify(reply)+"\n");
process.exitCode=reply.exitCode;
