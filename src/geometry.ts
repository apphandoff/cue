import {address} from "./direct.js";
import {atDepth,depthView,type XYZ} from "./depth.js";
import {distribution} from "./distribution.js";
import {type Evaluation} from "./evaluation.js";
import type {Visual,NodeOf,Style} from "./graph.js";
import type {Part} from "./project.js";
import type {Pair} from "./media/index.js";
import {box,bounds,parsePath,shapeOutline,select,unionBoxes,mesh,transform,type Outline,type Box} from "./ink/index.js";
import {chain,ident,inverse,inv3,mul,mul3,plane,point4,project,projective,perspective,rotX,rotY,rotZ,scale,translate,type M4} from "./renderer/mat.js";
import {observation} from "./observations.js";
import {fail} from "./errors.js";
import {hash} from "./io.js";

export interface Piece {outline:Outline;box:Box;matrix:M4;parts:Part[];glyph?:number}
export interface Fit {size:Pair;uv:[number,number,number,number];source:Pair}
const pose=(n:Style)=>{
  const k=n.scale??1, s=typeof k==="number"?[k,k]:k;
  return chain(rotZ(n.rotation??0),rotY(n.yaw??0),rotX(n.tilt??0),scale(s[0],s[1]));
};
const shift=(p:Pair,k=1)=>translate(p[0]*k,p[1]*k);
export function magnification(matrix:M4,b:Box){
  const widths:number[]=[];
  for(const x of [b.left,b.right])for(const y of [b.top,b.bottom]){
    const [a,c,,w]=point4(matrix,x,y);
    if(w<=1e-4)continue;
    for(const k of [0,4])widths.push(Math.hypot(matrix[k]*w-matrix[k+3]*a,matrix[k+1]*w-matrix[k+3]*c)/(w*w));
  }
  return Math.max(1/64,...widths);
}
export function projectedBounds(m:M4,outline:Outline,extrusion=0) {
  if(!extrusion&&Math.abs(m[3])+Math.abs(m[7])<1e-12&&m[15]>0)
    return bounds(transform(outline,[m[0]/m[15],m[1]/m[15],m[4]/m[15],m[5]/m[15],m[12]/m[15],m[13]/m[15]]));
  const positions=mesh(outline,{scale:magnification(m,bounds(outline)),extrusion}).positions;
  let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity;
  for(let i=0;i<positions.length;i+=3) {
    const [x,y]=project(m,positions[i],positions[i+1],positions[i+2]);
    l=Math.min(l,x);t=Math.min(t,y);r=Math.max(r,x);b=Math.max(b,y);
  }
  return l<Infinity?box(l,t,r,b):box(0,0,0,0);
}
export function camera(e:Evaluation,id:string) {
  return e.memo("camera/"+id,()=>{
    const c=e.node(id);
    if(c.type==="reconstruct"){
      const {w,h,f,basisID}=depthView(e,id),source=e.node(c.clip);
      if(source.type!=="video")fail("video_required","A view needs a video.",{node:id});
      // K projects into upright source UV, then inherit the plate crop and lock.
      const matrix=mul(sourceMatrix(e,source),perspective(f/w,f/h,.5,.5));
      return {id,focal:f,pose:ident(),matrix,shutter:0,basisID};
    }
    if(c.type!=="camera")fail("camera_required","Expected an authored camera.",{node:id});
    const f=c.focal??e.format.size[0], [w,h]=e.format.size;
    const pose=chain(translate(...(c.position??[0,0,0] as [number,number,number])),rotZ(c.rotation??0),rotY(c.yaw??0),rotX(c.tilt??0));
    return {id,focal:f,pose,matrix:mul(perspective(f,f,w/2,h/2),inverse(pose)),shutter:c.shutter??0};
  });
}
// M = K * modelView in homogeneous pixels (x, y, w). WebGL's column-major
// upload transposes this row-major inverse, including nonuniform scales.
export function normalMatrix(e:Evaluation,id:string,m:M4){
  const c=camera(e,id);
  const basis=(a:M4)=>[a[0],a[4],a[8],a[1],a[5],a[9],a[3],a[7],a[11]];
  return mul3(inv3(basis(m)),basis(mul(c.matrix,c.pose)));
}
export function cameraPoint(e:Evaluation,id:string,point:[number,number,number]) {
  const [x,y,,Z]=point4(camera(e,id).matrix,...point);
  if(Z<=.0001)fail("behind_camera","The point lies behind the eye.",{node:id,observed:Z});
  return {xy:[x/Z,y/Z],Z};
}
function parent(e:Evaluation,n:Visual) {
  if(!n.parent)return;
  const p=e.node(n.parent);
  if(p.type!=="group")fail("group_required","A parent must be a group.",{node:n.id,observed:n.parent});
  return p;
}
export function cameraID(e:Evaluation,n:Visual):string|undefined {
  return e.memo("cameraID/"+n.id,()=>{
    const p=parent(e,n);
    return n.camera??(p&&p.mode!=="plate"?cameraID(e,p):undefined)??n.at_depth?.scene??n.follow?.scene??n.depth_occlusion?.scene;
  });
}
function parentSize(e:Evaluation,n:Visual):Pair {
  const p=parent(e,n);
  return p?p.size??parentSize(e,p):e.format.size;
}
type View=NodeOf<"video"|"compose.video">;
export function fit(e:Evaluation,n:View|NodeOf<"image">):Fit {
  return e.memo("fit/"+n.id,():Fit=>{
    const occurrence=n.type==="compose.video"?e.p.nodes[n.clip]:n;
    if(!occurrence||!(occurrence.type==="video"||occurrence.type==="image"&&n.type==="image"))
      fail("video_required","A live view requires a video occurrence.",{node:n.id});
    const asset=e.p.assets[occurrence.asset],source=n.type==="image"?asset?.image?.size:asset?.video?.displaySize;
    if(!source)fail("media_kind","Use a registered asset of the requested kind.",{node:n.id,observed:occurrence.asset});
    if(n.width&&n.size)fail("fit_conflict","Choose size or width.",{node:n.id});
    const [sw,sh]=source;
    const [w,h]=n.size??(n.width?[n.width,n.width*sh/sw]:parentSize(e,n));
    const k=(n.fit==="contain"?Math.min:Math.max)(w/sw,h/sh),dw=sw*k,dh=sh*k;
    if(n.fit==="contain")return {size:[dw,dh],uv:[0,0,1,1],source};
    return {size:[w,h],uv:[(1-w/dw)/2,(1-h/dh)/2,w/dw,h/dh],source};
  });
}
function plateSize(n:NodeOf<"group">):Pair {
  if(!n.size)fail("plate_size","A plate needs an explicit pixel size.",{node:n.id});
  return n.width?[n.width,n.width*n.size[1]/n.size[0]]:n.size;
}
export function outline(e:Evaluation,n:Exclude<Visual,NodeOf<"text">>):Outline {
  const size=n.type==="group"?plateSize(n):n.type==="shape"?n.size:fit(e,n).size;
  const width=n.type==="shape"?n.width:undefined;
  const radius=n.type==="group"?undefined:n.radius;
  const type=n.type==="shape"?n.geometry:"rect";
  if(type.endsWith(".outline")){
    const {owner,part}=address(e.p,type);
    if(!part)fail("text_required","Select a text outline.",{node:n.id});
    const ink=select(e.session.layout(owner),part.kind,part.index).outline;
    return shapeOutline(ink,{size,width,radius});
  }
  return e.session.cached("outline/"+hash([type,size,width,radius]),()=>{
    const geometry=type==="rectangle"?"rect":type==="rect"||type==="ellipse"?type:parsePath(type);
    return shapeOutline(geometry,{size,width,radius});
  });
}
type Rule=NonNullable<ReturnType<typeof distribution>>;
function offset(e:Evaluation,n:Visual,basis:M4,rule:Rule):XYZ {
  const cam=cameraID(e,n);
  if(!cam&&(rule.position[2]!==0||rule.rule==="orbit"))
    fail("camera_required","Spatial distributions need a camera.",{node:n.id});
  let [x,y,d]=rule.position;
  if(rule.rule==="orbit"&&cam){
    const [cx,cy,cz]=rule.center;
    const toParent=mul(inverse(basis),camera(e,cam).pose);
    const [dx,dy,dz]=point4(toParent,x-cx,y-cy,d-cz,0);
    x=cx+dx;y=cy+dy;d=cz+dz;
  }
  return [x,y,d];
}
function orient(e:Evaluation,n:Visual,local:M4,rule:Rule){
  const cam=cameraID(e,n);
  if(cam&&(rule.facing==="camera"||rule.facing==="tangent"&&rule.rule==="orbit")){
    // Billboarding changes axes only. Preserve the distributed center and
    // inherited scale, including the optical depth of each member.
    const axes=camera(e,cam).pose;
    for(const k of [0,4,8]){
      const length=Math.hypot(local[k],local[k+1],local[k+2]);
      for(let j=0;j<3;j++)local[k+j]=axes[k+j]*length;
    }
  }
  if(rule.facing==="tangent"){
    const [x,y,d]=rule.tangent;
    local=chain(local,rotZ(rule.angle),rotY(-Math.atan2(d,Math.hypot(x,y))*180/Math.PI));
  }
  return local;
}
/** Local placement, including the same track-to-plane solve used for the draw. */
export function placement(e:Evaluation,n:Visual) {
  return e.memo("placement/"+n.id,()=>{
    const cam=cameraID(e,n),size=parentSize(e,n),canvas=n.type==="group"&&(!n.mode||n.mode==="canvas");
    const pivot:Pair=n.pivot??(canvas&&!cam?[(n.size??size)[0]/2,(n.size??size)[1]/2]:[0,0]);
    const p=parent(e,n);
    const basis=p&&p.mode!=="plate"?world(e,p):ident();
    const rule=distribution(e,n);
    let position:Pair=n.position??(cam||rule||n.pin?[0,0]:[size[0]/2,size[1]/2]),z=n.z??0;
    if(rule){
      const [x,y,d]=offset(e,n,basis,rule);
      position=[position[0]+x,position[1]+y];z+=d;
    }
    if(n.at_depth){
      const anchor=atDepth(e,n.at_depth.track,n.at_depth.scene);
      const [x,y,depth]=point4(inverse(basis),...anchor.position);
      position=[position[0]+x,position[1]+y];z+=depth;
    }
    let transport:M4|undefined;
    if(n.follow){
      const f=n.follow,current=anchorInParent(e,n),ref=f.ref;
      const prior=f.axes==="similarity"||ref!==undefined&&!f.offset?
        e.session.cached("anchorRef/"+n.id,()=>{
          const start=ref!==undefined?e.session.time(ref):e.session.window(n.id)[0],r=e.session.at(start);
          return anchorInParent(r,r.visual(n.id));
        }):undefined;
      const {point}=current;
      let [x,y,d=0]=f.offset??n.position??[0,0];
      if(!f.offset&&ref!==undefined&&prior){
        x=position[0]-prior.point[0];y=position[1]-prior.point[1];d=z-prior.point[2];
      }
      if(f.axes==="similarity"&&prior){
        const k=current.scale/prior.scale;
        transport=chain(rotZ(current.angle-prior.angle),scale(k,k));
        [x,y]=project(transport,x,y);
      }
      position=[point[0]+x,point[1]+y];z=point[2]+d;
    }
    return {basis,pivot,position,z,rule,transport};
  });
}
function world(e:Evaluation,n:Visual):M4 {
  return e.memo("world/"+n.id,()=>{
    const {basis,pivot,position,z,rule,transport}=placement(e,n);
    let local=mul(basis,translate(...position,z));
    if(rule)local=orient(e,n,local,rule);
    return chain(local,transport??ident(),pose(n),shift(pivot,-1));
  });
}
export function pinnedPlane(source:M4,h:number[],b:Box,local:M4,id:string) {
  if(!(b.width>0&&b.height>0))fail("ink_empty","A pin needs a nonempty ink box.",{node:id});
  const m=chain(source,projective(h),translate(.5,.5),scale(1/b.width,1/b.height),local);
  if(!m.every(Number.isFinite)||[b.left,b.right].some(x=>[b.top,b.bottom].some(y=>point4(m,x,y)[3]<=0)))
    fail("surface_lost","The pinned artwork crosses the projection horizon.",{node:id},3);
  return m;
}
export function matrix(e:Evaluation,n:Visual,locked=true):M4 {
  return e.memo("matrix/"+n.id+"/"+locked,()=>{
    if(n.pin){
      if(n.type==="group"||cameraID(e,n)||n.follow||n.at_depth||e.session.distributions.has(n.id))
        fail("placement_conflict","Pin a 2D graphic or video to one surface.",{node:n.id});
      const {track,view}=n.pin,a=observation(e,track),h=a.sample.H;
      if(!h)fail("surface_required","Pin needs a planar track.",{node:n.id,observed:track});
      const v=attachmentView(e,n,a.clip,view),box=n.type==="text"?e.session.layout(n.id).box:bounds(outline(e,n));
      const local=chain(shift(n.position??[0,0]),pose(n),shift(n.pivot??box.center,-1));
      const source=mul(projective(inv3(plane(plateToOutput(e,n)))),sourceMatrix(e,v,locked));
      return pinnedPlane(source,h,box,local,n.id);
    }
    const cam=cameraID(e,n);
    let m=world(e,n);
    // P * inverse(C) * G = P * inverse(inverse(G) * C). Keep the
    // homogeneous optical Z of every child all the way to rasterization.
    if(cam)m=mul(camera(e,cam).matrix,m);
    if(n.type==="video"&&n.lock&&locked)m=mul(lock(e,n),m);
    return m;
  });
}
export function sourceMatrix(e:Evaluation,n:View,locked=true):M4 {
  const {size:[w,h],uv:[x,y,u,v]}=fit(e,n);
  return chain(plateToOutput(e,n),matrix(e,n,locked),translate(-w/2,-h/2),scale(w/u,h/v),translate(-x,-y));
}
export function tracked(e:Evaluation,id:string,locked=true) {
  const obs=observation(e,id),v=e.node(obs.clip);
  if(!obs.sample.uv||v.type!=="video")fail("track_required","A positional track is required.",{node:id});
  return {...obs,xy:project(sourceMatrix(e,v,locked),...obs.sample.uv)};
}
/** Pick the actual on-canvas occurrence, preserving the crop of a local live view. */
function attachmentView(e:Evaluation,n:Visual,clip:string,view?:string):View {
  const choices=(e.session.children.get(n.parent??"")??[]).filter(x=>x.id!==n.id&&
    (x.type==="compose.video"&&x.clip===clip||x.type==="video"&&x.id===clip&&x.show!==false)&&e.activeAt(x.id));
  if(!view&&choices.length>1)
    fail("view_ambiguous","Choose the attachment view.",{node:n.id,observed:choices.map(x=>x.id)});
  const id=view??choices[0]?.id??clip,v=e.node(id);
  if(!(v.type==="video"&&v.id===clip||v.type==="compose.video"&&v.clip===clip)||!e.activeAt(id)||id===n.id)
    fail("view_required","Choose a live view of the tracked clip.",{node:n.id,observed:id,project:[e.t,e.t]});
  return v;
}
function anchorInParent(e:Evaluation,n:Visual) {
  const {track,scene,axes,view}=n.follow!,a=observation(e,track);
  const {uv,scale=0,axes:frame}=a.sample;
  if(!uv)fail("track_required","Follow needs a positional track.",{node:n.id});
  const p=parent(e,n),basis=p&&p.mode!=="plate"?world(e,p):ident(),cam=cameraID(e,n);
  let point:XYZ;
  if(scene){
    const [x,y,z]=point4(inverse(basis),...atDepth(e,track,scene).position);
    point=[x,y,z];
  }else{
    const v=attachmentView(e,n,a.clip,view),xy=project(sourceMatrix(e,v),...uv),z=n.z??0;
    const toScreen=chain(plateToOutput(e,n),cam?camera(e,cam).matrix:ident(),basis,translate(0,0,z));
    try {point=[...project(projective(inv3(plane(toScreen))),...xy),z]}
    catch {fail("follow_projection","Cannot project this track onto the authored plane.",{node:n.id})}
  }
  if(axes==="similarity"&&(!frame||!(scale>0)))
    fail("track_gap","The track lacks similarity axes.",{node:n.id,requestId:track,project:[e.t,e.t]},3);
  return {point,scale,angle:frame?Math.atan2(frame[2],frame[0])*180/Math.PI:0};
}
function lock(e:Evaluation,n:NodeOf<"video">):M4 {
  return e.memo("lock/"+n.id,()=>{
    const {track,anchor,zoom=1,strength=1}=n.lock!;
    const {xy,clip}=tracked(e,track,false);
    if(clip!==n.id)fail("basis_mismatch","The lock track belongs to a different occurrence.",{node:n.id});
    const [w,h]=e.format.size, [sw,sh]=fit(e,n).size;
    const zoomed=chain(translate(w/2,h/2),scale(zoom,zoom),translate(-w/2,-h/2));
    const [x,y]=project(zoomed,...xy);
    const m=mul(translate(strength*(anchor[0]-x),strength*(anchor[1]-y)),zoomed);
    const inv=inverse(mul(m,matrix(e,n,false)));
    const corners=[[0,0],[w,0],[0,h],[w,h]].map(([x,y])=>project(inv,x,y));
    if(corners.some(([x,y])=>Math.abs(x)>sw/2+.001||Math.abs(y)>sh/2+.001))
      fail("crop_unsupported","The lock would expose a source border.",{node:n.id,project:[e.t,e.t],observed:{corners,zoom},
        repair:"Increase lock.zoom or move the lock anchor closer to the tracked position."},3);
    return m;
  });
}
/** Resolve fill and stroke only. Opacities and filters stay on the individual
 * stack layers so overlapping strokes and glyphs blend before group effects. */
