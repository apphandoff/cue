// Short real-media capability checks. The four films have a separate cast.
import assert from "node:assert/strict";
import {desk,deliver,shorts,cue,type Film} from "./proof-v03-kit.js";
import {aerial,isolation,outdoor,desk as dialogue,twins,wide} from "./proof-v03-shorts.js";

const list:Record<string,()=>Film>={aerial,isolation,outdoor,desk:dialogue,wide};
const selected=process.argv.slice(2).filter(k=>!k.startsWith("--"));
const sources=new Set<number>();
await desk.open();
try{
  for(const key of selected.length?selected:["twins",...Object.keys(list)]){
    if(key==="twins"){await twins();continue;}
    const f=list[key]();
    await f.build();
    for(const id of f.sources)sources.add(id);
    if(process.argv.includes("--build"))continue;
    await deliver(f);
    if(key==="wide")await cue(f.project,"export_slices",{output_dir:shorts+"/panorama",prefix:"circuit",count:3,time_ms:970});
  }
  if(!selected.length)for(let i=1;i<=19;i++)assert(sources.has(i),"missing practice clip "+i);
}finally{await desk.close();}
