import assert from "node:assert/strict";
import test from "node:test";
import {box} from "../src/ink/index.js";
import {pinnedPlane} from "../src/geometry.js";
import {nodeSchema} from "../src/graph.js";
import {chain,ident,inv3,plane,point4,project,projective,scale,translate} from "../src/renderer/mat.js";

test("a pin maps the ink box homogeneously through source crop and rejects unsupported projections",()=>{
  const ink=box(-100,-40,100,40);
  const H=[.6,.05,.2,.02,.4,.1,.25,-.125,1];
  const source=chain(translate(-120,30),scale(960,540)),m=pinnedPlane(source,H,ink,ident(),"label");
  const inverse=projective(inv3(plane(m)));
  for(const [u,v] of [[0,0],[1,0],[1,1],[0,1],[.3,.75]]){
    const w=1+.25*u-.125*v,x=(.6*u+.05*v+.2)*960/w-120,y=(.02*u+.4*v+.1)*540/w+30;
    const a=200*u-100,b=80*v-40;
    const [sx,sy]=project(m,a,b),[i,j]=project(inverse,x,y);
    assert(Math.hypot(x-sx,y-sy,w-point4(m,a,b)[3],i-a,j-b)<1e-10);
  }
  const horizon=H.slice();
  horizon[6]=-2;
  assert.throws(()=>pinnedPlane(source,horizon,ink,ident(),"label"),{code:"surface_lost"});
  assert.throws(()=>pinnedPlane(source,H,box(0,0,0,5),ident(),"label"),{code:"ink_empty"});
});

test("attachments and strength are typed, a live view cannot carry a second audio route",()=>{
  const host={id:"host",type:"video",asset:"file",show:false};
  const lock=(strength:number)=>nodeSchema.safeParse({...host,lock:{track:"eye",anchor:[30,30],strength}});
  for(const strength of [0,.5,1])assert(lock(strength).success);
  for(const strength of [-.01,1.01])assert(!lock(strength).success);
  const view={id:"view",type:"compose.video",clip:"host",width:25};
  assert(!nodeSchema.safeParse({...view,audio:true}).success);
  assert(nodeSchema.safeParse({...view,pin:{track:"roof"}}).success);
  const axes=(axes:string)=>nodeSchema.safeParse({...view,follow:{track:"eye",offset:[1,2,3],axes,ref:"0f"}});
  assert(axes("similarity").success);
  assert(!axes("rigid").success);
});
