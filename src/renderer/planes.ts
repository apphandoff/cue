import {fail} from "../errors.js";
import type {Rat} from "../clock.js";
import type {Pair} from "../media/index.js";
import {inv3,nearestZ,plane,project} from "./mat.js";
import {opaqueDraw,type Draw,type Layer,type Stack} from "./plan.js";

// For normalized output (u,v) the third row of the inverse homography
// gives 1/Z = a*u + b*v + c. The difference between two planes is linear,
// so splitting a polygon on its zero line is exact even under perspective.
type Depth=[number,number,number];
type Surface={layer:Layer;depths:Depth[];polygon:Pair[];cut?:boolean};
const viewport:Pair[]=[[0,0],[1,0],[1,1],[0,1]];
const magnitude=([a,b,c]:Depth)=>Math.max(Math.abs(a),Math.abs(b),Math.abs(c));
function same(q:Depth,p:Depth){
  const tolerance=1e-11*Math.max(magnitude(q),magnitude(p));
  return q.every((x,i)=>Math.abs(x-p[i])<=tolerance);
}
function at([a,b,c]:Depth,[u,v]:Pair){
  const d=a*u+b*v+c;
  return Math.abs(d)<1e-12*(Math.abs(a)+Math.abs(b)+Math.abs(c))?0:d;
}
function envelope(points:Pair[],padX=0,padY=0):Pair[]{
  let l=1,t=1,r=0,b=0;
  for(const [x,y] of points){
    l=Math.min(l,x-padX);t=Math.min(t,y-padY);
    r=Math.max(r,x+padX);b=Math.max(b,y+padY);
  }
  l=Math.max(0,l);t=Math.max(0,t);r=Math.min(1,r);b=Math.min(1,b);
  return [[l,t],[r,t],[r,b],[l,b]];
}

function split(polygon:Pair[],delta:Depth) {
  const far:Pair[]=[],near:Pair[]=[];
  let a=polygon.at(-1)!,da=at(delta,a);
  for(const b of polygon){
    const db=at(delta,b);
    if(da*db<0){
      const t=da/(da-db);
      const edge:Pair=[a[0]+t*(b[0]-a[0]),a[1]+t*(b[1]-a[1])];
      far.push(edge);near.push(edge);
    }
    if(db<=0)far.push(b);
    if(db>=0)near.push(b);
    a=b;da=db;
  }
  return {far,near};
}

// A solid has no single inverse homography. Opaque fragments share one
// depth buffer. One translucent layer can resolve directly against it.
// Interleaved translucent pictures still need the ordered compositor.
function depthRun(layers:Layer[]):Stack|undefined{
  let nearest=Infinity,solid=false,transparent:Draw|undefined;
  const draws:Draw[]=[];
  function collect(l:Layer):boolean{
    if(l.op==="stack")return !l.filters.length&&l.opacity===1&&l.layers.every(collect);
    if(l.op!=="draw")return false;
    if(opaqueDraw(l))draws.push(l);
    else if(transparent)return false;
    else transparent=l;
    nearest=Math.min(nearest,nearestZ(l.matrix,l.bounds,l.extrusion));
    if(l.extrusion)solid=true;
    return true;
  }
  if(!layers.every(collect))return;
  if(transparent)draws.push(transparent);
  if(!solid&&(draws.length<2||!draws.some(d=>d.optics?.lens&&!d.optics.capture)))return;
  return {op:"stack",id:layers[0].id,layers:draws,opacity:1,filters:[],depthNear:nearest*.5};
}

/** Order one contiguous camera space. Pass-through stacks can interleave.
 * Effects and group opacity require a single composited input. */
