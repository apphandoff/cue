import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {stagePictures} from "../src/delivery/index.js";
import {scale} from "../src/renderer/mat.js";
import {Gpu} from "../src/renderer/browser.js";
import type {FramePlan} from "../src/renderer/plan.js";

test("GPU readback encodes straight RGB at fractional alpha and clears transparent pixels",async()=>{
  const gpu=await Gpu.open();
  const plan:FramePlan={index:0,design:[16,16],size:[16,16],background:[0,0,0,0],samples:[],subjects:[],
    exposures:[{time:[0,1],weight:1,size:[16,16],layers:[]}]};
  try {
    for(const transfer of ["srgb","bt709"] as const){
      // Nonzero hidden RGB must never escape, even with the output dither.
      const clear=await gpu.draw({...plan,background:[.1,.2,.3,0]},transfer);
      assert.equal(clear.length,16*16*4);
      assert(clear.every(v=>v===0));
      const half=await gpu.draw({...plan,background:[.09,.09,.09,.5]},transfer);
      const code=255*(transfer==="srgb"?1.055*.18**(1/2.4)-.055:1.099*.18**.45-.099);
      assert(half.every((v,i)=>Math.abs(v-(i%4===3?127.5:code))<1.1));
    }
  } finally {await gpu.close()}
});

test("queued YUV reads match FFmpeg BT.709, including unaligned chroma rows",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"cue-planar-")),gpu=await Gpu.open();
  try{
    gpu.mesh("quad",{positions:new Float32Array([0,0,0,1,0,0,1,1,0,0,0,0,1,1,0,0,1,0]),normals:new Float32Array(18)});
    for(const size of [[128,80],[130,78]] as [number,number][]){
      const data=Buffer.alloc(size[0]*size[1]*4);
      for(let i=0;i<data.length;i++)data[i]=i%4===3?255:(i*61)^(i>>7);
      gpu.source({plane:{key:"sample",size,format:"rgba",rotation:0,depth:8},data});
      const plan:FramePlan={index:0,design:size,size,background:[0,0,0,1],samples:[],subjects:[],
        exposures:[{time:[0,1],weight:1,size,layers:[
          {op:"draw",id:"pattern",mesh:"quad",opacity:1,bounds:[0,0,1,1],matrix:scale(...size),
            paint:{image:"sample",top:[1,1,1,1],bottom:[1,1,1,1]}}
        ]}]};
      const [rgba,packed,again]=await Promise.all([gpu.draw(plan,"bt709"),gpu.draw(plan,"yuv420p"),gpu.draw(plan,"yuv420p")]);
      gpu.release(["sample"],[]);
      async function* pictures(){yield rgba}
      await stagePictures({size,fps:[30,1],frames:1,pictures:pictures(),out:dir});
      assert.deepEqual(packed,again);
      const reference=readFileSync(join(dir,"00000000.yuv"));
      assert.equal(packed.length,reference.length);
      assert.equal(reference.findIndex((b,i)=>packed[i]!==b),-1);
    }
  }finally{await gpu.close();rmSync(dir,{recursive:true,force:true})}
});
