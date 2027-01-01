import {cuts} from "./editorial.js";
import {optics} from "./optical.js";
import {depthView} from "./depth.js";
import {Session,type Evaluation} from "./evaluation.js";
import {cameraID,camera,pieces,pigment,fit,magnification,normalMatrix,type Piece} from "./geometry.js";
import {address} from "./direct.js";
import {linear,visible,type Visual,type Style,type NodeOf} from "./graph.js";
import {expandedCoverage,mesh,select} from "./ink/index.js";
import {type Layer,type Draw,type Mesh,type Paint,type Filter,type FramePlan,type Exposure,type Subject} from "./renderer/plan.js";
import {type Pair,type SampleRef,sampleAt} from "./media/index.js";
import {fail} from "./errors.js";
import {cmp,add,sub,mul,div,max,min,rat,tick,frame,value,decimal,type Rat} from "./clock.js";
import {type RGBA} from "./color.js";
import {hash,sha} from "./io.js";
import {ident,nearestZ,project} from "./renderer/mat.js";
import {orderPlanes} from "./renderer/planes.js";
import {observation} from "./observations.js";
import type {Part} from "./project.js";

const WHITE:RGBA=[1,1,1,1];
const rgba=(c:string|{linear:RGBA}):RGBA=>typeof c==="string"?linear(c):c.linear;
const solid=(c:RGBA):Paint=>({top:c,bottom:c});
export interface FrameBundle {plan:FramePlan;meshes:Map<string,Mesh>}
const meshIDs=new WeakMap<Mesh,string>();
function identity(m:Mesh) {
  let id=meshIDs.get(m);
  if(!id){id=hash([sha(m.positions),sha(m.normals)]);meshIDs.set(m,id)}
  return id;
}
function filters(v:Style|Visual,seed:number):Filter[] {
  const out:Filter[]=[];
  if(v.blur)out.push({op:"blur",sigma:v.blur});
  if(v.glow)out.push({op:"glow",strength:v.glow.strength,sigma:v.glow.spread});
  if("grade" in v&&v.grade)out.push({op:"grade",exposure:v.grade.exposure??0,contrast:v.grade.contrast??1,saturation:v.grade.saturation??1});
  if("grain" in v&&v.grain)out.push({op:"grain",rms:v.grain,seed:v.grainSeed??seed});
  if("shadow" in v&&v.shadow)out.push({op:"shadow",sigma:v.shadow.blur,offset:v.shadow.offset,color:rgba(v.shadow.color)});
  return out;
}
function combine(id:string,layers:Layer[],opacity:number,filters:Filter[]):Layer {
  if(!filters.length&&layers.length===1&&layers[0].op==="draw")return {...layers[0],opacity:layers[0].opacity*opacity};
  return {op:"stack",id,layers,opacity,filters};
}
// Preserve the band after BSP sorting splits an unbound group into its planes.
function withBand(layer:Layer,band:number):Layer {
  if(layer.op==="draw")return {...layer,band};
  if(layer.op==="clip")return {...layer,layer:withBand(layer.layer,band)};
  return {...layer,layers:layer.layers.map(l=>withBand(l,band))};
}
function surface(e:Evaluation,n:Visual){
  for(let v=n;v.parent;){
    v=e.visual(v.parent);
    if(v.type==="group"&&v.mode==="plate")return v;
  }
}
export class Picture {
  private meshes=new Map<string,Mesh>();
  private sources=new Map<string,SampleRef>();
  private subjects=new Map<string,Subject>();
  private renderSize:Pair;
  constructor(readonly session:Session){this.renderSize=session.p.format.size}
  // Route a nested attachment to the occurrence (or live picture of it)
  // on the same drawing surface. Unbound/canvas groups preserve that surface.
  private attachments(e:Evaluation) {
    return e.memo("attachments",()=>{
      const map=new Map<string,Visual[]>();
      const hosts=this.session.list.filter(n=>n.type==="video"&&n.show!==false||n.type==="compose.video");
      for(const item of this.session.list)if(visible(item)&&(item.behind||item.depth_occlusion)&&e.activeAt(item.id)){
        const n=e.visual(item.id),matte=e.node(n.behind??n.depth_occlusion!.subject);
        if(matte.type!=="matte")fail("matte_required","Behind needs a subject.",{node:n.id});
        const plate=surface(e,n);
        const views=hosts.filter(v=>(v.type==="video"?v.id:v.type==="compose.video"?v.clip:null)===matte.clip&&
          visible(v)&&(!n.view||n.view===v.id)&&e.activeAt(v.id)&&surface(e,v)===plate);
        const siblings=views.filter(v=>visible(v)&&v.parent===n.parent);
        const matches=siblings.length?siblings:views;
        if(!matches.length)fail("matte_gap","No active picture of this subject on the drawing surface.",{node:n.id,project:[e.t,e.t]},3);
        if(matches.length>1)fail("view_required","Choose a view of this subject.",{node:n.id,observed:matches.map(v=>v.id)});
        const key=matches[0].id;
        if(!map.has(key))map.set(key,[]);
        map.get(key)!.push(n);
      }
      return map;
    });
  }
  private subject(e:Evaluation,v:NodeOf<"video"|"compose.video">,id:string,art:Visual[]):Draw["split"] {
    const {artifact,sample,ref,clip}=observation(e,id);
    const matte=sample.planes?.matte;
    if(clip!==(v.type==="video"?v.id:v.clip)||!matte||matte.dtype!=="u8"||matte.channels!==1)
      fail("matte_gap","Prepare a subject alpha for this frame.",{node:id,requestId:id,project:[e.t,e.t],observed:ref.pts},3);
    const key="subject/"+matte.digest;
    this.subjects.set(key,{key,artifact:artifact.digest,pts:ref.pts,matte});
    const flat=art.filter(n=>n.behind),cards=art.filter(n=>n.depth_occlusion);
    const size=surface(e,v)?.size??e.format.size;
    const behind=flat.length?this.compose(e,flat,size,false,v):undefined;
    if(!cards.length)return {key,behind};
    const {scene,band}=cards[0].depth_occlusion!,view=depthView(e,scene);
    if(view.clip!==clip||view.ref.pts!==ref.pts)
      fail("basis_mismatch","Subject and scene must share one source presentation.",{node:scene});
    if(cards.some(n=>n.depth_occlusion!.scene!==scene))
      fail("basis_mismatch","Depth-gated artwork must share the same view.",{node:id});
    const depth="depth/"+view.z.digest;
    this.subjects.set(depth,{key:depth,artifact:view.artifact.digest,pts:ref.pts,z:view.z});
    const layers=orderPlanes(cards.map(n=>withBand(this.attached(e,n,v),n.depth_occlusion!.band)),size,e.t,true);
    return {key,behind,crossing:{layers,depth,band}};
  }
  // The host paints common ancestors once. Keep the effects and opacity of
  // the intervening groups even when their child moved to a subject pass.
  private attached(e:Evaluation,n:Visual,host:Visual){
    const common=new Set<string>();
    for(let v=host;v.parent;v=e.visual(v.parent))common.add(v.parent);
    let layer=this.object(e,n);
    for(let v=n;v.parent&&!common.has(v.parent);){
      v=e.visual(v.parent);
      layer=combine(v.id,[layer],v.opacity??1,this.effects(e,v,false));
    }
    return layer;
  }
  private draw(e:Evaluation,n:Visual,p:Piece,paint:Paint,weight=0,mask=false):Draw|undefined {
    const m=p.matrix,b=p.box,r=weight/2;
    const left=b.left-r,right=b.right+r,top=b.top-r,bottom=b.bottom+r;
    const spatial=cameraID(e,n),extrusion="extrusion" in n?n.extrusion??0:0;
    const bounds:Draw["bounds"]=[left,top,right-left||1,bottom-top||1];
    if(spatial&&nearestZ(m,bounds,extrusion)<=.0001)
      fail("behind_camera","The surface crosses the eye plane.",{node:n.id,project:[e.t,e.t]});
    const data=mesh(p.outline,{scale:magnification(m,p.box)*this.renderSize[0]/e.format.size[0],extrusion,weight:weight||undefined,
      trim:weight&&n.type==="shape"?n.trim:undefined});
    if(!data.vertexCount)return;
    const key=identity(data);this.meshes.set(key,data);
    const lens=mask?undefined:optics(e,n,this.subjects);
    return {op:"draw",...lens?{optics:lens}:{},id:n.id,part:p.parts.at(-1)?.id,mesh:key,matrix:m,paint,opacity:1,
      ...(spatial&&(extrusion||lens?.lights.length)?{extrusion,normalMatrix:normalMatrix(e,spatial,m)}:{}),bounds};
  }
  private ink(e:Evaluation,n:NodeOf<"text"|"shape">,items:Piece[],mask:boolean,depth=0):Layer[] {
    const out:Layer[]=[];
    for(let i=0;i<items.length;) {
      const p=items[i],part=p.parts[depth];
      if(part) {
        let j=i+1;
        while(j<items.length&&items[j].parts[depth]?.id===part.id)j++;
        const style=e.style(part);
        out.push(combine(part.id,this.ink(e,n,items.slice(i,j),mask,depth+1),mask?1:style.opacity??1,
          mask?[]:filters(style,e.format.seed)));
        i=j;continue;
      }
      const {weight,stroke,fill}=pigment(e,n,p.parts,p.glyph);
      const paint=(value:NonNullable<Style["fill"]>|{linear:RGBA},weight?:number)=>{
        let ink:Paint;
        if(typeof value==="string"||"linear" in value)ink=solid(rgba(value));
        else if("gradient" in value){
          ink={top:rgba(value.gradient[0]),bottom:rgba(value.gradient[1])};
          if(n.type==="text"){
            const layout=e.session.layout(n.id),key=weight?"stroke":"fill";
            const part=p.parts.slice().reverse().find(part=>e.style(part)[key]===value);
            const b=part?select(layout,part.kind,part.index).box:layout.box;
            ink.local=[b.left,b.top,b.width||1,b.height||1];
          }
        }
        else{
          const ref=e.source(value.picture);
          this.sources.set(ref.key,ref);
          ink={...solid(WHITE),image:ref.key,screen:true};
        }
        if(ink.top[3]===0&&ink.bottom[3]===0)return;
        const draw=this.draw(e,n,p,mask?solid(WHITE):ink,weight,mask);
        if(draw)out.push(draw);
      };
      if(weight)paint(stroke!,weight);
      paint(fill); i++;
    }
    return out;
  }
  object(e:Evaluation,n:Visual,mask=false,part?:Part,art:Visual[]=[]):Layer {
    return e.memo("layer/"+JSON.stringify([n.id,mask,part?.kind,part?.index,art.map(x=>x.id)]),()=>this.build(e,n,mask,part,art));
  }
  private build(e:Evaluation,n:Visual,mask:boolean,part:Part|undefined,art:Visual[]):Layer {
    if(!e.activeAt(n.id))fail(mask?"mask_inactive":"occurrence_inactive","Inactive picture during this edit.",{node:n.id,project:[e.t,e.t]});
    let layers:Layer[];
    if(n.type==="group"&&n.mode!=="plate")layers=this.children(e,n.id,!!cameraID(e,n));
    else if(n.type==="text"||n.type==="shape")layers=this.ink(e,n,pieces(e,n,part),mask);
    else {
      const p=pieces(e,n)[0],draw=this.draw(e,n,p,solid(WHITE),0,mask);
      if(!draw)fail("ink_empty","The picture has no visible surface.",{node:n.id});
      if(n.type==="group")draw.plate={size:n.size!,layers:this.children(e,n.id)};
      else {
        const ref=n.type==="image"?sampleAt(e.session.dir,e.p.assets[n.asset],e.t):e.source(n.type==="video"?n.id:n.clip);
        this.sources.set(ref.key,ref);
        draw.paint={...draw.paint,image:ref.key,uv:fit(e,n).uv};
        const cutout=n.type==="video"?n.cutout:undefined;
        if(n.type!=="image"&&(cutout||art.length))draw.split=this.subject(e,n,cutout??art[0].behind??art[0].depth_occlusion!.subject,art);
      }
      layers=[draw];
    }
    if(mask&&cameraID(e,n))layers=orderPlanes(layers,e.format.size,e.t);
    return combine(n.id,layers,mask?1:n.opacity??1,this.effects(e,n,mask));
  }
  private effects(e:Evaluation,n:Visual,mask:boolean) {
    const effects=mask?[]:filters(n,e.format.seed);
    if(n.mask){
      const a=address(e.p,n.mask.source);
      effects.push({op:"mask",source:this.object(e,e.visual(a.owner),true,a.part),invert:n.mask.invert??false});
    }
    return effects;
  }
  private coverage(e:Evaluation,keep:string,expand:number,size:Pair):Layer {
    const {owner,part}=address(e.p,keep),n=e.visual(owner);
    const mask=this.object(e,n,true,part);
    if(!expand)return mask;
    const triangles:Pair[][]=[];
    const collect=(l:Layer)=>{
      if(l.op==="stack"&&!l.filters.length){l.layers.forEach(collect);return}
      if(l.op!=="draw"||l.plate||l.paint.image)
        fail("coverage_required","Nonzero expansion needs vector coverage.",{node:owner,address:keep});
      const points=this.meshes.get(l.mesh)!.positions;
      const at=(k:number)=>project(l.matrix,points[k],points[k+1],points[k+2]);
      for(let k=0;k<points.length;k+=9)triangles.push([at(k),at(k+3),at(k+6)]);
    };
    collect(mask);
    const data=expandedCoverage(triangles,expand,this.renderSize[0]/e.format.size[0]);
    if(!data.vertexCount)return combine(owner,[],1,[]);
    const key=identity(data);
    this.meshes.set(key,data);
    return {op:"draw",id:owner,matrix:ident(),mesh:key,bounds:[0,0,...size],paint:solid(WHITE),opacity:1};
  }
  private compose(e:Evaluation,nodes:Visual[],size:Pair,inCamera=false,host?:Visual):Layer[] {
    const layers:Layer[]=[],attachments=this.attachments(e);
    const cuts=new Map<string,Filter>(),hidden=new Set<string>();
    const draw=(n:Visual)=>host?this.attached(e,n,host):this.object(e,n,false,undefined,attachments.get(n.id));
    for(const cut of this.session.list)if(cut.type==="transition"&&nodes.some(n=>n.id===cut.a||n.id===cut.b)){
      const start=this.session.time(cut.at),end=this.session.time(cut.until);
      if(cmp(e.t,end)>=0){hidden.add(cut.a);continue}
      hidden.add(cut.b);
      if(cmp(e.t,start)<0)continue;
      const tr=e.node(cut.id) as typeof cut;
      const keep=tr.keep?this.coverage(e,tr.keep,tr.expand??0,size):undefined;
      cuts.set(cut.a,{op:"transition",b:draw(e.visual(cut.b)),keep,tint:rgba(tr.tint??"#ffffff"),
        mix:tr.mix??0,progress:value(div(sub(e.t,start),sub(end,start)))});
    }
    if(hidden.size)nodes=nodes.filter(n=>!hidden.has(n.id));
    for(let i=0;i<nodes.length;){
      const id=cameraID(e,nodes[i]),run:Layer[]=[];
      do{
        const n=nodes[i++],cut=cuts.get(n.id),picture=draw(n);
        run.push(cut?combine(n.id,[picture],1,[cut]):picture);
      }while(id&&i<nodes.length&&cameraID(e,nodes[i])===id);
      // A flat overlay or a change of camera starts a new composition space.
      layers.push(...(id&&!inCamera?orderPlanes(run,size,e.t):run));
    }
    return layers;
  }
  children(e:Evaluation,parent:string,inCamera=false):Layer[] {
    const nodes=(this.session.children.get(parent)??[]).filter(n=>!n.behind&&!n.depth_occlusion&&
      !(n.type==="video"&&n.show===false)&&e.activeAt(n.id)).map(n=>e.visual(n.id));
    const size=nodes.length?surface(e,nodes[0])?.size??e.format.size:e.format.size;
    return this.compose(e,nodes,size,inCamera);
  }
  schedule(t:Rat):{time:Rat;weight:number}[] {
    const e=this.session.at(t);
    const angles=new Set<number>();
    for(const n of this.session.list)if(visible(n)&&n.camera&&e.activeAt(n.id))angles.add(camera(e,n.camera).shutter);
    if(angles.size>1)fail("shutter_mismatch","Active cameras require the same shutter.");
    const angle=[...angles][0];
    if(!angle)return [{time:t,weight:1}];
    const half=div(mul(frame(1,e.format.fps),decimal(String(angle))),[720,1]);
    let left=max(e.format.range[0],sub(t,half)),right=min(e.format.range[1],add(t,half));
    for(const n of this.session.list)if(n.type==="video")
      for(const c of cuts(this.session.occurrence(n.id)))if(cmp(c,t)<=0)left=max(left,c);else right=min(right,c);
    const duration=sub(right,left),edges=[left,right];
    const split=(x:Rat)=>{if(cmp(x,left)>0&&cmp(x,right)<0)edges.push(x)};
    for(const n of this.session.list) {
      if(n.type==="motion"&&n.ease==="step")
        for(const channel of this.session.channels(n))this.session.driver(channel).keys.forEach(k=>split(k.at));
      if(n.type==="video"&&n.map)for(const p of this.session.occurrence(n.id).pieces)split(p.out[0]);
      if(n.type==="transition"){split(this.session.time(n.at));split(this.session.time(n.until))}
      if(visible(n)||n.type==="audio")this.session.window(n.id).forEach(split);
    }
    edges.sort(cmp);
    const samples:{time:Rat;weight:number}[]=[];
    for(let i=1;i<edges.length;i++) {
      const d=sub(edges[i],edges[i-1]);
      if(!cmp(d,[0,1]))continue;
      const w=value(div(d,duration)),count=Math.ceil(8*w);
      for(let j=0;j<count;j++)samples.push({time:add(edges[i-1],mul(d,rat(2*j+1,2*count))),weight:w/count});
    }
    return samples;
  }
  frame(t:Rat,size:Pair=this.session.p.format.size):FrameBundle {
    this.meshes=new Map();this.sources=new Map();this.subjects=new Map();this.renderSize=size;
    const f=this.session.p.format;
    const exposures:Exposure[]=this.schedule(t).map(s=>({...s,size:f.size,layers:this.children(this.session.at(s.time),"")}));
    const plan:FramePlan={size,design:f.size,background:linear(f.background),samples:[...this.sources.values()],
      subjects:[...this.subjects.values()],exposures,index:tick(t,f.fps)};
    return {plan,meshes:this.meshes};
  }
}
