import {Session,type Evaluation} from "./evaluation.js";
import {boundsAt,cameraID,camera,pieces,fit,magnification,sourceMatrix,type Piece} from "./geometry.js";
import {address} from "./direct.js";
import {linear,type Visual,type Style,type NodeOf} from "./graph.js";
import {mesh} from "./ink/index.js";
import {type Layer,type Draw,type Mesh,type Paint,type Filter,type FramePlan,type Exposure,type Subject} from "./renderer/plan.js";
import {type Pair,type SampleRef,sampleAt} from "./media/index.js";
import {fail} from "./errors.js";
import {cmp,add,sub,mul,div,max,min,rat,tick,frame,value,decimal,type Rat} from "./clock.js";
import {type RGBA} from "./color.js";
import {hash,sha} from "./io.js";
import {point4,project} from "./renderer/mat.js";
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
  if("grain" in v&&v.grain)out.push({op:"grain",rms:v.grain,seed});
  if("shadow" in v&&v.shadow)out.push({op:"shadow",sigma:v.shadow.blur,offset:v.shadow.offset,color:rgba(v.shadow.color)});
  return out;
}
function combine(id:string,layers:Layer[],opacity:number,filters:Filter[]):Layer {
  if(!filters.length&&layers.length===1&&layers[0].op==="draw")return {...layers[0],opacity:layers[0].opacity*opacity};
  return {op:"stack",id,layers,opacity,filters};
}
function extent(v:Style|Visual) {
  const shadow="shadow" in v&&v.shadow;
  return 3*((v.blur??0)+(v.glow?.spread??0)+(shadow?shadow.blur:0))+
    (shadow?Math.max(...shadow.offset.map(Math.abs)):0)+("weight" in v?v.weight??0:0);
}
/** Gap rectangles are native source pixels. Restrict support checks to the artwork's
 * projected footprint, including filter support and the source bilinear footprint. */
