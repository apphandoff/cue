import {type Evaluation,type Session,type GeometryHooks} from "./evaluation.js";
import {type Node,type Part} from "./project.js";
import {type Datum,type Handle,isOutline,vec,num,str,positive,nonnegative} from "./values.js";
import {direct,node,targets} from "./addresses.js";
import {obj,type Address} from "./language.js";
import {type Pair} from "./media/index.js";
import {type Box,type Outline,box,bounds,select,shapeOutline,transform,unionBoxes,mesh,union} from "./ink/index.js";
import {type M4,translate,rotX,rotY,rotZ,scale,chain,mul,ident,inverse,point4,perspective,project,projective,transpose} from "./renderer/mat.js";
import {distribute,type Rule,type DistributionOptions,type Placement} from "./kinematics/index.js";
import {fail} from "./errors.js";
import {observation,visionData} from "./observations.js";
import {contains,value,type Rat} from "./clock.js";
import {hash} from "./io.js";

export interface Fit {size:Pair;uv:[number,number,number,number];source:Pair;clip?:string;image?:string}
export interface CameraView {camera:string;matrix:M4;pose:M4;view:M4;near:number;K:number[];size:Pair}
export interface Piece {
  outline:Outline;matrix:M4;parts:string[];box:Box;fill?:string;glyph?:number;baseline?:number;
}
const move=(v:number[])=>translate(v[0],v[1],v[2]??0);
const dim=(p:Pair)=>box(-p[0]/2,-p[1]/2,p[0]/2,p[1]/2);
const extent=(b:Box):Pair=>[b.width,b.height];
const opPose=(e:Evaluation,id:string,part:string|null,base:boolean)=>{
  const read=(k:string)=>e.prop(id,k,part,base);
  const s=read("scale"),v=typeof s==="number"?[s,s,s]:vec(s);
  if(v.length<2||v.length>3)fail("scale_dimension","Expected a uniform scale or two or three axis scales.",{node:id});
  return chain(rotZ(num(read("turn"))),rotY(num(read("yaw"))),rotX(num(read("tilt"))),scale(v[0],v[1],v[2]??1));
};
const negate=(v:number[])=>v.map(x=>-x);
export function magnification(matrix:M4,b:Box){
  const widths:number[]=[];
  for(const x of [b.left,b.right])for(const y of [b.top,b.bottom]){
    const [a,c,,w]=point4(matrix,x,y);
    if(w<=1e-4)continue;
    for(const k of [0,4])widths.push(Math.hypot(matrix[k]*w-matrix[k+3]*a,matrix[k+1]*w-matrix[k+3]*c)/(w*w));
  }
  return Math.max(1/64,...widths);
}
function clipMesh(m:M4,outline:Outline,extrusion:number){
  if(Math.abs(m[3])+Math.abs(m[7])<1e-12&&m[15]>0&&!extrusion){
    return bounds(transform(outline,[m[0]/m[15],m[1]/m[15],m[4]/m[15],m[5]/m[15],m[12]/m[15],m[13]/m[15]]));
  }
  const tri=mesh(outline,{scale:magnification(m,bounds(outline)),extrusion}).positions;
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  const add=(u:number,v:number,w:number)=>{
    left=Math.min(left,u/w);top=Math.min(top,v/w);right=Math.max(right,u/w);bottom=Math.max(bottom,v/w);
  };
  for(let i=0;i<tri.length;i+=9){
    const pts=[0,3,6].map(j=>point4(m,tri[i+j],tri[i+j+1],tri[i+j+2]));
    for(let j=0;j<3;j++){
      const a=pts[j],b=pts[(j+1)%3],near=.0001;
      if(a[3]>=near)add(a[0],a[1],a[3]);
      if((a[3]<near)!==(b[3]<near)){
        const t=(near-a[3])/(b[3]-a[3]);
        add(a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,near);
      }
    }
  }
  return left<Infinity?box(left,top,right,bottom):box(0,0,0,0);
}

