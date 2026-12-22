// Projected draw instructions. Node-side lowering is finished before the
// command tape goes to the player. There is no runtime CSS classification.
import {loadMatte} from "./packet.js";
import {parseColor} from "../color.js";
import {inv3} from "./mat.js";
import {HEAD} from "./shaders.js";
import {bakeInk,placeInk,clearStacks,kineticRuns,type InkElement} from "./ink.js";
import type {DecodeBatch,Picture} from "./decoder.js";
import type {FrameScene,InkScene,NodeScene,PlateScene} from "./types.js";

export type Rect=[number,number,number,number];
export interface Draw {
  inv:number[];
  rect:Rect;
  clip:Rect;
  opacity:number;
  radius:number;
  bounds:Rect;
  color?:number[];
  soft?:{amount:number;brightness:number;saturation:number};
  shadow?:number;
  url?:string;
  rotation?:number;
  ink?:{scene:InkScene;projection:number[];pivot?:number[]};
  hud?:NonNullable<NodeScene["hud"]>;
  stamp?:string;
  parent?:{inv:number[];size:number[]};
  mask?:{url:string;size:number[];image?:HTMLImageElement};

  // The backing paper, ink, shadow and picture share one opacity.
  group?:Draw[];
  pixels?:Awaited<ReturnType<typeof loadMatte>>|VideoFrame|ImageBitmap|HTMLImageElement|HTMLCanvasElement|OffscreenCanvas;
}

