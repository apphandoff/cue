import {project,type M4} from "./mat.js";
import type {Layer,Mesh} from "./plan.js";
import type {Pair} from "../media/index.js";

type Rect=[number,number,number,number]; // left, top, right, bottom
export type GapHit={node:string;sourceBox:Rect;outputBox:Rect;reason?:"ownership_unresolved"};
export function projected(m:M4,l:number,t:number,r:number,b:number):Rect {
  const q=[project(m,l,t),project(m,r,t),project(m,l,b),project(m,r,b)];
  return [Math.min(...q.map(p=>p[0])),Math.min(...q.map(p=>p[1])),
    Math.max(...q.map(p=>p[0])),Math.max(...q.map(p=>p[1]))];
}
/** A native pixel extends another half pixel on each side under bilinear sampling. */
export function gapFootprint(source:M4,size:Pair,[x,y,w,h]:Rect) {
  return projected(source,(x-.5)/size[0],(y-.5)/size[1],(x+w+.5)/size[0],(y+h+.5)/size[1]);
}
function overlaps([l,t,r,b]:Rect,[x,y,u,v]:Rect) {
  return l<u&&r>x&&t<v&&b>y;
}
/** The two box axes plus the normals of the triangle edges separate convex shapes. */
function touches([l,t,r,b]:Rect,points:number[],i:number) {
  const ax=points[i],ay=points[i+1],bx=points[i+2],by=points[i+3],cx=points[i+4],cy=points[i+5];
  if(Math.max(ax,bx,cx)<l||Math.max(ay,by,cy)<t||Math.min(ax,bx,cx)>r||Math.min(ay,by,cy)>b)return false;
  const x=(r+l)*.5,y=(t+b)*.5,w=(r-l)*.5,h=(b-t)*.5;
  for(let j=0;j<6;j+=2){
    const k=i+(j+2)%6;
    const u=points[k+1]-points[i+j+1],v=points[i+j]-points[k];
    const radius=w*Math.abs(u)+h*Math.abs(v),center=u*x+v*y;
    const a=u*ax+v*ay,c=u*cx+v*cy,d=u*bx+v*by;
    if(Math.max(a,c,d)<center-radius||Math.min(a,c,d)>center+radius)return false;
  }
  return true;
}

/** Conservatively bound the actual GPU paint. The outline of a glyph includes
 * holes and the stroke mesh can extend past the fill. Filters on any enclosing
 * group expand the footprint. A texture can occupy its entire projected mesh. */
export function unsupportedInk(layers:Layer[],meshes:Map<string,Mesh>,source:M4,size:Pair,
                               gaps:Rect[],design:Pair,pixel:number,collect?:(hit:GapHit)=>void){
  // composeSubject snaps exact source centers. On an unscaled, native
  // plate the neighboring texel has zero weight. The resolved paint must
  // actually enter the texel cell, even with multisampling.
  const native=pixel===1&&size[0]===design[0]&&size[1]===design[1]&&
    [size[0],0,0,0,0,size[1],0,0,0,0,1,0,0,0,0,1].every((v,i)=>source[i]===v);
  const draws:{id:string;hits:(box:Rect,gap:Rect)=>boolean}[]=[];
  function add(layer:Layer,pad:number):void {
    // A clip or coverage mask can only remove ink.
    if(layer.op==="clip")return add(layer.layer,pad);
    if(!layer.opacity)return;
    if(layer.op==="stack"){
      for(const filter of layer.filters) {
        if(filter.op==="glow"&&!filter.strength||filter.op==="shadow"&&!filter.color[3])continue;
        if("sigma" in filter)pad+=Math.ceil(3*filter.sigma/pixel)*pixel;
        if(filter.op==="shadow")pad+=Math.max(...filter.offset.map(Math.abs))+pixel;
      }
      layer.layers.forEach(child=>add(child,pad));
      return;
    }
    const {id,mesh,matrix}=layer;
    const positions=meshes.get(mesh)!.positions;
    // Project once, including actual miter and cap vertices.
    const pts:number[]=[];
    const bounds:Rect=[Infinity,Infinity,-Infinity,-Infinity];
    for(let i=0;i<positions.length;i+=3){
      const [x,y]=project(matrix,positions[i],positions[i+1]);
      bounds[0]=Math.min(bounds[0],x);bounds[1]=Math.min(bounds[1],y);
      bounds[2]=Math.max(bounds[2],x);bounds[3]=Math.max(bounds[3],y);
      pts.push(x,y);
    }
    draws.push({id,hits:([l,t,r,b],[x,y,w,h])=>{
      if(native&&pad===pixel&&!overlaps(bounds,[x,y,x+w,y+h]))return false;
      const box:Rect=[l-pad,t-pad,r+pad,b+pad];
      if(!overlaps(bounds,box))return false;
      for(let i=0;i<pts.length;i+=6)if(touches(box,pts,i))return true;
      return false;
    }});
  }
  layers.forEach(layer=>add(layer,pixel));
  const canvas:Rect=[0,0,...design];
  let first:GapHit|undefined;
  for(const gap of gaps){
    const box=gapFootprint(source,size,gap);
    if(!overlaps(box,canvas))continue;
    for(const d of draws)if(d.hits(box,gap)){
      const hit={node:d.id,sourceBox:gap,outputBox:box};
      if(!collect)return hit;
      collect(hit);
      first??=hit;
      break;
    }
  }
  return first;
}
