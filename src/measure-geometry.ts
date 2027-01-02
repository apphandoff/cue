import {address,getNode} from "./direct.js";
import {fail} from "./errors.js";
import {Session,type Evaluation} from "./evaluation.js";
import {boundsAt,camera,cameraPoint,matrix,outline,pieces,plateToOutput,projectedBounds,tracked} from "./geometry.js";
import {checked,instant,visible,type Visual} from "./graph.js";
import {box,parsePath,pathLength,point,select,tangent,union,unionBoxes,type Box,type PartKind,type Point} from "./ink/index.js";
import {inv3,mul,project} from "./renderer/mat.js";

function reference(x:unknown){
  if(typeof x!=="string")fail("reference_required","Expected an object or path.",{observed:x});
  return x;
}
function vector(x:unknown,n?:number){
  if(!Array.isArray(x)||!x.every(Number.isFinite)||(n?x.length!==n:![2,3].includes(x.length)))
    fail("value_shape","Expected a point in the requested dimension.",{observed:x,required:n});
  return x as number[];
}
function frame(e:Evaluation,t:unknown){
  return t===undefined?e:e.sample(e.session.time(checked(instant,t,"time_invalid")));
}

// A layout read must not sample motion, chase an attachment or require a scene solve.
// Use the renderer's glyph/part matrices with the requested parent as the local canvas.
function authored(e:Evaluation,parent?:string){
  return e.session.cached("baseBox/"+(parent??""),()=>{
    let size:Point|undefined;
    const ancestors=new Set<string>();
    for(let id=parent;id;){
      if(ancestors.has(id))fail("dependency_cycle","Circular group hierarchy.",{node:id});
      const group=getNode(e.p,id);
      if(group.type!=="group")fail("group_required","A parent must be a group.",{node:id});
      size??=group.size;
      ancestors.add(id);id=group.parent;
    }
    const nodes:Record<string,Visual>={};
    const queue=[...e.session.children.get(parent??"")??[]];
    for(const n of queue){
      const local={...n,position:e.session.base(n,"position") as Point};
      if(n.parent===parent)delete local.parent;
      delete local.camera;delete local.at_depth;delete local.depth_occlusion;
      delete local.follow;delete local.pin;delete local.at;delete local.until;
      if(local.type==="video")delete local.lock;
      nodes[n.id]=local;
      if(n.type==="group"&&n.mode!=="plate")queue.push(...e.session.children.get(n.id)??[]);
      if(n.type==="compose.video"){
        const clip=getNode(e.p,n.clip);
        if(clip.type==="video")nodes[clip.id]??=clip;
      }
    }
    const format={...e.format,size:size??e.format.size};
    return new Session(e.session.dir,{...e.p,format,nodes,order:queue.map(n=>n.id)}).at(format.range[0]);
  });
}

// Keep track of the basis across nested box(), .center, distance() and overlap()
// calls without putting internal coordinates into the public result.
const spaces=new WeakMap<object,string>();
function common(a:object,b:object){
  const x=spaces.get(a),y=spaces.get(b);
  if(x!==undefined&&y!==undefined&&x!==y)
    fail("basis_mismatch","Measure both objects in a common space, for example with box(id,t).");
}
function measuredBox(frame:Evaluation,ref:string,base=false):Box & {baseline?:number}{
  const slice=/\.(word|char|glyph)\[(\d+):(\d+)\]$/.exec(ref);
  const {owner,part,field}=address(frame.p,slice?ref.slice(0,slice.index):ref);
  if(field)fail("picture_required","Choose a picture or text selection.",{address:ref});
  const source=getNode(frame.p,owner);
  if(!visible(source))fail("picture_required","Choose a picture.",{address:ref});
  const e=base?authored(frame,source.parent):frame,n=e.visual(owner);
  if(!base&&!e.activeAt(owner))fail("object_inactive","Measure during the visible interval.",{node:owner,project:e.t});
  const basis=base?source.parent??"":"";
  function result(b:Box,baseline?:number){
    const value=baseline===undefined?b:{...b,baseline};
    spaces.set(value,basis);spaces.set(value.center,basis);
    return value;
  }
  if(n.type!=="text"){
    if(slice)fail("text_required","Only text supports a glyph, char or word slice.",{address:ref});
    return result(boundsAt(e,n,part));
  }
  const layout=e.session.layout(owner);
  // Layout already holds exact local ink extrema. A translated line needs
  // neither a glyph pass nor a second set of Bézier extrema.
  if(base&&!part&&!slice&&!n.rotation&&!n.tilt&&!n.yaw&&!n.pivot&&!n.scale&&!n.extrusion&&
     !e.session.parts.has(n.id)&&layout.lines.length===1&&layout.box.width>0){
    const [x,y]=n.position!,b=layout.box;
    return result(box(b.left+x,b.top+y,b.right+x,b.bottom+y),y+layout.baseline);
  }
  const range=slice&&select(layout,slice[1] as PartKind,[+slice[2],+slice[3]]);
  const selected=range&&new Set(range.glyphs);
  const surface=plateToOutput(e,n);
  const ink=pieces(e,n,part).filter(p=>!selected||selected.has(p.glyph!));
  if(!ink.length){
    const local=range??(part?select(layout,part.kind,part.index):layout);
    const [x,y]=project(mul(surface,matrix(e,n)),...local.box.center);
    return result(box(x,y,x,y),y);
  }
  const bounds=unionBoxes(ink.map(p=>projectedBounds(mul(surface,p.matrix),p.outline,n.extrusion)));
  // A rotated line or a selection across baselines has no single baseline y.
  let baseline:number|undefined;
  for(const p of ink){
    const m=mul(surface,p.matrix),g=layout.glyphs[p.glyph!];
    const y=project(m,g.box.left,g.baseline)[1];
    if(Math.abs(y-project(m,g.box.right,g.baseline)[1])>1e-7||
       baseline!==undefined&&Math.abs(y-baseline)>1e-7)return result(bounds);
    baseline=y;
  }
  return result(bounds,baseline);
}

