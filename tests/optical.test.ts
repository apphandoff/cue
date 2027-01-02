import test from "node:test";
import assert from "node:assert/strict";
import {applyDirect,type GraphMutation} from "../src/direct.js";
import {Session} from "../src/evaluation.js";
import {newProject} from "../src/project.js";
import {validate} from "../src/validate.js";
import {Picture} from "../src/picture.js";
import {Gpu} from "../src/renderer/browser.js";
import {scale} from "../src/renderer/mat.js";
import type {Draw,FramePlan,Optics} from "../src/renderer/plan.js";
import {srgbToLinear} from "../src/color.js";

const eye={id:"eye",type:"camera",focal:100,position:[0,0,10]};
const box={id:"box",type:"shape",camera:"eye",geometry:"rect",z:110,size:[30,30],fill:"#808080"};
const lens={id:"lens",type:"depth_blur",camera:"eye",target:"box",focus:{object:"box"},gain:24,limit:16};
const lamp={id:"key",type:"world_light",camera:"eye",target:"box",pos:[0,0,10],space:"world",power:1,reach:100};
function stage(...add:NonNullable<GraphMutation["add"]>){
  const {project}=applyDirect(newProject({size:[128,64],range:["0s","1s"]}),{add:[eye,...add]});
  return new Session(".",project);
}
test("animated optical Z and world lamps share the current camera pose",()=>{
  const s=stage(box,lens,lamp,{id:"pull",target:"lens.focus",mode:"add",ease:"linear",
    keys:[{at:"0s",value:0},{at:"1s",value:20}]});
  const draw=new Picture(s).frame([1,2]).plan.exposures[0].layers[0];
  assert(draw.op==="draw");
  assert.equal(draw.optics?.lens?.focus,110);
  assert.deepEqual(draw.optics?.lights[0].pos,[0,0,0]);
  assert.throws(()=>validate(stage(box,{...box,id:"mark",until:"1f"},{...lens,focus:"mark"})),{code:"focus_missing"});
  assert.throws(()=>validate(stage(box,lamp,{...lamp,id:"bad",direction:[0,0,1]})),{code:"light_source"});
  assert.throws(()=>validate(stage(box,lens,{...lens,id:"other"})),{code:"lens_conflict"});
  const a=stage(box,lens),b=stage(box,lens,{id:"gain",target:"lens.gain",keys:[{at:"0f",value:0},{at:"5f",value:24}]});
  assert.equal(a.soundKey(a.p.format.range),b.soundKey(b.p.format.range));
});

test("stage lens projects a 24-sample footprint and illuminates the visible wall",async()=>{
  const g=await Gpu.open();
  async function draw(...nodes:NonNullable<GraphMutation["add"]>){
    const {meshes,plan}=new Picture(stage(...nodes)).frame([0,1]);
    for(const [id,m] of meshes)g.mesh(id,m);
    const rgba=await g.draw(plan,"srgb");
    g.release([],Array.from(meshes.keys()));
    return (x:number)=>rgba[(32*128+x)*4];
  }
  try{
    const sharp=await draw(box,lens);
    const blurred=await draw(box,{...lens,focus:150});
    assert.equal(sharp(48),0);
    assert.equal(blurred(36),0);
    assert(blurred(42)>0&&blurred(48)<128);
    const solid={...box,yaw:45,extrusion:40};
    const unlit=await draw(solid);
    // A 10 px aperture stays inside the 15 px half-width. Wider apertures
    // legitimately see around the face to side walls on oblique rays.
    const deep=await draw({...solid,yaw:0,extrusion:60},{...lens,gain:10});
    for(let x=0;x<128;x++)assert.equal(sharp(x),deep(x),"focus plane changed at "+x);
    const lit=await draw(solid,{...lamp,pos:undefined,direction:[1,0,-1]});
    assert(unlit(80)>16&&lit(80)>unlit(80)+10);
    assert.equal(lit(64),unlit(64));
  }finally{await g.close()}
});

