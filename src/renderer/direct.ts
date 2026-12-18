// Turn a resolved, planar plate into texture draws. The general CSS path
// remains authoritative for layout, arbitrary SVG masks, filters and embeds.
import {parseColor} from "../color.js";
import {inv3} from "./mat.js";
import {HEAD} from "./shaders.js";
import {renderInk,type InkElement} from "./ink.js";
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
  ink?:NodeScene;
  stamp?:string;
  parent?:{inv:number[];size:number[]};
  mask?:{url:string;size:number[];image?:HTMLImageElement};
  domKey?:string;
  // The backing paper, ink, shadow and picture share one opacity.
  group?:Draw[];
  pixels?:VideoFrame|ImageBitmap|HTMLImageElement|HTMLCanvasElement;
}

export const PLANE=HEAD+`
uniform mat3 u_inv,u_parent;
uniform vec2 u_parentSize,u_maskSize;
uniform sampler2D u_mask;
uniform vec4 u_rect,u_clip,u_color;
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
function layer(n:NodeScene,rect:Rect,clip=rect,radius=0):Draw{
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
function eligible(n:NodeScene){
  return n.projection&&n.st?.position==="absolute"&&!n.st.filter&&!n.st["clip-path"]&&(!n.st["mask-image"]||n.natural)&&!n.st.display&&n.st.visibility!=="hidden";
}
const visible=(c:NodeScene):boolean=>c.st?.visibility==="visible"||!!c.ch?.some(visible);
/** Editable cards are nested, projected planes. Keep the stock fill, shadow,
 * media and caption in paint order and decline forms with arbitrary CSS. */
function panels(n:NodeScene){
  const body=n.ch?.find(c=>c.k==="body");
  const [,,w,h]=dimensions(n),rect:Rect=[0,0,w,h];
  const radii=(body?.st?.["border-radius"]??n.st?.["border-radius"]??"0").split(" ").map(px);
  const r=radii[0];
  if(radii.some(v=>v!==r)||!n.ch?.some(c=>c.natural))return;
  const fade=n.st?.opacity!==undefined?layer(n,rect):undefined;
  if(fade)n={...n,st:{...n.st,opacity:"1"}};
  const result:Draw[]=[];
  for(const c of n.ch!){
    // Blended descendants get their own plate. The hidden layout shells
    // left behind should not force all neighbouring videos through CSS.
    if(c.st?.visibility==="hidden"&&!visible(c))continue;
    if(c.k==="body"&&c.st?.background&&!c.st["clip-path"]){
      result.push({...layer(n,rect,rect,r),color:parseColor(c.st.background)});
    }else if(c.k.startsWith("sh_")&&c.st?.["box-shadow"]&&!c.st["mix-blend-mode"]){
      const parts=c.st["box-shadow"].split(" "),[x,y,b,spread]=parts.map(px);
      if(!Number.isFinite(x))return;
      const draw=layer(n,[x-spread,y-spread,w+spread*2,h+spread*2],undefined,r);
      draw.color=parseColor(parts.slice(4).join(" "));draw.shadow=b;
      draw.bounds=bounds(n.projection!,draw.clip,b+2);
      result.push(draw);
    }else if(eligible(c)&&c.natural&&c.st?.transform==="none"){
      const [x,y,a,b]=dimensions(c);
      if(n.st?.overflow==="clip"&&(x<0||y<0||x+a>w+.01||y+b>h+.01))return;
      const draws=media(c);if(!draws)return;
      if(r&&x===0&&y===0&&w===a&&h===b&&n.st?.overflow==="clip")for(const d of draws)d.radius=Math.max(d.radius,r);
      result.push(...draws);
    }else if(eligible(c)&&c.ch?.length===1&&c.ch[0].ink&&!n.st?.overflow){
      result.push({...layer(c,[0,0,1,1]),ink:c});
    }else if(eligible(c)&&c.ch?.length===1&&c.ch[0].k==="graphic"&&c.ch[0].html&&!c.ch[0].html.includes("<text")){
      const [,,cw,ch]=dimensions(c);
      result.push({...layer(c,[0,0,cw,ch]),url:"data:image/svg+xml;charset=utf-8,"+encodeURIComponent(c.ch[0].html)});
    }else return;
  }
  return fade?[{...fade,group:result}]:result;
}

// Split an unstyled absolute stage at video boundaries. CSS text, paths
// and arbitrary filters remain in runs with their original ancestor. A ghost
// parent may own a visible child when a matte is pulled out of a group.
function stage(n:NodeScene,pl:PlateScene,plates:PlateScene[]){
  const st=n.st;
  if(!n.projection||!n.ch||!st||st.position!=="absolute"||st.filter||st.display||st.opacity||
    st["mask-image"]||st["clip-path"]||st["transform-style"]==="preserve-3d"||
    st["border-radius"]?.split(" ").some(r=>px(r)!==0)||
    n.ch.some(c=>!c.projection||c.st?.position!=="absolute"))return;
  const [,,w,h]=dimensions(n);
  const parent=st.overflow==="clip"?{inv:layer(n,[0,0,w,h]).inv,size:[w,h]}:undefined;
  const draws:Draw[]=[],runs:PlateScene[]=[];
  let css:NodeScene[]=[];
  function flush(){
    if(!css.length)return;
    const key=pl.key+"/run/"+runs.length;
    runs.push({...pl,key,nodes:[{...n,ch:css}]});
    draws.push({...layer(n,[0,0,w,h]),domKey:key});
    css=[];
  }
  for(const c of n.ch){
    if((c.st?.visibility??st.visibility)==="hidden"&&!visible(c))continue;
    const part=eligible(c)?c.natural?media(c):c.at?.["data-type"]==="box"?panels(c):undefined:undefined;
    if(!part){css.push(c);continue;}
    flush();
    for(const d of part){
      for(const surface of d.group??[d])surface.parent=parent;
      draws.push(d);
    }
  }
  if(!draws.length){
    // No layout dependencies between absolutely positioned children here.
    // Drop hidden siblings from this CSS run, retaining visible descendants.
    if(css.length<n.ch.length)pl.nodes=[{...n,ch:css}];
    return;
  }
  flush();
  plates.push(...runs);
  return draws;
}

function drawHud(cv:InkElement,n:NodeScene,hud:NonNullable<NodeScene["hud"]>){
  const [,,w,h]=dimensions(n),s=Math.min(w,h),sw=hud.width;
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
  dom:FrameScene;
  bounds:Map<string,Rect>;
}
export async function prepareDirect(scene:FrameScene,decoder:DecodeBatch){
  const entries=new Map<InkElement,InkScene>(),groups=new Map<InkElement,string>();
  const plans=new Map<string,Draw[]>(),ground=new Set<string>();
  const boxes=new Map<string,Rect>();
  const glyphs:{pl:PlateScene;n:NodeScene;cv:InkElement;draw:Draw}[]=[];
  const dom:FrameScene={...scene,shots:[]};
  for(const shot of scene.shots){
    const plates:PlateScene[]=[];
    for(const pl of shot.plates){
      const n=pl.nodes[0],child=n?.ch?.[0];
      let draws:Draw[]|undefined;
      if(pl.nodes.length===1&&eligible(n)){
        const [,,w,h]=dimensions(n);
        if(n.natural)draws=media(n);
        else if(n.at?.["data-type"]==="box"){
          // Keep a fading card together. Applying opacity to its individual
          // draws would leak the backing paper through the moving image.
          if(n.st?.opacity&&pl.kind==="dom"&&!pl.fx.length){
            const {opacity,...st}=n.st;
            draws=panels({...n,st});
            if(draws)pl.opacity*=Number(opacity);
          }else draws=panels(n);
        }
        else if(n.ch?.length===1&&child?.ink){
          draws=[{...layer(n,[0,0,1,1]),ink:n}];
        }else if(n.ch?.length===1&&child?.hud){
          const cv=canvasFor(shot.key+"/"+pl.key+"/"+n.k);
          drawHud(cv,n,child.hud);
          draws=[{...layer(n,[0,0,w,h]),pixels:cv,stamp:cv.__inkKey}];
        }else if(n.isGround&&pl.fx[0]?.type==="studioGround"&&n.st?.transform==="none"&&
          pl.nocam&&!n.st.opacity&&w===scene.w&&h===scene.h&&px(n.st.left)===0&&px(n.st.top)===0){
          ground.add(pl.key);
          draws=[];
        }
      }
      if(!draws&&pl.nodes.length===1&&n.at?.["data-type"]==="box")draws=stage(n,pl,plates);
      if(draws){
        plans.set(pl.key,draws);
        for(const d of draws)for(const draw of d.group??[d])if(draw.ink){
          const ink=draw.ink,cv=canvasFor(shot.key+"/"+pl.key+"/"+ink.k);
          entries.set(cv,ink.ch![0].ink!);groups.set(cv,shot.key);
          glyphs.push({pl,n:ink,cv,draw});
        }
        if(draws.length)boxes.set(pl.key,draws[0].bounds);
      }else plates.push(pl);
    }
    if(plates.length||shot.bg.kind==="dom")dom.shots.push({...shot,plates});
  }
  const requests:{url:string;apply:(pic:Picture)=>void}[]=[];
  const assets:Promise<void>[]=[];
  for(const draws of plans.values())for(const entry of draws)for(const d of entry.group??[entry]){
    const url=d.url,mask=d.mask;
    if(!url)continue;
    if(mask)assets.push(still(mask.url).then(img=>{mask.image=img;}));
    if(url.startsWith("cue-frame://")){
      requests.push({url,apply:pic=>{d.pixels=pic.image;d.rotation=pic.rotation;}});
    }else assets.push(still(url).then(img=>{d.pixels=img;d.stamp=url;}));
  }
  function resolve(n:NodeScene){
    const url=n.at?.src;
    if(url?.startsWith("cue-frame://")){
      requests.push({url,apply:pic=>{n.tag="img";n.frame=pic;delete n.at!.src;}});
    }
    n.ch?.forEach(resolve);
  }
  for(const s of dom.shots)for(const p of s.plates)p.nodes.forEach(resolve);
  await Promise.all([decoder.pictures(requests),renderInk(entries,groups),...assets]);
  for(const {pl,n,cv,draw} of glyphs){
    const rect:Rect=[px(cv.style.left),px(cv.style.top),cv.width,cv.height];
    if(n.pivotHeight&&cv.__inkBounds){
      const height=cv.__inkBounds.h;
      n.projection=n.projection!.map((v,i)=>i>=6?v+height*n.pivotHeight![i-6]:v);
    }
    Object.assign(draw,layer(n,rect));
    draw.pixels=cv;draw.stamp=cv.__inkKey;
    const list=plans.get(pl.key)!;
    if(list.length===1&&list[0]===draw)boxes.set(pl.key,draw.bounds);
  }
  return {draws:plans,ground,bounds:boxes,dom};
}