/** One geometry source for queries, mesh generation, tracking and nested views. */
export class Geometry implements GeometryHooks {
  private readonly parts=new Map<string,Part[]>();
  private readonly placement=new Map<string,{relation:string;rank:number;count:number}>();
  private readonly outlineCache=new Map<string,Outline>();
  constructor(readonly session:Session){
    session.geometry=this;
    for(const p of Object.values(session.p.parts)){
      const v=this.parts.get(p.owner)??[];v.push(p);this.parts.set(p.owner,v);
    }
    for(const n of session.of("distribute_collection")){
      const id=direct(n.p.items);
      let keys:string[]=[];
      if(id)keys=(node(session.p,id).slots??[]).map(s=>s.ref);
      else if(obj(n.p.items)&&("read" in n.p.items||"many" in n.p.items))keys=targets(n.p.items).map(a=>a[1]??a[0]);
      if(!keys.length)fail("empty_distribution","Choose a keyed collection or part selection.",{node:n.id});
      keys.forEach((key,rank)=>{
        if(this.placement.has(key))fail("placement_conflict","A member has two placement writers.",{node:n.id,observed:key});
        this.placement.set(key,{relation:n.id,rank,count:keys.length});
      });
    }
  }
  cached(key:string,fn:()=>Outline){
    const existing=this.outlineCache.get(key);if(existing)return existing;
    const result=fn();
    if(this.outlineCache.size>256)this.outlineCache.delete(this.outlineCache.keys().next().value!);
    this.outlineCache.set(key,result);return result;
  }
  cameraID(e:Evaluation,id:string):string|undefined{
    let n=e.node(id);
    while(n){
      if(n.op==="group"&&n.p.mode==="unbound"&&n.p.camera)return direct(n.p.camera);
      const parent=e.parent(n.id);if(!parent)return;
      n=e.node(parent);
      if(n.p.mode==="plate")return;
    }
  }
  camera(e:Evaluation,id:string):CameraView{
    return e.memo(id+"/camera",()=>{
      const n=e.node(id);
      if(n.op!=="camera")fail("camera_required","Expected a camera.",{node:id});
      const near=positive(e.number(id,"near"),id+".near");
      const size=e.parentSize(id);
      let pose:M4,view:M4,K:number[];
      if(n.p.scene){
        const scene=direct(n.p.scene)!;
        const {sample,clip,artifact}=observation(e,scene);
        if(!sample.K)fail("intrinsics_missing","No supported intrinsics for this observation.",{node:id},3);
        if(n.p.focal||n.p.pos||n.p.tilt||n.p.yaw||n.p.turn)
          fail("captured_camera","A photographed view cannot move to a different eye.",{node:id,repair:"Place a live plate in an authored camera."});
        view=sample.T?transpose(sample.T):ident();pose=inverse(view);
        const [w,h]=artifact.size,k=sample.K;
        const uv=this.sourceMatrix(e,clip,false);
        const c=project(uv,k[2]/w,k[5]/h),m=project(uv,(k[2]+k[0])/w,(k[5]+k[4])/h);
        K=[m[0]-c[0],0,c[0],0,m[1]-c[1],c[1],0,0,1];
      }else{
        const f=positive(e.number(id,"focal"),id+".focal");
        pose=chain(move(vec(e.prop(id,"pos"),3)),rotZ(e.number(id,"turn")),rotY(e.number(id,"yaw")),rotX(e.number(id,"tilt")));
        view=inverse(pose);K=[f,0,size[0]/2,0,f,size[1]/2,0,0,1];
      }
      const matrix=mul(perspective(K[0],K[4],K[2],K[5]),view);
      return {matrix,pose,view,K,camera:id,size,near};
    });
  }
  project(e:Evaluation,id:string,point:number[],z?:number):Datum{
    const c=this.camera(e,id);
    if(z!==undefined){
      const [x,y]=vec(point,2),K=c.K;
      positive(z,"Z");return point4(c.pose,(x-K[2])*z/K[0],(y-K[5])*z/K[4],z).slice(0,3);
    }
    const [x,y,depth]=vec(point,3),[u,v,,w]=point4(c.matrix,x,y,depth);
    if(w<c.near)fail("behind_camera","This point lies behind the near plane.",{node:id,observed:w,required:c.near});
    return {xy:[u/w,v/w],x:u/w,y:v/w,Z:w};
  }
  private placements(e:Evaluation,id:string,part:string|null):Placement|undefined{
    const p=this.placement.get(part??id);if(!p)return;
    const n=e.node(p.relation);
    const all=e.memo(n.id+"/distribution",()=>{
      const spatial=e.spatial(id);
      const opts:DistributionOptions={dimensions:spatial?3:2};
      for(const k of ["start","step","cell","columns","center","rx","ry","rz","phase","sweep","tilt","facing","normal","path","closed"])
        if(n.p[k]!==undefined)Object.assign(opts,{[k]:e.prop(n.id,k)});
      const cam=this.cameraID(e,id);
      if(spatial&&cam){
        const parent=e.parent(id);
        opts.camera=mul(inverse(parent?this.world(e,parent):ident()),this.camera(e,cam).pose);
      }
      return distribute(str(e.prop(n.id,"rule")) as Rule,p.count,opts);
    });
    return all[p.rank];
  }
  position(e:Evaluation,id:string,part:string|null){return this.placements(e,id,part)?.position}
  fit(e:Evaluation,id:string,base=false):Fit{
    return e.memo(id+"/fit/"+base,()=>{
      const n=e.node(id),read=(k:string)=>e.prop(id,k,null,base);
      const clip=n.op==="footage"?id:direct(n.p.clip),image=n.op==="compose.image"?str(read("asset")):undefined;
      const asset=image?e.project.assets[image]:clip?e.occurrence(clip).asset:undefined;
      const source=asset?.image?.size??asset?.video?.displaySize;
      if(!source||image&&!asset?.image||clip&&!asset?.video)fail("media_kind","Expected an image asset or a live video occurrence.",{node:id,observed:image??clip});
      if(n.p.width!==undefined&&n.p.size!==undefined)fail("fit_conflict","Choose width or size.",{node:id});
      const [sw,sh]=source;
      const fit=read("fit");
      if(fit!=="contain"&&fit!=="cover")fail("fit_invalid","Expected cover or contain.",{node:id,observed:fit});
      let size:Pair;
      if(n.p.width!==undefined){
        const w=positive(num(read("width")),id+".width");size=[w,w*sh/sw];
      }else if(n.p.size!==undefined)size=vec(read("size"),2) as Pair;
      else if(e.spatial(id))fail("dimension_required","Spatial media requires width or size.",{node:id});
      else size=e.parentSize(id);
      const [w,h]=size;positive(w,"width");positive(h,"height");
      const ratio=(fit==="contain"?Math.min:Math.max)(w/sw,h/sh);
      const [dw,dh]=[sw*ratio,sh*ratio];
      if(fit==="contain")return {size:[dw,dh],uv:[0,0,1,1],source,clip,image};
      return {size,uv:[(1-w/dw)/2,(1-h/dh)/2,w/dw,h/dh],source,clip,image};
    });
  }
  sourceMatrix(e:Evaluation,id:string,lock=true):M4{
    const {uv:[u,v,w,h],size:[x,y]}=this.fit(e,id);
    const m=chain(this.world(e,id),translate(-x/2,-y/2),scale(x/w,y/h),translate(-u,-v));
    const clip=this.fit(e,id).clip;
    return lock&&clip?mul(this.lock(e,clip),m):m;
  }
  lock(e:Evaluation,clip:string):M4{
    const rel=this.session.relations(clip,"camera_lock")[0];if(!rel)return ident();
    return e.memo(clip+"/lock",()=>{
      const id=rel.id,track=direct(rel.p.track)!;
      const z=positive(e.number(id,"zoom"),"zoom"),strength=e.number(id,"strength");
      if(strength<0||strength>1)fail("lock_strength","Lock strength must be in [0,1].",{node:id});
      const [w,h]=e.format.size,c=[w/2,h/2];
      const [x,y]=vec(e.prop(id,"anchor"),2),[u,v]=this.trackPoint(e,track,clip);
      const dx=(x-c[0]-z*(u-c[0]))*strength,dy=(y-c[1]-z*(v-c[1]))*strength;
      const m=chain(translate(c[0]+dx,c[1]+dy),scale(z,z),translate(-c[0],-c[1]));
      const inv=inverse(m),corners=[[0,0],[w,0],[0,h],[w,h]].map(([a,b])=>project(inv,a,b));
      if(corners.some(([a,b])=>a<-.01||a>w+.01||b<-.01||b>h+.01))
        fail("crop_unsupported","Lock would expose a border outside the registered view.",{node:id,address:id+".zoom",observed:{corners,z,strength},
          repair:"Increase zoom or reduce lock strength."},3);
      return m;
    });
  }
  trackPoint(e:Evaluation,track:string,view?:string){
    const {sample,clip}=observation(e,track);
    if(!sample.uv)fail("track_gap","Missing point observation.",{node:track},3);
    if(view&&this.fit(e,view).clip!==clip)fail("basis_mismatch","Track and view refer to different occurrences.",{node:track,observed:view});
    return project(this.sourceMatrix(e,view??clip,false),...sample.uv);
  }
  output(e:Evaluation,n:Node,field:string):Datum{
    if(n.op==="at_depth")fail("depth_required","A depth sample must support this anchor.",{node:n.id},3);
    if(field==="xy")return this.trackPoint(e,n.id);
    const {sample}=observation(e,n.id);
    if(field==="angle"&&sample.axes)return Math.atan2(sample.axes[2],sample.axes[0])*180/Math.PI;
    const v=sample[field as keyof typeof sample];
    if(v===undefined)fail("observation_missing","No observed "+field+" for this sample.",{node:n.id},3);
    return v as Datum;
  }

