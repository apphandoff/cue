import test from "node:test";
import assert from "node:assert/strict";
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