export const PLANE=HEAD+`
uniform mat3 u_inv,u_parent;
uniform vec2 u_parentSize,u_maskSize;
uniform sampler2D u_mask;
uniform vec4 u_rect,u_clip,u_color,u_crop;
uniform float u_radius,u_opacity,u_shadow;
uniform int u_rot,u_solid;
uniform vec2 u_adjust;
void main(){
  vec3 h=u_inv*vec3(v_uv*u_res,1.);
  vec2 p=h.xy/h.z;
  vec2 uv=(p-u_rect.xy)/u_rect.zw;
  vec2 d=abs(p-u_clip.xy-u_clip.zw*.5)-u_clip.zw*.5+u_radius;
  float dist=min(max(d.x,d.y),0.)+length(max(d,0.))-u_radius;
  float width=max(.01,fwidth(dist));
  float cover=u_shadow>0.?1.-smoothstep(-u_shadow,u_shadow,dist):clamp(.5-dist/width,0.,1.);
  if(u_parentSize.x>0.){
    vec3 q=u_parent*vec3(v_uv*u_res,1.);
    vec2 r=abs(q.xy/q.z-u_parentSize*.5)-u_parentSize*.5;
    float edge=max(r.x,r.y);
    cover*=clamp(.5-edge/max(.01,fwidth(edge)),0.,1.)*step(.00001,q.z);
  }
  if(u_maskSize.x>0.){
    vec4 m=texture(u_mask,p/u_maskSize);
    cover*=m.r*m.a;
  }
  if(u_rot==90)uv=vec2(1.-uv.y,uv.x);
  if(u_rot==270)uv=vec2(uv.y,1.-uv.x);
  if(u_rot==180)uv=1.-uv;
  if(u_solid==2){o=S((uv-u_crop.xy)/u_crop.zw)*cover*step(.00001,h.z);return;}
  vec4 col=u_solid==1?u_color:S(uv);
  vec3 c=mix(vec3(luma(col.rgb)),col.rgb,u_adjust.y)*u_adjust.x;
  float alpha=col.a*cover*u_opacity*step(.00001,h.z);
  o=vec4(srgb2lin(c)*alpha,alpha);
}`;
const px=(s?:string)=>parseFloat(s??"0");
const dimensions=(n:NodeScene):Rect=>[px(n.st?.left),px(n.st?.top),px(n.st?.width),px(n.st?.height)];
const transpose=(m:number[])=>[m[0],m[3],m[6],m[1],m[4],m[7],m[2],m[5],m[8]];
function bounds(m:number[],r:Rect,margin=1):Rect{
  const [x,y,w,h]=r;
  const xs=[],ys=[];
  for(const a of [x,x+w])for(const b of [y,y+h]){
    const k=m[2]*a+m[5]*b+m[8];
    if(k<=0)return [0,0,32768,32768];
    xs.push((m[0]*a+m[3]*b+m[6])/k);
    ys.push((m[1]*a+m[4]*b+m[7])/k);
  }
  const l=Math.floor(Math.min(...xs)-margin),t=Math.floor(Math.min(...ys)-margin);
  return [l,t,Math.ceil(Math.max(...xs)+margin)-l,Math.ceil(Math.max(...ys)+margin)-t];
}
function layer(n:Pick<NodeScene,"projection"|"st">,rect:Rect,clip=rect,radius=0):Draw{
  const m=n.projection!;
  return {inv:transpose(inv3(transpose(m))),rect,clip,radius,bounds:bounds(m,clip),opacity:Number(n.st?.opacity??1)};
}
function media(n:NodeScene){
  const parts=n.ch??[],mm=parts.find(p=>p.k==="media"),im=mm?.ch?.[0];
  if(!mm||!im?.at?.src||im.st?.filter||parts.some(p=>p!==mm&&p.k!=="soft-fit"))return;
  const clip=dimensions(mm),rect=dimensions(im);
  rect[0]+=clip[0];rect[1]+=clip[1];
  const result:Draw[]=[];
  if(n.softFit&&parts.some(p=>p.k==="soft-fit")){
    const {blur_radius:r,dim_brightness:b,desaturate:s}=n.softFit;
    const [,,w,h]=dimensions(n),[iw,ih]=n.natural!;
    const zoom=Math.max(w/iw,h/ih)*(1+4*r/Math.min(w,h));
    const back:Rect=[(w-iw*zoom)/2,(h-ih*zoom)/2,iw*zoom,ih*zoom];
    result.push({...layer(n,back,[0,0,w,h]),url:im.at.src,soft:{amount:r,brightness:b,saturation:1-s}});
  }
  result.push({...layer(n,rect,clip,n.radius),url:im.at.src});
  if(n.st?.["mask-image"]&&n.radius===undefined){
    const src=n.st["mask-image"].match(/^url\("(data:image\/svg\+xml;utf8,[^"]+)"\)$/);
    if(!src||n.st["mask-mode"]!=="luminance"||result.length!==1)return;
    result[0].mask={url:src[1],size:dimensions(n).slice(2)};
  }
  return result;
}
function glyph(n:NodeScene,scene:InkScene):Draw{
  return {...layer(n,[0,0,1,1]),ink:{scene,projection:n.projection!,pivot:n.pivotHeight}};
}
function vector(html:string){
  const svg=html.replace(/<svg(?![^>]*xmlns=)/,'<svg xmlns="http://www.w3.org/2000/svg"');
  return "data:image/svg+xml;charset=utf-8,"+encodeURIComponent(svg);
}
const flat=[1,0,0,0,1,0,0,0,1];
function lower(n:NodeScene):Draw[]{
  const st=n.st??{},children=n.ch??[];
  const [,,w,h]=dimensions(n),rect:Rect=[0,0,w,h];
  const draws:Draw[]=[];
  const parent={...n,st:{...st,opacity:"1"}};
  const base=layer(parent,rect);
  const radius=px(st["border-radius"]);
  for(const c of children){
    if(c.projection){
      const sub=lower(c);
      if(st.overflow==="clip")for(const d of sub)for(const part of d.group??[d]){
        part.parent={inv:base.inv,size:[w,h]};
        if(radius&&px(c.st?.width)===w&&px(c.st?.height)===h)part.radius=Math.max(part.radius,radius);
      }
      draws.push(...sub);continue;
    }
    if(st.visibility==="hidden"||c.st?.visibility==="hidden"||c.k==="soft-fit")continue;
    if(c.k==="media"){
      const img=c.ch?.[0];
      if(!img)continue;
      const plane=media({...parent,ch:[{...c,ch:[{...img,st:{...img.st,filter:undefined} as unknown as Record<string,string>}]},...children.filter(x=>x.k==="soft-fit")]});
      if(!plane)throw Error("unsupported media mask on "+n.k);
      draws.push(...plane);
    }else if(c.ink)draws.push(glyph(parent,c.ink));
    else if(c.hud)draws.push({...base,hud:c.hud});
    else if(c.html?.startsWith("<svg")){
      draws.push({...base,url:vector(c.html)});
    }else if(c.st?.["box-shadow"]){
      const fields=c.st["box-shadow"].split(" ");
      const [x,y,b,spread]=fields.map(px);
      if(Number.isFinite(x)){
        const draw=layer(parent,[x-spread,y-spread,w+spread*2,h+spread*2],undefined,radius);
        draw.shadow=b;draw.color=parseColor(fields.slice(4).join(" "));
        draw.bounds=bounds(n.projection!,draw.clip,b+2);draws.push(draw);
      }
    }else if(c.st?.background){
      draws.push({...base,radius:px(c.st["border-radius"])||radius,color:parseColor(c.st.background),opacity:Number(c.st.opacity??1)});
    }else if(c.ch?.length){
      draws.push(...lower({...c,projection:n.projection,st:{...st,...c.st}}));
    }else if(c.html)throw Error("uncompiled embed "+n.k+" / "+c.k);
  }
  const opacity=Number(st.opacity??1);
  if(opacity!==1&&draws.length>1)return [{...base,opacity,group:draws}];
  if(draws.length===1)draws[0].opacity*=opacity;
  return draws;
}