  private attached(e:Evaluation,id:string,position:number[],base:boolean){
    const rel=this.session.relations(id,"follow")[0];
    if(!rel||base)return {position,axes:ident()};
    const track=direct(rel.p.track)!,view=direct(rel.p.view);
    if(e.spatial(id))fail("depth_required","Spatial followers require a lifted depth track.",{node:rel.id},3);
    const ref=e.at(e.time(rel.id,"ref")),parent=e.parent(id);
    const local=(at:Evaluation)=>{
      const p=this.trackPoint(at,track,view);
      return parent?project(inverse(this.world(at,parent)),...p):p;
    };
    const a=local(e),b=local(ref),initial=vec(e.prop(id,"pos",null,true));
    let offset=rel.p.offset?vec(e.prop(rel.id,"offset"),2):initial.map((x,k)=>x-b[k]);
    const axes=ident();
    if(e.prop(rel.id,"axes")==="similarity"){
      const cur=observation(e,track).sample,prev=observation(ref,track).sample;
      if(!cur.axes||!prev.axes||!cur.scale||!prev.scale)fail("track_gap","Cannot observe the local similarity frame.",{node:track},3);
      const k=cur.scale/prev.scale,theta=Math.atan2(cur.axes[2],cur.axes[0])-Math.atan2(prev.axes[2],prev.axes[0]);
      const c=k*Math.cos(theta),s=k*Math.sin(theta);
      axes[0]=axes[5]=c;axes[1]=s;axes[4]=-s;
      offset=[c*offset[0]-s*offset[1],s*offset[0]+c*offset[1]];
    }
    return {position:a.map((x,i)=>x+offset[i]+position[i]-initial[i]),axes};
  }
  local(e:Evaluation,id:string,base=false){
    return e.memo(id+"/local/"+base,()=>{
      const n=e.node(id),spatial=e.spatial(id);
      const authored=vec(e.prop(id,"pos",null,base),spatial?3:2);
      const {position,axes}=this.attached(e,id,authored,base);
      const placement=this.placements(e,id,null);
      let pivot=vec(e.prop(id,"pivot",null,base));
      if(n.op==="group"&&n.p.mode!=="unbound"&&!n.p.pivot&&n.p.mode!=="plate")pivot=vec(e.prop(id,"size"),2).map(x=>x/2);
      let translation=move(position);
      if(placement){
        const offset=n.p.pos?position:position.map((v,i)=>v-placement.position[i]);
        translation=mul(placement.matrix,move(offset));
      }
      return chain(translation,axes,opPose(e,id,null,base),move(negate(pivot)));
    });
  }
  world(e:Evaluation,id:string):M4 {
    return e.memo(id+"/world",()=>{
      const parent=e.parent(id),own=this.local(e,id);
      return !parent||e.node(parent).p.mode==="plate"?own:mul(this.world(e,parent),own);
    });
  }
  lockClip(e:Evaluation,id:string){
    const n=e.node(id);
    if(n.op==="footage")return id;
    const follow=this.session.relations(id,"follow")[0],pin=this.session.relations(id,"pin")[0];
    if(follow||pin){
      const req=direct(follow?.p.track??pin.p.surface);
      if(req)return direct(e.node(req).p.clip);
    }
    return direct(n.p.over);
  }
  matrix(e:Evaluation,id:string,base=false):M4 {
    if(base)return this.local(e,id,true);
    return e.memo(id+"/matrix",()=>{
      const pin=this.session.relations(id,"pin")[0];
      if(pin){
        const surface=direct(pin.p.surface)!;
        const {sample,clip}=observation(e,surface);
        const b=bounds(this.outline(e,{handle:id}) as Outline);
        if(sample.mesh)return this.sourceMatrix(e,clip);
        if(!sample.H)fail("surface_lost","No valid material transform at this sample.",{node:surface},3);
        return chain(this.sourceMatrix(e,clip),projective(sample.H),scale(1/b.width,1/b.height),translate(-b.left,-b.top));
      }
      let m=this.world(e,id);
      const cam=this.cameraID(e,id);
      if(cam)m=mul(this.camera(e,cam).matrix,m);
      else if(e.spatial(id))fail("camera_missing","A spatial object needs a camera.",{node:id});
      let current:string|undefined=id;
      while(current){
        const clip=this.lockClip(e,current);
        if(clip){m=mul(this.lock(e,clip),m);break}
        current=e.parent(current);
        if(current&&e.node(current).p.mode==="plate")break;
      }
      return m;
    });
  }
  outline(e:Evaluation,h:Handle,base=false):Outline {
    const id=h.handle,n=e.node(id);
    return e.memo(id+"/outline/"+h.part+"/"+base,()=>{
      if(n.op==="compose.text"){
        const l=e.layout(id,base);
        if(h.part){const p=e.project.parts[h.part];return select(l,p.kind,p.index).outline}
        return union(l.glyphs.map(g=>g.outline));
      }
      let geometry:"rect"|"ellipse"|Outline="rect";
      let size:Pair|undefined,width:number|undefined,radius:number|undefined;
      const read=(k:string)=>e.prop(id,k,null,base);
      if(n.op==="compose.shape"){
        const g=read("geometry");
        if(g!=="rect"&&g!=="ellipse"&&!isOutline(g))fail("shape_invalid","Expected rect, ellipse, an authored path or a glyph outline.",{node:id});
        geometry=g;
        if(n.p.size!==undefined)size=vec(read("size"),2) as Pair;
        if(n.p.width!==undefined)width=num(read("width"));
      }else if(n.op==="group"){
        size=vec(read("size"),2) as Pair;
        if(n.p.mode==="plate"&&e.spatial(id)){
        const width=positive(num(read("width")),id+".width");size=[width,width*size[1]/size[0]];
        }
      }else size=this.fit(e,id,base).size;
      if(n.p.radius!==undefined)radius=nonnegative(num(read("radius")),id+".radius");
      return this.cached(hash([geometry,size,width,radius]),()=>shapeOutline(geometry,{size,width,radius}));
    });
  }
  pieces(e:Evaluation,h:Handle,base=false):Piece[]{
    const id=h.handle,n=e.node(id);
    return e.memo(id+"/pieces/"+h.part+"/"+base,()=>{
      const m=this.matrix(e,id,base);
      if(n.op!=="compose.text"){
        const outline=this.outline(e,h,base);
        return [{outline,matrix:m,box:bounds(outline),parts:[]}];
      }
      const l=e.layout(id,base),parts=[...(this.parts.get(id)??[])];
      if(h.part&&!parts.some(p=>p.id===h.part))parts.push(e.project.parts[h.part]);
      const rank={word:0,char:1,glyph:2};
      const sorted=parts.map(p=>({p,part:select(l,p.kind,p.index)})).sort((a,b)=>rank[a.p.kind]-rank[b.p.kind]);
      const selected=h.part&&sorted.find(x=>x.p.id===h.part)?.part;
      return l.glyphs.flatMap(g=>{
        if(!g.outline.contours.length||selected&&!selected.glyphs.includes(g.index))return [];
        let matrix=m;
        const ids:string[]=[];
        for(const {p,part} of sorted)if(part.glyphs.includes(g.index)){
          ids.push(p.id);
          const placement=this.placements(e,id,p.id);
          if(!placement&&!Object.keys(p.p).length&&!this.session.writers.size)continue;
          const pos=vec(e.prop(id,"pos",p.id,base));
          const center=part.box.center,pivot=p.p.pivot?vec(e.prop(id,"pivot",p.id,base)):center;
          const landing=placement?.matrix??move(center);
          const offset=placement&&!p.p.pos?pos.map((x,i)=>x-placement.position[i]):pos;
          matrix=chain(matrix,landing,move(offset),opPose(e,id,p.id,base),move(negate(pivot)));
        }
        return [{outline:g.outline,matrix,parts:ids,glyph:g.index,fill:g.fill,box:g.box,baseline:g.baseline}];
      });
    });
  }
  plateToOutput(e:Evaluation,id:string):M4{
    const parent=e.parent(id);
    if(!parent)return ident();
    if(e.node(parent).p.mode!=="plate")return this.plateToOutput(e,parent);
    const [w,h]=vec(e.prop(parent,"size"),2);
    const b=bounds(this.outline(e,{handle:parent}));
    return chain(this.plateToOutput(e,parent),this.matrix(e,parent),scale(b.width/w,b.height/h),translate(-w/2,-h/2));
  }
  box(e:Evaluation,h:Handle,base:boolean):Datum {
    const id=h.handle,n=e.node(id);
    return e.memo(id+"/bounds/"+h.part+"/"+base,()=>{
      if(n.slots||n.op==="group"&&n.p.mode!=="plate"){
        const ids=n.slots?.map(s=>s.ref)??(this.session.byParent.get(id)??[]).map(n=>n.id);
        return unionBoxes(ids.map(x=>this.box(e,{handle:x},base) as Box));
      }
      const pieces=this.pieces(e,h,base);
      const depth=base||n.p.extrusion===undefined?0:e.number(id,"extrusion");
      const parent=base?ident():this.plateToOutput(e,id);
      const b=unionBoxes(pieces.map(p=>clipMesh(mul(parent,p.matrix),p.outline,depth)));
      const [w,height]=e.format.size;
      const clipped=box(Math.min(w,Math.max(0,b.left)),Math.min(height,Math.max(0,b.top)),Math.max(0,Math.min(w,b.right)),Math.max(0,Math.min(height,b.bottom)));
      const active=base||contains(e.window(id),e.t);
      const metrics:Record<string,Datum>={...b,ink:b,clipped,active,offscreen:!clipped.width||!clipped.height,hidden:!active||e.prop(id,"opacity")===0,
        basis:base?e.parent(id)??"canvas":"output",matrix:this.matrix(e,id,base)};
      if(n.op==="compose.text"){
        const l=e.layout(id,base),p=h.part&&e.project.parts[h.part],measured=p?select(l,p.kind,p.index):l;
        metrics.advance=measured.advance;
        const matrix=mul(parent,pieces[0]?.matrix??this.matrix(e,id,base));
        if(point4(matrix,0,measured.baseline)[3]>0)metrics.baseline=project(matrix,0,measured.baseline)[1];
        metrics.em=l.size;
      }
      return metrics;
    });
  }
}
