import type {Evaluation} from "./evaluation.js";
import {fail} from "./errors.js";
import {getNode,layout} from "./direct.js";
import {visible,type Visual} from "./graph.js";
import type {Project} from "./project.js";
import {parsePath,point,tangent,sharedCluster} from "./ink/index.js";

type Vec3=[number,number,number];
const vec=([x,y,z=0]:number[]=[0,0]):Vec3=>[x,y,z];
const rad=Math.PI/180;

interface Item {id:string;rank:number;count:number;selection?:"words"|"chars"}
export function indexDistributions(p:Project){
  const index=new Map<string,Item>();
  for(const n of Object.values(p.nodes))if(n.type==="distribute_collection"){
    const [ref,selection]=n.items.split("."),items=getNode(p,ref);
    if(selection==="words"||selection==="chars"){
      if(items.type!=="text")fail("text_required","Choose words or chars on a text object.",{node:n.id});
      const key="@"+items.id,l=layout(p,items),count=l[selection].length;
      if(index.has(key))fail("placement_conflict","Use one distribution for a text selection.",{node:n.id});
      if(!count)fail("selection_empty","Cannot distribute an empty selection.",{node:n.id});
      if(selection==="chars")for(const g of l.glyphs)if(g.range[1]-g.range[0]>1)sharedCluster(g);
      index.set(key,{id:n.id,selection,rank:0,count});
      continue;
    }
    if(items.type!=="collection")fail("collection_required","Choose an ordered collection.",{node:n.id});
    let first:Visual|undefined;
    for(const [rank,{ref}] of items.slots.entries()){
      const v=getNode(p,ref);
      if(!visible(v))fail("picture_required","A distribution needs visual members.",{node:ref});
      if(v.follow||index.has(ref))fail("placement_conflict","Use one placement relation per member.",{node:ref});
      first??=v;
      if(v.parent!==first.parent||v.camera!==first.camera)
        fail("basis_mismatch","Distribute members with the same parent and camera.",{node:n.id,observed:ref});
      index.set(ref,{id:n.id,rank,count:items.slots.length});
    }
  }
  return index;
}

/** Parent-space centers, before applying any member's local adjustment.
 * The orbit offset about center is expressed in camera-aligned axes. */
export function distribution(e:Evaluation,n:Visual,item=e.session.distributions.get(n.id)){
  if(!item)return;
  const {id,rank:i,count}=item,d=e.node(id);
  if(d.type!=="distribute_collection")fail("distribution_required","Expected a distribution relation.",{node:id});
  const {rule,facing="fixed"}=d;
  const center=vec(d.center??d.start);
  let direction:Vec3=[1,0,0],position:Vec3;
  const [x,y,z]=center;
  if(rule==="line"){
    direction=vec(d.step);
    position=[x+i*direction[0],y+i*direction[1],z+i*direction[2]];
  }else if(rule==="grid"){
    const [dx,dy]=d.cell!,cols=d.columns!;
    position=[x+i%cols*dx,y+Math.floor(i/cols)*dy,z];
    direction=cols===1?[0,dy,0]:[dx,0,0];
  }else if(rule==="path"){
    const path=e.session.cached("path/"+id,()=>parsePath(d.path!)),f=count===1?0:i/(count-1);
    position=vec(point(path,f));
    if(facing==="tangent")direction=vec(tangent(path,f));
  }else{
    const sweep=d.sweep??360,theta=((d.phase??0)+i*sweep/count)*rad;
    const tilt=(d.tilt??0)*rad,cos=Math.cos(theta),sin=Math.sin(theta),sign=Math.sign(sweep);
    const rx=d.rx!,ry=rule==="orbit"?-d.ry!:d.ry!*Math.cos(tilt);
    const rz=rule==="orbit"?d.rz!:d.ry!*Math.sin(tilt);
    position=[x+rx*cos,y+ry*sin,z+rz*sin];
    direction=[-rx*sin*sign,ry*cos*sign,rz*cos*sign];
  }
  if(facing==="tangent"&&Math.hypot(...direction)<1e-12)
    fail("tangent_undefined","A tangent needs a nonzero direction.",{node:id,observed:i});
  return {rule,position,center,facing,angle:Math.atan2(direction[1],direction[0])/rad,tangent:direction};
}
