import test from "node:test";
import assert from "node:assert/strict";
import {deflateSync} from "node:zlib";
import {Gpu} from "../src/renderer/browser.js";
import {chain,perspective,rotY,scale,translate} from "../src/renderer/mat.js";
import type {Draw,FramePlan,Layer} from "../src/renderer/plan.js";
import type {RGBA} from "../src/color.js";
import {srgbToLinear} from "../src/color.js";

test("optical Z crosses one card, preserves fractional hair and sorts translucent layers",async()=>{
  const gpu=await Gpu.open();
  const size:[number,number]=[64,32];
  const white:RGBA=[1,1,1,1],red:RGBA=[1,0,0,1],green:RGBA=[0,1,0,1];
  const quad=(fill:RGBA,z=1,yaw=0):Draw=>({
    op:"draw",id:"card",mesh:"rect",opacity:1,bounds:[0,0,1,1],paint:{top:fill,bottom:fill},
    matrix:chain(perspective(64,64,32,16),translate(0,0,z),rotY(yaw),translate(-.5,-.5))
  });
  const video:Draw={...quad(white),id:"video",matrix:scale(...size),paint:{top:white,bottom:white,image:"take"}};
  async function draw(layers:Layer[],band=.1,key="opaque",depth="flat"){
    const plan:FramePlan={index:0,design:size,size,background:[0,0,0,1],samples:[],subjects:[],
      exposures:[{time:[0,1],weight:1,size,layers:[{...video,split:{key,crossing:{layers,depth,band}}}]}]};
    const bytes=await gpu.draw(plan,"srgb");
    return (x:number,c=0)=>srgbToLinear(bytes[4*(16*64+x)+c]/255);
  }
  try{
    gpu.mesh("rect",{positions:new Float32Array([0,0,0,1,0,0,1,1,0,0,0,0,1,1,0,0,1,0]),normals:new Float32Array(18)});
    gpu.source({plane:{key:"take",format:"rgba",depth:8,size:[1,1],rotation:0},data:Buffer.from([0,0,0,255])});
    for(const [key,values] of [["flat",[1,1]],["ramp",[.5,1.5]]] as const)
      gpu.source({plane:{key,format:"depth",depth:32,size:[2,1],rotation:0,compression:"zlib"},
        data:deflateSync(new Float32Array(values))});
    for(const [key,value] of [["opaque",255],["hair",128],["clear",0]] as const)
      gpu.source({plane:{key,format:"alpha",depth:8,size:[1,1],rotation:0},data:Buffer.from([value])});

    const tilted=await draw([quad(white,1,-35)]);
    for(let x=12;x<50;x++){
      const z=1/(1-(x+.5-32)*Math.tan(35*Math.PI/180)/64);
      const t=Math.max(0,Math.min(1,(z-.9)/.2));
      assert(Math.abs(tilted(x)-(1-t*t*(3-2*t)))<.012,"wrong perspective depth at "+x);
    }
    assert.equal((await draw([quad(white)],0))(32),0,"person wins a hard tie");
    assert.equal((await draw([quad(white,1.2)],0,"clear"))(32),1);
    const mixed=await draw([quad(white,1.3),quad(white,1.2)],0,"hair");
    assert(Math.abs(mixed(32)-127/255)<.01,"apply the matte once");
    const overlap=await draw([quad(red),{...quad(green),opacity:.5}]);
    assert(Math.abs(overlap(32)-.25)<.01&&Math.abs(overlap(32,1)-.25)<.01);
    // Grade applies before gating. The ramp must be sampled at the cropped source UV.
    video.paint.uv=[.25,0,.5,1];
    const graded=await draw([{op:"stack",id:"grade",layers:[quad(red)],opacity:1,
      filters:[{op:"grade",exposure:-1,saturation:1,contrast:1}]}],.1,"opaque","ramp");
    assert.equal(graded(20),0);
    assert(Math.abs(graded(44)-.5)<.01);
    // At x=34, source u=.51953 gives Z=1.03906, not the uncropped 1.07813.
    const t=(.1-2.5/64)/.2;
    assert(Math.abs(graded(34)-.5*(1-t*t*(3-2*t)))<.01);
  } finally {await gpu.close()}
});
