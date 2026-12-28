/** Black-box acceptance client. Record exactly what a caller sent and received, outside the edit. */
import {spawnSync} from "node:child_process";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import {execute,type Request,type Reply,type Descriptor} from "../src/backend.js";

export const inputs:Record<string,Descriptor>=Object.fromEntries(Object.entries({
  desk:"(3).mp4",kitchen:"(2).MOV",park:"(4).mp4",studio:"(1).mov",roof:"(1).mp4",aerial:"(2).mp4"
}).map(([id,suffix])=>[id,{path:"_test/sample video to edit "+suffix}]));
export const display={fontPackage:"@fontsource/anton",weight:400,style:"normal" as const,subset:"latin"};
export function client(folder:string,project="edit"){
  const dir=path.join("_test","runs",folder);
  const root=path.join(dir,project),requests=path.join(dir,"requests");
  fs.mkdirSync(requests,{recursive:true});
  const file=(name:string)=>path.join(dir,name);
  function save(name:string,data:unknown){
    fs.writeFileSync(file(name),typeof data==="string"?data:JSON.stringify(data,null,2)+"\n","utf8");
    return file(name);
  }
  async function send(label:string,request:Request,expected=0,cli=false){
    const req=save("requests/"+label+".json",request),start=performance.now();
    let reply:Reply;
    if(cli){
      const r=spawnSync(process.execPath,["--import","tsx","src/cli.ts","--project",root,"--request",req],{encoding:"utf8",windowsHide:true,maxBuffer:32e6});
      if(r.error||!r.stdout)throw r.error??Error(r.stderr);
      reply=JSON.parse(r.stdout);
      assert.equal(r.status,reply.exitCode,r.stderr);
    }else{
      let stage="",stamp=0;
      reply=await execute(root,request,{onProgress:event=>{
        const now=Date.now();
        if(stage!==event.stage||now-stamp>6000){
          console.log(label,event.stage,event.completed,event.total??"");
          stage=event.stage;stamp=now;
        }
      }});
    }
    const ms=Math.round(performance.now()-start);
    console.log(label,reply.state,reply.rev,ms+"ms",reply.diagnostics.map(d=>d.code).join(","));
    save("requests/"+label+".reply.json",{...reply,ms});
    assert.equal(reply.exitCode,expected,JSON.stringify(reply.diagnostics));
    return {...reply,result:reply.result as Record<string,any>};
  }
  return {root,dir,file,save,send};
}
