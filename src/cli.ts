import fs from "node:fs";
import {parseArgs} from "node:util";
import {execute,rejected,type Reply,type Request} from "./backend.js";
import {fail} from "./errors.js";

const controller=new AbortController();
process.on("SIGINT",()=>controller.abort());
process.on("SIGTERM",()=>controller.abort());
let reply:Reply;
try{
  // Some PowerShell npm.ps1 wrappers consume the option names and forward only their values.
  const raw=process.argv.slice(2);
  const args=raw.length===2&&!raw[0].startsWith("-")&&(!raw[1].startsWith("-")||raw[1]==="-")?
    ["--project",raw[0],"--request",raw[1]]:raw.length===1&&raw[0]==="-"?["--request","-"]:raw;
  const {values}=parseArgs({args,options:{base:{type:"string"},project:{type:"string"},request:{type:"string",default:"-"},quiet:{type:"boolean"}}});
  const text=values.request==="-"?fs.readFileSync(0,"utf8"):fs.readFileSync(values.request!,"utf8");
  const source=text.replace(/^\uFEFF/,"");
  const request:Request=values.request?.toLowerCase().endsWith(".cue")
    ?{op:"apply",source,base:values.base===undefined?undefined:Number(values.base)}
    :JSON.parse(source);
  if(!values.project)fail("project_required","Pass --project with a Cue project directory.");
  let last=0,stage="";
  reply=await execute(values.project??".",request,{signal:controller.signal,onProgress:e=>{
    const now=Date.now();
    if(!values.quiet&&(now-last>1000||stage!==e.stage||e.completed===e.total)){
      process.stderr.write(JSON.stringify(e)+"\n");last=now;stage=e.stage;
    }
  }});
}catch(error){reply=rejected("request",null,error)}
process.stdout.write(JSON.stringify(reply)+"\n");
process.exitCode=reply.exitCode;