function checkBackground(e:Evaluation,v:NodeOf<"video">,items:Visual[],gaps:[number,number,number,number][],size:Pair,border:number) {
  const matrix=sourceMatrix(e,v);
  const boxes=items.map(n=>({b:boundsAt(e,n),id:n.id,pad:extent(n)+border}));
  for(const [x,y,w,h] of gaps){
    const q=[[x-1,y-1],[x+w+1,y-1],[x-1,y+h+1],[x+w+1,y+h+1]].map(([a,b])=>project(matrix,a/size[0],b/size[1]));
    const xs=q.map(p=>p[0]),ys=q.map(p=>p[1]);
    const l=Math.min(...xs),r=Math.max(...xs),top=Math.min(...ys),bottom=Math.max(...ys);
    for(const {b,id,pad} of boxes)if(b.right+pad>l&&b.left-pad<r&&b.bottom+pad>top&&b.top-pad<bottom)
      fail("background_unsupported","A mixed edge lacks a supported background under this artwork.",{
        node:id,project:[e.t,e.t],observed:{sourceBox:[x,y,w,h],outputBox:[l,top,r,bottom]},
        repair:"Choose a supported region or refine the foreground prompts."},3);
  }
}
export class Picture {
  private meshes=new Map<string,Mesh>();
  private sources=new Map<string,SampleRef>();
  private subjects=new Map<string,Subject>();
  private renderSize:Pair;
  constructor(readonly session:Session){this.renderSize=session.p.format.size}
  private subject(e:Evaluation,v:NodeOf<"video">,id:string,art:Visual[]):Draw["split"] {
    const {artifact,sample,ref,clip}=observation(e,id);
    const {matte,confidence,validity}=sample.planes??{},sep=sample.separation;
    if(clip!==v.id||!matte||!validity||!confidence||matte.dtype!=="f16"||matte.channels!==4||
       ![matte,confidence,validity].every(p=>p.width===artifact.size[0]&&p.height===artifact.size[1]))
      fail("matte_gap","A complete native matte packet is required.",{node:id,observed:ref.pts},3);
    const key="subject/"+matte.digest;
    if(art.length){
      if(sep?.encoding!=="linear-opposite-residual-v1"||sep.unsupported&&!sep.gaps?.length)
        fail("background_unsupported","No measured background residual for this frame.",{node:id,observed:ref.pts},3);
      if(sep.gaps?.length)checkBackground(e,v,art,sep.gaps,artifact.size,e.format.size[0]/this.renderSize[0]);
    }
    this.subjects.set(key,{key,artifact:artifact.digest,pts:ref.pts,matte,validity,confidence});
    return {key,behind:art.length?this.compose(e,art):undefined};
  }
  private draw(e:Evaluation,n:Visual,p:Piece,paint:Paint,weight=0):Draw|undefined {
    const m=p.matrix,b=p.box,r=weight/2;
    const left=b.left-r,right=b.right+r,top=b.top-r,bottom=b.bottom+r;
    const spatial=cameraID(e,n);
    if(spatial) {
      if([left,right].some(x=>[top,bottom].some(y=>point4(m,x,y)[3]<=.0001)))
        fail("behind_camera","The surface crosses the eye plane.",{node:n.id,project:[e.t,e.t]});
    }
    const data=mesh(p.outline,{scale:magnification(m,p.box)*this.renderSize[0]/e.format.size[0],weight:weight||undefined});
    if(!data.vertexCount)return;
    const key=identity(data);this.meshes.set(key,data);
    return {op:"draw",id:n.id,part:p.parts.at(-1)?.id,mesh:key,matrix:m,paint,opacity:1,
      bounds:[left,top,right-left||1,bottom-top||1]};
  }
  private ink(e:Evaluation,n:NodeOf<"text"|"shape">,items:Piece[],mask:boolean,depth=0):Layer[] {
    const out:Layer[]=[];
    for(let i=0;i<items.length;) {
      const p=items[i],part=p.parts[depth];
      if(part) {
        let j=i+1;
        while(j<items.length&&items[j].parts[depth]?.id===part.id)j++;
        const style=e.style(part);
        out.push(combine(part.id,this.ink(e,n,items.slice(i,j),mask,depth+1),style.opacity??1,
          mask?[]:filters(style,e.format.seed)));
        i=j;continue;
      }
      const style=p.parts.reduce<Style>((style,x)=>({...style,...e.style(x)}),n);
      const paint=(value:string,weight?:number)=>{
        const c=rgba(value);
        if(c[3]>0) {
          const draw=this.draw(e,n,p,solid(mask?[1,1,1,c[3]]:c),weight);
          if(draw)out.push(draw);
        }
      };
      const weight=style.weight??(style.stroke?1:0);
      if(weight)paint(style.stroke??"#000000",weight);
      paint(style.fill??"#FFFFFF"); i++;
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
      const p=pieces(e,n)[0],draw=this.draw(e,n,p,solid(WHITE));
      if(!draw)fail("ink_empty","The picture has no visible surface.",{node:n.id});
      if(n.type==="group")draw.plate={size:n.size!,layers:this.children(e,n.id)};
      else {
        const ref=n.type==="video"?e.source(n.id):sampleAt(e.session.dir,e.p.assets[n.asset],e.t);
        this.sources.set(ref.key,ref);
        draw.paint={...draw.paint,image:ref.key,uv:fit(e,n).uv};
        if(n.type==="video"&&(n.cutout||art.length))draw.split=this.subject(e,n,n.cutout??art[0].behind!,art);
      }
      layers=[draw];
    }
    const effects=mask?[]:filters(n,e.format.seed);
    if(n.mask){
      const a=address(e.p,n.mask.source);
      effects.push({op:"mask",source:this.object(e,e.visual(a.owner),true,a.part),invert:n.mask.invert??false});
    }
    if(mask&&cameraID(e,n))layers=orderPlanes(layers,e.format.size,e.t);
    return combine(n.id,layers,n.opacity??1,effects);
  }
  private compose(e:Evaluation,nodes:Visual[],behind?:Map<string,Visual[]>):Layer[] {
    const layers:Layer[]=[];
    for(let i=0;i<nodes.length;){
      const id=cameraID(e,nodes[i]),run:Layer[]=[];
      do{
        const n=nodes[i++];
        run.push(this.object(e,n,false,undefined,behind?.get(n.id)));
      }while(id&&i<nodes.length&&cameraID(e,nodes[i])===id);
      // A flat overlay or a change of camera starts a new composition space.
      layers.push(...(id?orderPlanes(run,e.format.size,e.t):run));
    }
    return layers;
  }
  children(e:Evaluation,parent:string,inCamera=false):Layer[] {
    const nodes=(this.session.children.get(parent)??[]).filter(n=>e.activeAt(n.id)).map(n=>e.visual(n.id));
    // Unbound descendants share the outer camera's ordering pass.
    if(inCamera)return nodes.map(n=>this.object(e,n));
    const behind=new Map<string,Visual[]>();
    for(const n of nodes)if(n.behind) {
      const matte=e.node(n.behind);
      if(matte.type!=="matte")fail("matte_required","Behind needs a subject.",{node:n.id});
      if(!nodes.some(x=>x.id===matte.clip))fail("matte_gap","The subject video is inactive.",{node:n.id,project:[e.t,e.t]},3);
      if(!behind.has(matte.clip))behind.set(matte.clip,[]);
      behind.get(matte.clip)!.push(n);
    }
    return this.compose(e,nodes.filter(n=>!n.behind),behind);
  }
  schedule(t:Rat):{time:Rat;weight:number}[] {
    const e=this.session.at(t);
    const angles=new Set<number>();
    for(const n of this.session.list)if("camera" in n&&n.camera&&e.activeAt(n.id))angles.add(camera(e,n.camera).shutter);
    if(angles.size>1)fail("shutter_mismatch","Active cameras require the same shutter.");
    const angle=[...angles][0];
    if(!angle)return [{time:t,weight:1}];
    const half=div(mul(frame(1,e.format.fps),decimal(String(angle))),[720,1]);
    let left=max(e.format.range[0],sub(t,half)),right=min(e.format.range[1],add(t,half));
    for(const n of this.session.list)if(n.type==="video")
      for(const c of this.session.window(n.id))if(cmp(c,t)<=0)left=max(left,c);else right=min(right,c);
    const duration=sub(right,left),edges=[left,right];
    const split=(x:Rat)=>{if(cmp(x,left)>0&&cmp(x,right)<0)edges.push(x)};
    for(const n of this.session.list) {
      if(n.type==="motion"&&n.ease==="step")this.session.driver(n).keys.forEach(k=>split(k.at));
      if("at" in n||"until" in n)this.session.window(n.id).forEach(split);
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
