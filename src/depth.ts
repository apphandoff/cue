import {join} from "node:path";
import type {Evaluation} from "./evaluation.js";
import {fail} from "./errors.js";
import {hash} from "./io.js";
import {observation} from "./observations.js";
import {readVisionPlaneSync} from "./vision/index.js";
import type {VisionPlane} from "./vision/types.js";

export type XYZ=[number,number,number];

/** The captured view has a single lens and reference scale. Cropping and camera
 * lock happen after this projection, exactly as for the underlying video. */
export function depthView(e:Evaluation,id:string){
  return e.memo("depthView/"+id,()=>{
    const scene=e.node(id);
    if(scene.type!=="reconstruct")fail("depth_required","Choose a reconstructed scene.",{node:id});
    const {sample,artifact,ref,clip}=observation(e,id),z=sample.planes?.z;
    if(!z||z.channels!==1||z.dtype!=="f32")
      fail("depth_gap","Prepare optical depth for this presentation.",{node:id,requestId:id,observed:ref.pts},3);
    const [w,h]=artifact.size,f=scene.focal??Math.max(w,h);
    const K=[f,0,w/2,0,f,h/2,0,0,1];
    const basisID=hash([artifact.provenance.basisID,clip,K]);
    return {scene,clip,artifact,ref,z,w,h,f,K,basisID};
  });
}

export function sceneInfo(e:Evaluation,id:string){
  const {artifact,ref,clip,K,scene,basisID}=depthView(e,id);
  const {mode,poseSupport,scaleSource,referenceInverseDepth,region,grid,device,precision}=artifact.provenance;
  return {clip,basisID,K,mode,poseSupport,scaleSource,region,referenceInverseDepth,grid,device,precision,
    intrinsicsSource:scene.focal?"authored":"long-edge focal prior",referencePTS:artifact.ref,
    pts:ref.pts,units:"relative",limitations:artifact.limitations};
}

function pixels(e:Evaluation,p:VisionPlane){
  return e.memo("plane/"+p.digest,()=>readVisionPlaneSync(join(e.session.dir,"vision"),p));
}

/** Pin the background to observed, non-saturated depth outside the speaker.
 * Use a single robust reference for the shot so moving arms cannot pump focus. */
export function backgroundDepth(e:Evaluation,id:string){
  const s=e.session;
  return s.cached("background/"+id,()=>{
    const scene=s.p.nodes[id];
    if(scene?.type!=="reconstruct"||!scene.subject)fail("matte_required","Background focus needs a scene with a subject.",{node:id});
    const ref=s.at(s.time(scene.ref??scene.clip+".start"));
    const {z,artifact}=depthView(ref,id),matte=observation(ref,scene.subject).sample.planes?.matte;
    if(!matte)fail("matte_gap","Missing speaker matte at the focus reference.",{node:id},3);
    const depth=pixels(ref,z),alpha=pixels(ref,matte),far=Number(artifact.provenance.farLimit??Infinity);
    const samples:number[]=[];
    for(let y=1;y<z.height-1;y+=2)for(let x=1;x<z.width-1;x+=2){
      const k=Math.floor((y+.5)*matte.height/z.height)*matte.width+Math.floor((x+.5)*matte.width/z.width);
      const Z=depth[y*z.width+x];
      if(alpha[k]<5&&Z>0&&Z<far)samples.push(Z);
    }
    if(!samples.length)fail("focus_missing","No measured background outside the speaker. Choose a visible focus target.",{node:id},3);
    samples.sort((a,b)=>a-b);
    return samples[Math.floor(samples.length/2)];
  });
}

/** Preserve the tracked ray even when the median sample is off-center. */
export function atDepth(e:Evaluation,track:string,scene:string){
  return e.memo("lift/"+track+"/"+scene,()=>{
    const view=depthView(e,scene),anchor=observation(e,track),uv=anchor.sample.uv;
    if(!uv)fail("track_required","Lift a positional track.",{node:track});
    if(view.clip!==anchor.clip||view.ref.pts!==anchor.ref.pts)
      fail("basis_mismatch","Track and depth must share a clip and presentation.",{node:track});
    const {z,w,h,f,basisID}=view,depth=pixels(e,z);
    const matte=view.scene.subject?observation(e,view.scene.subject).sample.planes?.matte:undefined;
    const alpha=matte&&pixels(e,matte);
    const coverage=(u:number,v:number)=>matte&&alpha?
      alpha[Math.min(matte.height-1,Math.floor(v*matte.height))*matte.width+
        Math.min(matte.width-1,Math.floor(u*matte.width))]/255:1;
    const foreground=coverage(...uv)>=.5;
    const cx=uv[0]*z.width-.5,cy=uv[1]*z.height-.5;
    const samples:{z:number;weight:number}[]=[];
    let total=0;
    for(let y=Math.round(cy)-4;y<=Math.round(cy)+4;y++)for(let x=Math.round(cx)-4;x<=Math.round(cx)+4;x++){
      if(x<0||y<0||x>=z.width||y>=z.height)continue;
      const value=depth[y*z.width+x],a=coverage((x+.5)/z.width,(y+.5)/z.height);
      if(!(value>0&&Number.isFinite(value))||(foreground?a:1-a)<.85)continue;
      const weight=1/(1+(x-cx)**2+(y-cy)**2);
      samples.push({z:value,weight});
      total+=weight;
    }
    if(!total)fail("depth_gap","The track lacks interior depth samples.",{node:track,requestId:scene,observed:view.ref.pts},3);
    samples.sort((a,b)=>a.z-b.z);
    function quantile(q:number){
      let target=total*q;
      return samples.find(s=>(target-=s.weight)<=0)!.z;
    }
    const Z=quantile(.5),spread=quantile(.75)-quantile(.25);
    if(spread>.25*Z)fail("depth_ambiguous","The anchor spans distinct surfaces.",{node:track,observed:{Z,spread}},3);
    const position:XYZ=[(uv[0]-.5)*w*Z/f,(uv[1]-.5)*h*Z/f,Z];
    return {track,scene,basisID,position,Z,uv,spread,pts:view.ref.pts};
  });
}
