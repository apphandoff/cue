import assert from "node:assert/strict";
import test from "node:test";
import {deflateSync} from "node:zlib";
import {applyDirect} from "../src/direct.js";
import {newProject} from "../src/project.js";
import {Session} from "../src/evaluation.js";
import {Picture} from "../src/picture.js";
import {Gpu} from "../src/renderer/browser.js";
import {scale,chain,perspective,translate} from "../src/renderer/mat.js";
import type {Draw,FramePlan} from "../src/renderer/plan.js";
import {srgbToLinear,type RGBA} from "../src/color.js";

test("perspective crossing keeps each band through a translucent overlap",async()=>{
  const gpu=await Gpu.open(),size:[number,number]=[64,32];
  const white:RGBA=[1,1,1,1],red:RGBA=[1,0,0,1],green:RGBA=[0,1,0,1];
  const quad=(id:string,c:RGBA,z:number,band:number,opacity=1):Draw=>({
    op:"draw",id,mesh:"rect",bounds:[0,0,1,1],opacity,band,paint:{top:c,bottom:c},
    matrix:chain(perspective(64,64,32,16),translate(0,0,z),translate(-.5,-.5))
  });
  const layers=[quad("far",red,1.05,.1),quad("near",green,1.04,.2,.5)];
  const source:Draw={...quad("host",white,1,0),matrix:scale(...size),paint:{top:white,bottom:white,image:"live"},
    split:{key:"person",crossing:{layers,depth:"depth",band:.1}}};
  const plan:FramePlan={index:0,design:size,size,background:[0,0,0,1],samples:[],subjects:[],
    exposures:[{time:[0,1],weight:1,size,layers:[source]}]};
  try{
    gpu.mesh("rect",{positions:new Float32Array([0,0,0,1,0,0,1,1,0,0,0,0,1,1,0,0,1,0]),normals:new Float32Array(18)});
    gpu.source({plane:{key:"live",format:"rgba",depth:8,size:[1,1],rotation:0},data:Buffer.from([0,0,0,255])});
    gpu.source({plane:{key:"depth",format:"depth",depth:32,size:[1,1],rotation:0,compression:"zlib"},data:deflateSync(new Float32Array([1]))});
    gpu.source({plane:{key:"person",format:"alpha",depth:8,size:[1,1],rotation:0},data:Buffer.from([255])});
    const pixels=await gpu.draw(plan,"srgb");
    const [r,g]=[0,1].map(c=>srgbToLinear(pixels[(16*64+32)*4+c]/255));
    const visible=(x:number)=>1-x*x*(3-2*x);
    assert(Math.abs(r-.5*visible(.75))<.01&&Math.abs(g-.5*visible(.6))<.01);
  }finally{await gpu.close()}
});

test("local gradient, linear dissolve, projected expansion, erosion and tint ignore mask paint opacity",async()=>{
  const gpu=await Gpu.open();
  const rect={type:"shape",geometry:"rect",size:[64,32]};
  async function draw(at:number,options?:Record<string,unknown>){
    const {project}=applyDirect(newProject({size:[64,32],range:["0f","30f"]}),{add:[
      {...rect,id:"a",fill:options?{gradient:["#ff0000","#00ff00"]}:"#ff0000"},
      {...rect,id:"b",fill:"#0000ff"},
      {...rect,id:"mask",size:[8,8],scale:2,opacity:0},
      {type:"transition",id:"cut",a:"a",b:"b",at:"5f",until:"15f",...options}
    ]});
    const {plan,meshes}=new Picture(new Session(".",project)).frame([at,30]);
    for(const [key,data] of meshes)gpu.mesh(key,data);
    const bytes=await gpu.draw(plan,"srgb");
    gpu.release([],Array.from(meshes.keys()));
    return (x:number,y=16,c=0)=>srgbToLinear(bytes[4*(y*64+x)+c]/255);
  }
  try{
    assert.equal((await draw(4))(32),1);
    const mid=await draw(10);
    assert(Math.abs(mid(32)-.5)<.01&&Math.abs(mid(32,16,2)-.5)<.01);
    assert.equal((await draw(15))(32,16,2),1);
    const wide=await draw(10,{keep:"mask.coverage",expand:3,tint:"#ffffff",mix:.25});
    assert(Math.abs(wide(21,16,2)-.25)<.01);
    assert.equal(wide(20,16,2),1);
    const green=.25+.75*23.5/32;
    assert(Math.abs(wide(32,8)-green)<.01&&Math.abs(wide(32,23,1)-green)<.01);
    const thin=await draw(10,{keep:"mask.coverage",expand:-3});
    assert.equal(thin(26,16,2),1);
    assert.equal(thin(27,16,2),0);
  }finally{await gpu.close()}
});