function curve(e:Evaluation,x:unknown){
  const ref=reference(x);
  if(/^\s*M(?=[\s.+\-\d])/.test(ref))return e.memo("path/"+ref,()=>parsePath(ref));
  const {owner,part,field}=address(e.p,ref),n=e.visual(owner);
  if(field&&field!=="outline")fail("path_invalid","Choose a vector outline or a path.",{address:ref});
  if(n.type==="text"){
    const l=e.session.layout(owner);
    return part?select(l,part.kind,part.index).outline:union(l.glyphs.map(g=>g.outline));
  }
  if(n.type!=="shape")fail("path_invalid","Choose a vector shape or text outline.",{address:ref});
  return outline(e,n);
}
function region(e:Evaluation,x:unknown){
  if(typeof x==="string")return measuredBox(e,x);
  const b=x as Box;
  if(!b||![b.left,b.right,b.top,b.bottom].every(Number.isFinite))fail("box_required","Choose a picture or a box.");
  return b;
}
function location(e:Evaluation,x:unknown){
  if(typeof x==="string"){
    if(x.endsWith(".xy"))return tracked(e,x.slice(0,-3)).xy;
    return measuredBox(e,x).center;
  }
  return vector(x);
}

export function geometryCall(e:Evaluation,name:string,args:unknown[]):unknown{
  const [a,b,c,t]=args;
  function arity(min:number,max=min){
    if(args.length<min||args.length>max)fail("query_invalid","Wrong number of arguments for "+name+".",
      {observed:args.length,required:[min,max]});
  }
  switch(name){
    case "box":
      arity(1,2);
      return measuredBox(frame(e,b),reference(a),b===undefined);
    case "length":
      arity(1);
      return pathLength(curve(e,a));
    case "point":case "tangent":
      arity(2);
      if(typeof b!=="number")fail("fraction_invalid","Choose an arc fraction between 0 and 1.");
      return (name==="point"?point:tangent)(curve(e,a),b);
    case "project":
      arity(2,3);
      return cameraPoint(frame(e,c),reference(a),vector(b,3) as [number,number,number]).xy;
    case "unproject":{
      arity(3,4);
      if(typeof c!=="number"||!Number.isFinite(c)||c<=.0001)
        fail("depth_invalid","Supply a positive optical depth in front of the eye.",{observed:c});
      const m=camera(frame(e,t),reference(a)).matrix,[x,y]=vector(b,2);
      // The homogeneous camera's fourth row gives optical Z. Invert the x,y,w
      // rows together so cropping, translation and a rotated camera all survive.
      const inv=inv3([m[0],m[4],m[8],m[1],m[5],m[9],m[3],m[7],m[11]]);
      return [0,3,6].map(i=>inv[i]*(x*c-m[12])+inv[i+1]*(y*c-m[13])+inv[i+2]*(c-m[15]));
    }
    case "overlap":{
      arity(2);
      const u=region(e,a),v=region(e,b);
      common(u,v);
      return Math.max(0,Math.min(u.right,v.right)-Math.max(u.left,v.left))*
        Math.max(0,Math.min(u.bottom,v.bottom)-Math.max(u.top,v.top));
    }
    case "distance":{
      arity(2);
      const u=location(e,a),v=location(e,b);
      common(u,v);
      if(u.length!==v.length)fail("value_shape","Measure points of equal dimension.");
      return Math.hypot(...u.map((x,i)=>x-v[i]));
    }
    default:fail("query_invalid","Unknown geometry measurement.",{observed:name});
  }
}