export function orderPlanes(layers:Layer[],[w,h]:Pair,time:Rat,crossing=false):Layer[] {
  const solids=depthRun(layers);
  if(solids)return [solids];
  if(layers.length===1&&layers[0].op==="draw")return layers;
  let cuts=0;
  function collect(layer:Layer):Surface[] {
    if(layer.op==="draw"){
      let q:number[];
      try{q=inv3(plane(layer.matrix))}
      catch{
        if(!layer.extrusion)fail("projection_singular","The camera sees this plane edge-on.",{node:layer.id,project:[time,time]});
        return [{layer,depths:[[0,0,1/layer.matrix[15]]],polygon:viewport}];
      }
      const [x,y,dx,dy]=layer.bounds;
      // Only compare depths where the artwork can contribute. The margin
      // keeps the coverage mask clear of the original antialiased edges.
      const corners=viewport.map(([u,v]):Pair=>{
        const [a,b]=project(layer.matrix,x+u*dx,y+v*dy);
        return [a/w,b/h];
      });
      if(layer.extrusion)for(const [u,v] of viewport){
        const [a,b]=project(layer.matrix,x+u*dx,y+v*dy,layer.extrusion);
        corners.push([a/w,b/h]);
      }
      return [{layer,depths:[[w*q[6],h*q[7],q[8]]],polygon:envelope(corners,1/w,1/h)}];
    }
    if(layer.op==="clip")throw Error("Camera layers already ordered");
    const children=layer.layers.flatMap(collect);
    if(!children.length)return [];
    const depths=children.flatMap(s=>s.depths);
    const polygon=layer.filters.some(f=>["blur","glow","shadow"].includes(f.op))
      ?viewport:envelope(children.flatMap(s=>s.polygon));
    if(depths.every(d=>same(d,depths[0])))return [{layer,depths:[depths[0]],polygon}];
    if(crossing&&layer.filters.length)
      fail("depth_isolation","Apply filters to individual surfaces before depth occlusion.",{node:layer.id,project:[time,time]});
    if(!layer.filters.length&&layer.opacity===1)return children;
    return [{layer:{...layer,layers:order(children)},depths,polygon}];
  }
  function emit({layer,polygon,cut}:Surface):Layer {
    return cut?{op:"clip",id:layer.id,layer,polygon}:layer;
  }
  function order(items:Surface[]):Layer[] {
    if(items.length<2)return items.map(emit);
    if(items.every(s=>s.depths.length===1&&!s.depths[0][0]&&!s.depths[0][1]))
      return items.sort((a,b)=>a.depths[0][2]-b.depths[0][2]).map(emit);
    // Partition around one plane at a time, retaining insertion order on
    // ties. Each half only compares against other surfaces on its side.
    const center=items.length>>1,pivot=items[center];
    const far:Surface[]=[],near:Surface[]=[];
    for(const [i,item] of items.entries()) {
      if(i===center)continue;
      let back=false,front=false,line:Depth=[0,0,0];
      for(const q of item.depths)for(const p of pivot.depths){
        if(same(q,p)){if(i<center)back=true;else front=true;continue}
        line=[q[0]-p[0],q[1]-p[1],q[2]-p[2]];
        for(const v of item.polygon) {
          const delta=at(line,v);
          if(delta<0)back=true;
          if(delta>0)front=true;
        }
      }
      if(!front){far.push(item);continue}
      if(!back){near.push(item);continue}
      if(item.depths.length>1||pivot.depths.length>1)
        fail("depth_isolation","Cannot isolate opacity or effects across multiple depths with this camera ordering.",{
          node:item.depths.length>1?item.layer.id:pivot.layer.id,project:[time,time],
          repair:"Apply the effect to each surface separately or use a single camera plate."});
      // Dense intersections can generate cubic work across a shutter sample.
      if(++cuts>1024)fail("depth_complexity","A camera sample exceeds 1024 surface splits.",{
        node:item.layer.id,project:[time,time],repair:"Reduce crossing surfaces or group artwork on a common plate."});
      const halves=split(item.polygon,line);
      far.push({...item,polygon:halves.far,cut:true});near.push({...item,polygon:halves.near,cut:true});
    }
    return [...order(far),emit(pivot),...order(near)];
  }
  return order(layers.flatMap(collect));
}
