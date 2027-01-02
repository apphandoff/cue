import {atDepth,backgroundDepth,depthView} from "./depth.js";
import {getNode} from "./direct.js";
import {fail} from "./errors.js";
import type {Evaluation} from "./evaluation.js";
import {camera,cameraID,matrix,sourceMatrix} from "./geometry.js";
import {focusID,linear,visible,type Optic,type Visual} from "./graph.js";
import {observation} from "./observations.js";
import {inverse,inv3,mul,point4} from "./renderer/mat.js";
import type {Light} from "./renderer/lighting.js";
import type {Optics,Subject} from "./renderer/plan.js";

export function checkOptic(e:Evaluation,n:Optic){
  const target=getNode(e.p,n.target),basis=n.scene??n.camera;
  if(!visible(target))fail("picture_required","Optics need a visible receiver.",{node:n.id});
  if(!basis||n.scene&&n.camera||getNode(e.p,basis).type!==(n.scene?"reconstruct":"camera"))
    fail("camera_required","Choose one reconstructed scene or one stage camera.",{node:n.id});
  const view=getNode(e.p,basis),clip=target.type==="compose.video"?target.clip:target.id;
  if(!(view.type==="reconstruct"&&clip===view.clip)&&cameraID(e,target)!==basis)
    fail("basis_mismatch","Target must be the source or a receiver in the selected view.",{node:n.id});
  if(n.type==="world_light"){
    if(!!n.pos===!!n.direction||n.direction&&!Math.hypot(...n.direction))
      fail("light_source","Give one point or a nonzero direction toward the light.",{node:n.id});
    if(n.space==="world"&&view.type==="reconstruct"&&view.motion!=="fixed")
      fail("pose_missing","Reconstruction supplies relative view depth without a moving camera pose.",{
        node:n.id,address:n.id+".space",observed:n.space,
        repair:'Use space="view" or space="subject" with a tracked anchor. Only declare motion="fixed" for a stationary camera.'});
    if((n.space==="subject")!==!!n.anchor)
      fail("anchor_required","Only subject space requires a lifted anchor.",{node:n.id});
  }
  const id=n.type==="depth_blur"?focusID(n.focus):n.anchor;
  if(!id)return;
  if(n.type==="depth_blur"&&typeof n.focus==="object"&&"background" in n.focus&&id===n.scene&&view.type==="reconstruct"&&view.subject)return;
  const ref=getNode(e.p,id);
  if(ref.type==="track"&&(n.type==="world_light"||typeof n.focus==="string"||typeof n.focus==="object"&&"track" in n.focus)){
    if(view.type==="reconstruct"&&ref.clip===view.clip&&ref.part!=="plane")return;
  }else if(n.type==="depth_blur"&&visible(ref)&&cameraID(e,ref)===basis&&
    (typeof n.focus==="string"||typeof n.focus==="object"&&"object" in n.focus))return;
  fail("basis_mismatch","Use a lifted point or a spatial object in this view.",{node:n.id,observed:id});
}
function lamp(e:Evaluation,n:Extract<Optic,{type:"world_light"}>,basis:string):Light{
  const {color,power,reach,softness,ambient,shadows}=n;
  const p=n.pos??n.direction!;
  if(n.direction&&!Math.hypot(...p))fail("light_source","A direction cannot vanish.",{node:n.id,project:e.t});
  let v:number[]=p;
  if(n.space==="world")v=point4(inverse(camera(e,basis).pose),...p,n.pos?1:0).slice(0,3);
  if(n.anchor&&n.pos){
    const origin=atDepth(e,n.anchor,basis).position;
    v=p.map((x,i)=>x+origin[i]);
  }
  return {...n.pos?{pos:v}:{direction:v},power,reach,softness,ambient,shadows,
    color:typeof color==="string"?linear(color).slice(0,3):(color as {linear:number[]}).linear.slice(0,3)};
}
export function focus(e:Evaluation,n:Extract<Optic,{type:"depth_blur"}>,basis:string){
  if(typeof n.focus==="number")return n.focus;
  if(typeof n.focus==="object"&&"background" in n.focus){
    if(n.focus.background!==basis)fail("basis_mismatch","Choose a background from the lens's scene.",{node:n.id});
    return backgroundDepth(e,basis);
  }
  const id=focusID(n.focus)!;
  if(e.node(id).type==="track")return atDepth(e,id,basis).Z;
  const z=e.activeAt(id)?matrix(e,e.visual(id))[15]:0;
  if(!(z>0))fail("focus_missing","Focus needs a visible center in front of the camera.",{node:n.id,observed:id,project:e.t},3);
  return z;
}

// A source lens also films geometry registered to that source. A plate starts
// another view, so the parent's lens sees the plate once at its projected Z.
export function optics(e:Evaluation,v:Visual,subjects:Map<string,Subject>){
  if(!e.session.optics.length)return;
  return e.memo("optics/"+v.id,():Optics|undefined=>{
    const targets=new Set([v.id]),cam=cameraID(e,v);
    for(let u=v;u.parent;){
      u=e.visual(u.parent);
      if(u.type==="group"&&u.mode==="plate")break;
      targets.add(u.id);
    }
    if(v.type==="compose.video")targets.add(v.clip);
    if(cam){
      const c=e.node(cam);
      if(c.type==="reconstruct")targets.add(c.clip);
    }
    const result:Optics={lights:[]};
    let view:string|undefined,hasLens=false;
    for(const effect of e.session.optics){
      if(!targets.has(effect.target))continue;
      const n=e.node(effect.id) as Optic,basis=(n.scene??n.camera)!;
      if(cam&&cam!==basis)continue;
      if(view&&basis!==view)fail("basis_mismatch","A receiver needs one depth basis.",{node:n.id});
      view=basis;
      if(n.type==="depth_blur"){
        if(hasLens)fail("lens_conflict","Use one lens per receiver.",{node:n.id});
        hasLens=true;
        const F=e.memo("focus/"+n.id,()=>focus(e,n,basis));
        if(n.gain&&n.limit)result.lens={focus:F,gain:n.gain,limit:n.limit};
      }else if(n.power)result.lights.push(e.memo("lamp/"+n.id,()=>lamp(e,n,basis)));
    }
    if(!view||!result.lens&&!result.lights.length)return;
    if(cam){
      if(result.lights.length){
        const c=camera(e,cam),m=mul(c.matrix,c.pose);
        // Invert K, excluding camera pose. Homogeneous pixel x,y,w -> view XYZ.
        const k=inv3([m[0],m[4],m[8],m[1],m[5],m[9],m[3],m[7],m[11]]);
        result.toView=[k[0],k[3],k[6],k[1],k[4],k[7],k[2],k[5],k[8]];
      }
    }else if(v.type==="video"||v.type==="compose.video"){
      const {z,scene,artifact,ref,f,w,h}=depthView(e,view);
      const key="depth/"+z.digest,m=sourceMatrix(e,v);
      subjects.set(key,{key,artifact:artifact.digest,pts:ref.pts,z});
      result.capture={z:key,rays:[w/f,h/f],extent:[Math.hypot(m[0],m[1]),Math.hypot(m[4],m[5])]};
      if(scene.subject){
        const obs=observation(e,scene.subject),matte=obs.sample.planes?.matte;
        if(!matte)fail("matte_gap","The selected subject has no matte.",{node:scene.subject},3);
        const key=result.capture.matte="subject/"+matte.digest;
        subjects.set(key,{key,artifact:obs.artifact.digest,pts:ref.pts,matte});
      }
    }
    return result;
  });
}