export interface Command {
  scene:FrameScene;
  draws:Record<string,Draw[]>;
  ground:string[];
  samples:{url:string;size:number;visible?:Rect}[];
}
export function walkDraws(draws:Draw[],visit:(draw:Draw)=>void){
  for(const d of draws)if(d.group)walkDraws(d.group,visit);else visit(d);
}
export function compileCommand(scene:FrameScene):Command{
  const command:Command={scene,draws:{},ground:[],samples:[]};
  for(const shot of scene.shots){
    if(shot.bg.kind==="dom"){
      const nodes=shot.bg.nodes;
      shot.bg={kind:"color",color:shot.bg.base};
      const img=nodes.find(n=>n.tag==="img");
      if(!img?.at?.src)throw Error("unsupported arbitrary backdrop");
      const key=shot.key+"/background";
      const rect=dimensions(img);
      const dim=nodes.find(n=>n.k==="bgd")?.st?.background;
      const blur=Number(img.st?.filter?.match(/[\d.]+/)?.[0]??0);
      command.draws[key]=[{...layer({projection:flat},rect),url:img.at.src,soft:{brightness:1-(dim?parseColor(dim)[3]:0),saturation:1,amount:blur}}];
      shot.plates.unshift({key,nodes:[],composite:true,kind:"dom",blend:"normal",opacity:1,fx:[],z:-1});
    }
    for(const pl of shot.plates){
      if(command.draws[pl.key])continue;
      const n=pl.nodes[0];
      if(n?.isGround&&pl.fx[0]?.type==="studioGround"&&pl.nocam&&!n.st?.opacity&&
         n.st?.transform==="none"&&dimensions(n).every((v,i)=>v===[0,0,scene.w,scene.h][i])){
        command.ground.push(pl.key);command.draws[pl.key]=[];
      }else{
        const draws=command.draws[pl.key]=pl.nodes.flatMap(lower);
        walkDraws(draws,d=>{
          if(!d.url?.startsWith("cue-frame://"))return;
          const size=Math.max(d.rect[2]/Math.max(.0001,Math.hypot(d.inv[0],d.inv[1])),
            d.rect[3]/Math.max(.0001,Math.hypot(d.inv[3],d.inv[4])));
          const [x,y,w,h]=d.rect,[l,t,a,b]=d.clip;
          const visible:Rect=[(l-x)/w,(t-y)/h,(l+a-x)/w,(t+b-y)/h];
          command.samples.push({url:d.url,size,visible});
        });
      }
      pl.nodes=[];
    }
    shot.camCss="";
  }
  scene.label="";
  return command;
}

function drawHud(cv:InkElement,rect:Rect,hud:NonNullable<NodeScene["hud"]>){
  const [,,w,h]=rect,s=Math.min(w,h),sw=hud.width;
  const stamp=JSON.stringify([hud,w,h]);
  if(cv.__inkKey===stamp)return;
  cv.__inkKey=stamp;
  cv.width=Math.round(w);cv.height=Math.round(h);
  const g=cv.getContext("2d")!;
  g.lineWidth=sw;g.lineCap=g.lineJoin="round";g.strokeStyle=hud.color;
  if(hud.corners)for(const i of [-1,1])for(const j of [-1,1]){
    const x=i>0?w-sw:sw,y=j>0?h-sw:sw;
    g.beginPath();g.moveTo(x-i*s*.086,y);g.lineTo(x,y);g.lineTo(x,y-j*s*.086);g.stroke();
  }
  if(hud.dot){g.fillStyle=hud.dot;g.beginPath();g.arc(s*.066,s*.07,s*.013,0,2*Math.PI);g.fill();}
  g.fillStyle=hud.color;
  g.font=`540 ${Math.min(s*.036,w*.55/Math.max(1,hud.label.length*.62))}px ${hud.family}`;
  g.fillText(hud.label,s*.096,s*.082);
  if(hud.time){
    g.textAlign="right";g.font=`540 ${s*.029}px ${hud.family}`;
    g.fillText(hud.time,w-s*.055,h-s*.058);
  }
}
const inkCache=new Map<string,InkElement>();
const images=new Map<string,HTMLImageElement>();
function canvasFor(key:string){
  let cv=inkCache.get(key);
  if(!cv){
    cv=document.createElement("canvas");
    if(inkCache.size>=20)inkCache.delete(inkCache.keys().next().value!);
    inkCache.set(key,cv);
  }
  return cv;
}
async function still(url:string){
  let img=images.get(url);
  if(!img){
    img=new Image();img.src=url;await img.decode();
    if(images.size>=12)images.delete(images.keys().next().value!);
    images.set(url,img);
  }
  return img;
}

