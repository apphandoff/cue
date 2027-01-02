import type {FramePlan,Draw} from "../renderer/plan.js";
import {mul,project,translate} from "../renderer/mat.js";
import type {Pair} from "./index.js";

export interface Underlay {
  file:string;source:Pair;scaled:Pair;crop:Pair;offset:Pair;ink:Pair;indices:number[];
}

// On opaque BT.709 footage the decoder already has the backing pixels.
// For a small, flat layer, rasterize only its swept extent in WebGL. Leave
// effects, blend groups, nontrivial cameras and linear-light mixes on the
// full compositor. Accept a backing transform only if it maps exactly.
export function overlay(plans:FramePlan[],window:{file:string;ids:number[];crop:number[]}):Underlay|undefined{
  const {size:[W,H],design}=plans[0];
  if(plans.length>384||W!==design[0]||H!==design[1])return;
  const indices:number[]=[],layers:Draw[][]=[];
  let transform:number[]|undefined;
  let l=W,t=H,r=0,b=0;
  for(const p of plans){
    const scene=p.exposures[0],base=scene.layers[0];
    if(p.exposures.length!==1||p.samples.length!==1||base?.op!=="draw"||base.opacity!==1||
       base.paint.image!==p.samples[0].key||!base.paint.uv||base.paint.screen||base.optics||base.split)return;
    const index=window.ids.indexOf(p.samples[0].displayID);
    if(index<0||index<=(indices.at(-1)??-1))return;
    indices.push(index);
    const m=base.matrix,[x,y,w,h]=base.bounds,[u,v,du,dv]=base.paint.uv;
    if(m[1]||m[4]||m[3]||m[7]||m[15]!==1||m[0]<=0||m[5]<=0)return;
    const sw=m[0]*w/du,sh=m[5]*h/dv;
    const ox=u*sw-m[12]-x*m[0],oy=v*sh-m[13]-y*m[5];
    const q=[sw,sh,ox,oy];
    if(q.some((a,i)=>Math.abs(a-2*Math.round(a/2))>1e-4||transform&&Math.abs(a-transform[i])>1e-4))return;
    transform=q.map(Math.round);
    if(ox<-.001||oy<-.001||sw-ox<W-.001||sh-oy<H-.001||
       x*m[0]+m[12]>.001||y*m[5]+m[13]>.001||(x+w)*m[0]+m[12]<W-.001||(y+h)*m[5]+m[13]<H-.001)return;
    const ink:Draw[]=[];
    for(const d of scene.layers.slice(1)){
      if(d.op!=="draw"||d.paint.image||d.plate||d.opacity!==1||d.paint.top[3]!==1||d.paint.bottom[3]!==1||d.extrusion||d.optics)return;
      const [x,y,w,h]=d.bounds;
      for(const a of [x,x+w])for(const c of [y,y+h]){
        const [X,Y]=project(d.matrix,a,c);
        l=Math.min(l,X);t=Math.min(t,Y);r=Math.max(r,X);b=Math.max(b,Y);
      }
      ink.push(d);
    }
    layers.push(ink);
  }
  l=Math.max(0,2*Math.floor(l/2)-2);t=Math.max(0,2*Math.floor(t/2)-2);
  const ink:Pair=[Math.min(W,2*Math.ceil(r/2)+2)-l,Math.min(H,2*Math.ceil(b/2)+2)-t];
  if(!transform||Math.min(...ink)<2||ink[0]*ink[1]>W*H/4)return;
  const shift=translate(-l,-t);
  for(const [i,p] of plans.entries()){
    p.exposures[0].layers=layers[i].map(d=>({...d,matrix:mul(shift,d.matrix)}));
    p.exposures[0].size=p.design=p.size=ink;
    p.background=[0,0,0,0];p.samples=[];
  }
  const [sw,sh,x,y]=transform;
  return {file:window.file,source:[window.crop[2],window.crop[3]],scaled:[sw,sh],crop:[x,y],offset:[l,t],ink,indices};
}