test("depth discontinuities block color transport and the light law is scale invariant",async()=>{
  const gpu=await Gpu.open(),size:[number,number]=[512,64],N=size[0]*size[1];
  const source:Draw={op:"draw",id:"live",mesh:"quad",opacity:1,bounds:[0,0,1,1],matrix:scale(...size),
    paint:{top:[1,1,1,1],bottom:[1,1,1,1],image:"rgb"}};
  const plan:FramePlan={index:0,design:size,size,background:[0,0,0,1],samples:[],subjects:[],
    exposures:[{size,time:[0,1],weight:1,layers:[source]}]};
  const capture={extent:size,rays:[1,.125] as [number,number],z:"z"};
  const point={pos:[0,0,0],color:[1,1,1],reach:1,softness:.1,power:.3,shadows:"none" as const};
  async function draw(o?:Optics){
    source.optics=o;
    const rgb=await gpu.draw(plan,"srgb");
    return (x:number,c=0)=>rgb[4*(32*size[0]+x)+c];
  }
  try{
    gpu.mesh("quad",{positions:new Float32Array([0,0,0,1,0,0,1,1,0,0,0,0,1,1,0,0,1,0]),normals:new Float32Array(18)});
    const rgba=Buffer.alloc(N*4),depth=new Float32Array(N);
    for(let i=0;i<N;i++){
      const x=i%512;
      depth[i]=x<256?1:2;
      rgba[4*i+(x<256?0:2)]=x%4<2?255:100;
      rgba[4*i+3]=255;
    }
    const upload=()=>gpu.source({plane:{key:"z",format:"depth",depth:32,size,rotation:0},data:Buffer.from(depth.buffer)});
    const color=()=>gpu.source({plane:{key:"rgb",format:"rgba",depth:8,size,rotation:0},data:rgba});
    upload();color();
    const sharp=await draw();
    const near=await draw({lights:[],capture,lens:{focus:1,gain:32,limit:20}});
    for(let x=230;x<282;x++){
      assert.equal(near(x,x<256?2:0),0,"cross-surface leak at "+x);
      if(x<256)assert.equal(near(x),sharp(x));
      else assert(near(x,2)>100&&near(x,2)<255);
    }
    // With focus on the far plane, the red foreground must cover some
    // of the sharp blue background. Outside the disk it stays unchanged.
    const far=await draw({lights:[],capture,lens:{focus:2,gain:32,limit:20}});
    assert(far(251,2)>0&&far(261)>0);
    assert(far(261)>far(272));
    assert.equal(far(280),0);
    assert.equal(far(280,2),sharp(280,2));
    gpu.release(["rgb","z"],[]);
    depth.fill(1);upload();
    for(let i=0;i<N;i++)rgba.set([100,100,100,255],4*i);
    color();
    const A=await draw({lights:[point],capture});
    const value=srgbToLinear(A(256)/255),base=srgbToLinear(100/255);
    assert(Math.abs(value-base-.3/Math.PI)<.005);
    const B=await draw({lights:[point,point],capture});
    assert(Math.abs(srgbToLinear(B(256)/255)-base-.6/Math.PI)<.005);
    gpu.release(["z"],[]);depth.fill(2);upload();
    const C=await draw({lights:[{...point,reach:2,softness:.2}],capture});
    for(const x of [20,200,400])assert.equal(A(x),C(x));
    // A connected ramp intercepts the ray from x=220 toward the right.
    // The same receiver facing the open left edge has no observed blocker.
    gpu.release(["z"],[]);
    for(let i=0;i<N;i++)depth[i]=1-Math.max(0,Math.min(.5,(i%512-270)/200));
    upload();
    const directional={direction:[1,0,-.25],color:[1,1,1],reach:1,softness:.01,power:1};
    const direct=await draw({capture,lights:[{...directional,shadows:"none"}]});
    const shade=await draw({capture,lights:[{...directional,shadows:"visible"}]});
    const open=await draw({capture,lights:[{...directional,direction:[-1,0,-.25],shadows:"visible"}]});
    assert(shade(220)<direct(220)-10&&Math.abs(open(220)-direct(220))<=1);
  }finally{await gpu.close()}
});