export interface Direct {
  draws:Map<string,Draw[]>;
  ground:Set<string>;
  bounds:Map<string,Rect>;
}
export function bindAssets(commands:Command[],assets:Record<string,string>){
  const asset=(url:string)=>url.replace(/cue-file:\/\/([a-f0-9]{64})/g,(_,k)=>assets[k]);
  for(const {scene,draws} of commands){
    for(const f of scene.fonts)f.url=asset(f.url);
    for(const [k,url] of Object.entries(scene.luts))scene.luts[k]=asset(url);
    for(const shot of scene.shots)for(const fx of [...shot.post,...shot.plates.flatMap(p=>p.fx)])
      if(typeof fx.p.image==="string")fx.p.image=asset(fx.p.image);
    for(const d of Object.values(draws))walkDraws(d,item=>{if(item.url)item.url=asset(item.url);});
  }
}
export function prepareTape(commands:Command[]){
  return commands.map(({scene,draws,ground})=>{
    const direct:Direct={draws:new Map(Object.entries(draws)),ground:new Set(ground),bounds:new Map()};
    const requests:{url:string;apply:(pic:Picture)=>void}[]=[],stills:(()=>Promise<void>)[]=[];
    const mattes:(()=>Promise<void>)[]=[];
    const glyphs:{d:Draw;p:PlateScene;placement:ReturnType<typeof placeInk>}[]=[];
    for(const shot of scene.shots)for(const p of shot.plates){
      const list=draws[p.key];
      if(list.length)direct.bounds.set(p.key,list[0].bounds);
      walkDraws(list,d=>{
        const {url,mask}=d;
        if(d.ink)glyphs.push({d,p,placement:placeInk(d.ink.scene,shot.key,d.ink.projection,d.ink.pivot)});
        if(d.hud)stills.push(async()=>{
          const cv=canvasFor(p.key);
          drawHud(cv,d.rect,d.hud!);d.pixels=cv;d.stamp=cv.__inkKey;
        });
        if(mask)stills.push(async()=>{mask.image=await still(mask.url);});
        if(!url)return;
        if(url.startsWith("cue-frame://")){
          const [x,y,w,h]=d.rect;
          requests.push({url,apply:pic=>{
            d.pixels=pic.image;d.rotation=pic.rotation;
            if(pic.crop){
              const [u,v,a,b]=pic.crop;
              d.rect=[x+w*u,y+h*v,w*a,h*b];
            }
          }});
        }
        else if(url.startsWith("packet:"))mattes.push(async()=>{d.pixels=await loadMatte(url.slice(7));d.stamp=url;});
        else stills.push(async()=>{d.pixels=await still(url);d.stamp=url;});
      });
    }
    clearStacks(glyphs.map(g=>g.placement));
    for(const {d,p,placement} of glyphs){
      const {m}=placement,opacity=d.opacity,runs=kineticRuns(placement);
      if(runs){
        d.group=runs.map(({tile,clip,c,s,x,y,opacity,blur})=>{
          const projection=m.map((_,i)=>{
            const j=i%3,a=m[j],b=m[j+3];
            return i<3?a*c+b*s:i<6?b*c-a*s:a*x+b*y+m[j+6];
          });
          return {...layer({projection},tile.rect,clip),opacity,pixels:tile.pixels,stamp:tile.key,
            parent:d.parent,mask:d.mask,soft:blur?{amount:blur,brightness:1,saturation:1}:undefined};
        });
        const {x,y,w,h}=placement.local;
        d.bounds=bounds(m,[x,y,w,h]);
      }else{
        const ink=bakeInk(placement);
        Object.assign(d,layer({projection:m},ink.rect),{opacity,pixels:ink.pixels,stamp:ink.key});
      }
      if(draws[p.key].length===1)direct.bounds.set(p.key,d.bounds);
      // Only a text plate takes its light origin from ink. A printed
      // caption must not move the receiving surface's light or shadow.
      const light=p.fx.find(f=>f.type==="worldLight"&&f.key==="world:"+placement.scene.phrase.id);
      if(light?.u){
        const {x,y,w,h}=placement.local;
        const [l,t,a,b]=bounds(m,[x,y,w,h],0);
        light.u.origin=[l+.5*a,t+.5*b];light.u.extent=[a,b];
      }
    }
    let pending:Promise<void[]>|undefined;
    const prefetch=()=>mattes.length?(pending??=Promise.all(mattes.map(f=>f()))):undefined;
    return {direct,scene,prefetch,async load(decoder:DecodeBatch){
      await Promise.all([decoder.pictures(requests),prefetch(),...stills.map(f=>f())]);
    }};
  });
}