export function pigment(e:Evaluation,n:NodeOf<"text"|"shape">,parts:Part[]=[],glyph?:number){
  const fill=n.type==="text"&&glyph!==undefined?e.session.layout(n.id).glyphs[glyph].fill:undefined;
  const style=parts.reduce<Style>((style,x)=>({...style,...e.style(x)}),fill?{...n,fill}:n);
  const weight=style.weight??(style.stroke?1:0);
  return {weight,stroke:style.stroke??(weight?"#000000":undefined),fill:style.fill??"#FFFFFF"};
}
export function pieces(e:Evaluation,n:Visual,selected?:Part):Piece[] {
  return e.memo("pieces/"+n.id+"/"+(selected?selected.kind+selected.index:""),()=>{
    const m=matrix(e,n);
    if(n.type!=="text") {
      const path=outline(e,n);
      return [{matrix:m,outline:path,box:bounds(path),parts:[]}];
    }
    const l=e.session.layout(n.id),parts=[...(e.session.parts.get(n.id)??[])];
    if(selected&&!parts.some(p=>p.id===selected.id))parts.push(selected);
    const rank={word:0,char:1,glyph:2};
    const selections=parts.sort((a,b)=>rank[a.kind]-rank[b.kind]).map(p=>({part:p,item:select(l,p.kind,p.index)}));
    const limit=selected&&selections.find(x=>x.part.id===selected.id)!.item;
    // Place the measured ink center once per logical member. All its glyphs
    // retain their original advances, kerning and relative offsets.
    const group=e.session.distributions.get("@"+n.id);
    function member(rank:number){
      return e.memo("member/"+n.id+"/"+rank,()=>{
        const center=l[group!.selection!][rank].box.center;
        const rule=distribution(e,n,{...group!,rank})!;
        const basis=world(e,n),local=mul(basis,translate(...offset(e,n,basis,rule)));
        return chain(m,inverse(basis),orient(e,n,local,rule),shift(center,-1));
      });
    }
    return l.glyphs.flatMap(g=>{
      if(!g.outline.contours.length||limit&&!limit.glyphs.includes(g.index))return [];
      const index=group?.selection==="words"?g.word:g.range[0];
      let matrix=group&&index!==null?member(index):m;
      const parts:Part[]=[];
      for(const {part,item} of selections)if(item.glyphs.includes(g.index)){
        const style=e.style(part),center=item.box.center;
        parts.push(part);
        matrix=chain(matrix,shift(center),shift(style.position??[0,0]),pose(style),shift(style.pivot??center,-1));
      }
      return [{outline:g.outline,box:g.box,matrix,parts,glyph:g.index}];
    });
  });
}
export function plateToOutput(e:Evaluation,n:Visual):M4 {
  const p=parent(e,n);
  if(!p)return ident();
  if(p.mode!=="plate")return plateToOutput(e,p);
  const [w,h]=p.size!,[u,v]=plateSize(p);
  return chain(plateToOutput(e,p),matrix(e,p),scale(u/w,v/h),translate(-w/2,-h/2));
}
export function boundsAt(e:Evaluation,n:Visual,part?:Part):Box {
  if(n.type==="group"&&n.mode!=="plate")
    return unionBoxes((e.session.children.get(n.id)??[]).filter(x=>e.activeAt(x.id)).map(x=>boundsAt(e,e.visual(x.id))));
  const m=plateToOutput(e,n);
  return unionBoxes(pieces(e,n,part).map(p=>projectedBounds(mul(m,p.matrix),p.outline,"extrusion" in n?n.extrusion:0)));
}
