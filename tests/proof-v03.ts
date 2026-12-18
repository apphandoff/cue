// Run individual edits by name, or run the complete suite with npm run proof:v03.
import {shutdown} from "../src/tools.js";
import assert from "node:assert/strict";
import {results,deliver,shorts,cue,type Film} from "./proof-v03-kit.js";
import {aerial,isolation,outdoor,desk,twins,wide} from "./proof-v03-shorts.js";
import {montage} from "./proof-v03-montage.js";
import {editorial} from "./proof-v03-editorial.js";
import {stylized,reskin} from "./proof-v03-stylized.js";

const list:Record<string,()=>Film>={aerial,isolation,outdoor,desk,wide,montage,editorial,stylized};
const showcases:Record<string,number>={montage:1,editorial:2,stylized:3};
const selected=process.argv.slice(2).filter(k=>!k.startsWith("--"));
const all=["twins","desk","aerial","outdoor","isolation","wide",...Object.keys(showcases)];
const order=selected.length?selected:all;
const masters=new Set<number>(),proofs=new Set<number>();
try{
  for(const key of order){
    if(key==="twins"){await twins();continue;}
    if(!list[key])throw new Error("Unknown proof "+key);
    const f=list[key]();
    await f.build();
    for(const id of f.sources)(showcases[key]?masters:proofs).add(id);
    if(!process.argv.includes("--build")){
      await deliver(f,showcases[key]);
      if(key==="stylized")await reskin(f);
      if(key==="wide")await cue(f.project,"export_slices",{output_dir:shorts+"/panorama",prefix:"circuit",count:3,time_ms:970});
    }
  }
  const sequence=(n:number)=>Array.from({length:n},(_,i)=>i+1);
  if(Object.keys(showcases).every(k=>order.includes(k)))assert.deepEqual([...masters].sort((a,b)=>a-b),sequence(23));
  if(all.every(k=>order.includes(k))){
    assert.ok(sequence(19).every(i=>proofs.has(i)),"missing practice clip in Tier 1");
    if(!process.argv.includes("--build"))assert.equal(results.size,10);
  }
  if(process.argv.includes("--refresh")){
    const failed=[...results].filter(([,r])=>r.render_fps<30).map(([k,r])=>k+" "+r.render_fps+" fps");
    assert.equal(failed.length,0,"GPU speed floor missed by "+failed.join(", "));
  }
}finally{await shutdown();}
