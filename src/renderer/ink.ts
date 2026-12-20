import type { InkScene, TypePhrase, KinState, Rect } from "./types.js";
import type { Design } from "../typography.js";

type Context=CanvasRenderingContext2D|OffscreenCanvasRenderingContext2D;
type Voice=NonNullable<Design["inline_spans"]>[number]|NonNullable<Design["two_tier_lockup"]>;
type Word=Rect&{text:string;index:number;face:string;ls:number;baseline:number;dx:number;dy:number;sx:number;sy:number;space:number;voice?:Voice;hardBreak:boolean;shared:boolean;hero:boolean};
type Layout={words:Word[];w:number;h:number;top:number;left:number;lines:number};
const layouts=new Map<string,Layout>();
const saturate=(x:number)=>Math.max(0,Math.min(1,x));
const rad=(degrees:number)=>degrees*Math.PI/180;
const tween=(p:number)=>1-(1+8*saturate(p))*Math.exp(-8*saturate(p))+(9*Math.exp(-8))*saturate(p);
const gutter=(d:Design)=>typeof d.auto_clear_stack==="object"?d.auto_clear_stack.min_gap_px:6;
export type InkElement=HTMLCanvasElement&{__inkKey?:string;__inkBounds?:Layout};

function measure(ctx:Context,p:TypePhrase){
  const d=p.design;
  const hero=d.two_tier_lockup;
  const tokens=[...p.content.matchAll(/\S+/gu)];
  const words:Word[]=[];
  let nextLine=false,tail=0;
  function take(text:string,i:number,voice?:Voice,isHero=false){
    const weight=voice?.weight??p.weight;
    const size=voice?.size??(isHero?2.25*p.size:p.size);
    const italic=voice?.italic??(isHero||p.italic);
    const face=(italic?"italic ":"")+weight+" "+size+"px "+(voice?.font_family??p.family);
    ctx.font=face;
    const spacing=d.letter_spacing;
    const ls=typeof spacing==="number"?spacing:parseFloat(spacing)*(spacing.endsWith("em")?size:1);
    ctx.letterSpacing=ls+"px";ctx.fontKerning="normal";
    const stretch=voice?.stretch;
    const [sx,sy]=Array.isArray(stretch)?stretch:[stretch??d.stretch_x,d.stretch_y];
    const m=ctx.measureText(text);
    const left=d.ink_bounds_align?m.actualBoundingBoxLeft:0;
    const top=d.ink_bounds_align?m.actualBoundingBoxAscent:m.fontBoundingBoxAscent;
    const width=(d.ink_bounds_align?left+m.actualBoundingBoxRight:m.width)*sx;
    const height=(top+(d.ink_bounds_align?m.actualBoundingBoxDescent:m.fontBoundingBoxDescent))*sy;
    // Reserve the maximum emphasized advance so the active word never pushes
    // either neighbour. Every position is known before the first reveal.
    const bump=Math.max(1,d.active_word_style?.scale_bump??1);
    const pad=d.outline?.width_px??0;
    const w=width*bump+pad*2,h=height*bump+pad*2;
    words.push({text,index:i,face,ls,sx,sy,x:0,y:0,w,h,baseline:top*sy*bump+pad,dx:left*sx+pad+(w-2*pad-width)/2,
      dy:top*sy+pad+(h-2*pad-height)/2,space:Math.max(.08*size,ctx.measureText(" ").width*sx),
      voice,hero:isHero,shared:false,hardBreak:nextLine});
    nextLine=false;
  }
  tokens.forEach((m,i)=>{
    nextLine=p.content.slice(tail,m.index).includes("\n");tail=m.index!+m[0].length;
    take(m[0],i,d.inline_spans?.find(s=>i>=s.word_index&&i<(s.end_index??s.word_index+1)));
  });
  if(hero){
    nextLine=true;
    for(const text of hero.hero.match(/\S+/g)??[])take(text,words.length,hero,true);
  }
  return words;
}

// Merge phrases by their longest common subsequence. Consecutive unmatched
// runs share slots; inserted words never dislodge a recurring word.
function lockSlots(sets:Word[][]){
  type Slot=Word[];
  let slots:Slot[]=[];
  for(const words of sets){
    const n=slots.length,m=words.length;
    const scores=Array.from({length:n+1},()=>new Uint16Array(m+1));
    const match=(i:number,j:number)=>slots[i].some(w=>w.text===words[j].text);
    for(let i=n-1;i>=0;i--)for(let j=m-1;j>=0;j--)scores[i][j]=match(i,j)?1+scores[i+1][j+1]:Math.max(scores[i+1][j],scores[i][j+1]);
    const result:Slot[]=[];
    let i=0,j=0,prevA=0,prevB=0;
    function flush(){
      for(let k=0;k<Math.max(i-prevA,j-prevB);k++){
        const s=prevA+k<i?slots[prevA+k]:[];
        if(prevB+k<j)s.push(words[prevB+k]);
        result.push(s);
      }
    }
    while(i<n&&j<m){
      if(match(i,j)){
        flush();const s=slots[i++];
        for(const w of s)if(w.text===words[j].text)w.shared=true;
        words[j].shared=true;
        s.push(words[j++]);result.push(s);prevA=i;prevB=j;
      }else if(scores[i+1][j]>scores[i][j+1])i++;else j++;
    }
    i=n;j=m;flush();slots=result;
  }
  return slots;
}

function arrange(ctx:Context,scene:InkScene){
  const {phrase:p,peers}=scene,d=p.design;
  const key=JSON.stringify([p,peers]);
  const hit=layouts.get(key);
  if(hit)return hit;
  const sets=(peers.length?peers:[p]).map(q=>measure(ctx,q.id===p.id?p:q));
  const words=sets[Math.max(0,peers.findIndex(q=>q.id===p.id))];
  const slots=lockSlots(sets);
  const lines:typeof slots[]=[];
  let row:typeof slots=[],advance=0;
  for(const slot of slots){
    const width=Math.max(...slot.map(w=>w.w));
    const space=Math.max(...slot.map(w=>w.space));
    if(row.length&&(advance+width>p.w+.01||slot.some(w=>w.hardBreak))){
      lines.push(row);row=[];advance=0;
    }
    row.push(slot);advance+=width+space;
  }
  if(row.length)lines.push(row);
  let y=0,baseline=0,prev=0,left=Infinity,right=-Infinity;
  const h=d.two_tier_lockup;
  for(const [i,line] of lines.entries()){
    const max=(fn:(w:Word)=>number)=>Math.max(...line.flat().map(fn));
    const up=max(w=>w.baseline),down=max(w=>w.h-w.baseline);
    const total=line.reduce((acc,s,j)=>acc+Math.max(...s.map(w=>w.w+(j===line.length-1?0:w.space))),0);
    const isHero=line[0][0].hero;
    const fit=Math.min(1,p.w/Math.max(1,total));
    const width=total*fit;
    let x=(p.align==="center"?(p.w-width)/2:p.align==="right"?p.w-width:0)+(isHero?h?.offset_x??0:0);
    const gap=d.auto_clear_stack?gutter(d):0;
    const target=isHero?y+(h?.offset_y??0)-(h?.overlap_px??0):prev+p.size*p.lineHeight-up;
    if(i)y=d.auto_clear_stack?Math.max(y+gap,target):target;
    if(!i)baseline=up;
    for(const slot of line){
      const slotWidth=Math.max(...slot.map(w=>w.w));
      for(const w of slot){
        w.x=x;w.y=y+up-w.baseline;
        w.w*=fit;w.dx*=fit;w.sx*=fit;
        left=Math.min(left,w.x);right=Math.max(right,w.x+w.w);
      }
      x+=Math.max(...slot.map(w=>w.w/fit+w.space))*fit;
    }
    prev=y+up;y+=up+down;
  }
  const offset=d.vertical_alignment==="top"?0:d.vertical_alignment==="center"?-y/2:d.vertical_alignment==="baseline"?-baseline:-y;
  for(const w of words)w.y+=offset;
  const layout={words,w:right-left,h:y,top:offset,left,lines:lines.length};
  if(layouts.size>=512)layouts.delete(layouts.keys().next().value!);
  layouts.set(key,layout);
  return layout;
}

const rounded=(ctx:Context,x:number,y:number,w:number,h:number,r:number)=>{
  ctx.beginPath();ctx.roundRect(x,y,w,h,r);ctx.fill();
};
function fill(ctx:Context,g:NonNullable<Design["gradient_fill"]>,w:number,h:number){
  const a=rad(g.angle_deg),dx=Math.cos(a)*w*.5,dy=Math.sin(a)*h*.5;
  const grad=g.type==="radial"?ctx.createRadialGradient(w/2,h/2,0,w/2,h/2,Math.max(w,h)/2):
    ctx.createLinearGradient(w/2-dx,h/2-dy,w/2+dx,h/2+dy);
  for(const [i,s] of g.stops.entries())grad.addColorStop(typeof s==="string"?i/(g.stops.length-1):s.position,typeof s==="string"?s:s.color);
  return grad;
}

type Atlas=OffscreenCanvas&{__inkKey?:string;__inkBounds?:Layout};
function paint(el:InkElement|Atlas,scene:InkScene,l:Layout,dy:number,dpi=1) {
  const {phrase:p,units,clock:t}=scene,d=p.design;
  const stamp=JSON.stringify([p,units,scene.peers,d.word_timings||d.wipe_highlight||d.light_veil_reveal||scene.cursor?t:0,dy]);
  if(stamp===el.__inkKey)return;
  el.__inkKey=stamp;el.__inkBounds=l;
  const b=d.background_box,sh=d.drop_shadow;
  const pad=Math.ceil(Math.max(16,p.size*.32,(d.outer_glow?.radius_px??0)*2,
    (sh?.blur_px??0)*2+Math.max(Math.abs(sh?.offset_y??0),Math.abs(sh?.offset_x??0)),
    b?.padding_x??0,b?.padding_y??0,...(units??[]).map(u=>Math.max(Math.abs(u.tx),Math.abs(u.ty))+2*u.b)));
  const width=Math.max(p.w,l.w+l.left);
  const W=Math.ceil(width+pad*2),H=Math.ceil(l.h+pad*2);
  if(el.width!==W*dpi)el.width=W*dpi;
  if(el.height!==H*dpi)el.height=H*dpi;
  if(el instanceof HTMLCanvasElement){
  el.style.left=-pad+"px";el.style.top=(l.top+dy-pad)+"px";
  el.style.width=W+"px";el.style.height=H+"px";
  el.dataset.pad=String(pad);el.dataset.lines=String(l.lines);
  }
  const ctx=el.getContext("2d")! as Context;
  ctx.clearRect(0,0,W*dpi,H*dpi);ctx.save();ctx.scale(dpi,dpi);ctx.translate(pad,pad-l.top);
  if(b&&b.shape!=="none"){
    ctx.save();ctx.fillStyle=b.fill_color;ctx.globalAlpha=b.opacity;
    const full=b.shape==="full_bar";
    rounded(ctx,(full?0:l.left)-b.padding_x,l.top-b.padding_y,(full?p.w:l.w)+2*b.padding_x,l.h+2*b.padding_y,
      b.shape==="pill"?H:b.corner_radius);
    if(b.border){ctx.lineWidth=b.border.width_px;ctx.strokeStyle=b.border.color;ctx.stroke();}
    ctx.restore();
  }
  const timings=d.word_timings;
  const active=timings?.findIndex(([a,b])=>t>=a&&t<b)??-1;
  const pill=d.active_word_style?.highlight_pill;
  if(pill&&active>=0){
    const cur=l.words[active],last=l.words[Math.max(0,active-1)];
    const phase=pill.slide_ms?tween((t-timings![active][0])/pill.slide_ms):1;
    const interp=(k:keyof Rect)=>last[k]+(cur[k]-last[k])*phase;
    ctx.fillStyle=pill.color;rounded(ctx,interp("x")-pill.padding_x,interp("y")-pill.padding_y,interp("w")+2*pill.padding_x,interp("h")+2*pill.padding_y,pill.corner_radius);
  }
  let char=0,caret:[number,number,number]|undefined;
  for(const w of l.words){
    const i=w.index,timing=timings?.[i],hot=i===active?d.active_word_style:undefined;
    const op=timing?(d.reveal_words&&t<timing[0]?0:hot?1:d.inactive_word_opacity):1;
    ctx.save();ctx.font=w.face;ctx.letterSpacing=w.ls+"px";ctx.fontKerning="normal";
    ctx.globalAlpha=op;
    const bump=hot?.scale_bump??1;
    ctx.translate(w.x+w.w/2,w.y+w.h/2);ctx.scale(bump,bump);ctx.translate(-w.w/2,-w.h/2);
    let color=hot?.color??w.voice?.color??p.color;
    const g=w.voice?.gradient??d.gradient_fill;
    ctx.fillStyle=g&&!hot?.color?fill(ctx,g,w.w,w.h):color;
    const sweep=d.wipe_highlight,veil=d.light_veil_reveal;
    for(const style of [sweep,veil]){
      if(!style)continue;
      const word=style===sweep&&sweep.unit==="word"&&timing;
      const progress=saturate((t-(word?timing[0]:style.start_ms))/(word?timing[1]-timing[0]:style.duration_ms));
      const angle=rad(style.direction_angle);
      const range=word?w.w:l.w;
      const left=word?0:l.left-w.x;
      const mid=left+range/2,start=mid-Math.cos(angle)*range/2,end=mid+Math.cos(angle)*range/2;
      const grad=ctx.createLinearGradient(start,w.h*(.5-.5*Math.sin(angle)),end,w.h*(.5+.5*Math.sin(angle)));
      const front=progress*(1+style.softness)-style.softness*.5;
      grad.addColorStop(saturate(front-style.softness*.5),style===veil?color:style.color);
      if(style===veil)grad.addColorStop(saturate(front),style.color);
      grad.addColorStop(saturate(front+style.softness*.5),style===veil?"transparent":color);
      ctx.fillStyle=grad;
    }
    const draw=(s:string,x:number,u?:KinState)=>{
      ctx.save();
      if(u&&!w.shared){
        ctx.globalAlpha*=u.o;
        ctx.translate(w.w*.5+u.tx,w.h*.5+u.ty);
        ctx.rotate(rad(u.r));ctx.scale(u.s,u.s);ctx.translate(-w.w*.5,-w.h*.5);
        if(u.b>.05)ctx.filter="blur("+u.b+"px)";
      }
      ctx.translate(w.dx+x,w.dy);ctx.scale(w.sx,w.sy);
      if(d.outline?.width_px){
        ctx.lineJoin="round";ctx.strokeStyle=d.outline.color;ctx.lineWidth=d.outline.width_px*2;
        ctx.strokeText(s,0,0);
      }
      if(sh){
        ctx.save();ctx.shadowColor=sh.color;ctx.shadowBlur=sh.blur_px*dpi;ctx.globalAlpha*=sh.opacity;
        ctx.shadowOffsetX=sh.offset_x*dpi;ctx.shadowOffsetY=sh.offset_y*dpi;ctx.fillText(s,0,0);ctx.restore();
      }
      const glow=hot?.glow??w.voice?.glow??d.outer_glow;
      if(glow){
        ctx.save();ctx.shadowBlur=glow.radius_px*dpi;ctx.shadowColor=glow.color;
        for(let j=0;j<Math.ceil(glow.intensity);j++){ctx.globalAlpha=op*Math.min(1,glow.intensity-j)*(u?.o??1);ctx.fillText(s,0,0);}
        ctx.restore();
      }
      ctx.fillText(s,0,0);
      ctx.restore();
      if(scene.cursor&&(!u||u.o>.5))caret=[w.x+x+ctx.measureText(s).width*w.sx,w.y,w.h];
    };
    if(scene.character&&units){
      let str="";
      for(const ch of Array.from(w.text)){
        const advance=ctx.measureText(str+ch).width-ctx.measureText(ch).width;
        draw(ch,advance*w.sx,units[char++]);str+=ch;
      }
    }else draw(w.text,0,units?.[i]);
    ctx.restore();
  }
  if(d.texture_overlay){
    const {size,type,opacity}=d.texture_overlay;
    ctx.save();
    ctx.globalCompositeOperation="source-atop";
    const pattern=document.createElement("canvas"),n=type==="halftone"?Math.ceil(size*2):96;
    pattern.width=n;pattern.height=n;
    const c=pattern.getContext("2d")!;
    for(let x=0;x<n;x+=size)for(let y=0;y<n;y+=size){
      const random=Math.abs(Math.sin(x*31+y*171)*731.37)%1;
      c.fillStyle=random>.5&&type!=="halftone"?"white":"black";c.globalAlpha=type==="halftone"?1:random;
      if(type==="halftone"){c.beginPath();c.arc(x+size*.5,y+size*.5,size*.32,0,Math.PI*2);c.fill();}
      else c.fillRect(x,y,type==="paper"?size*2:size,type==="paper"?.65:size);
    }
    ctx.globalAlpha=opacity;ctx.fillStyle=ctx.createPattern(pattern,"repeat")!;ctx.fillRect(-pad,l.top-pad,W,H);ctx.restore();
  }
  if(scene.cursor&&caret&&Math.floor(t/470)%2===0){
    ctx.fillStyle=p.color;ctx.fillRect(caret[0],caret[1],Math.max(2,p.size*.045),caret[2]);
  }
  ctx.restore();
  return [-pad,l.top+dy-pad,W,H] as [number,number,number,number];
}

type InkTile={key:string;pixels:Atlas;rect:[number,number,number,number];height:number;box:[number,number,number,number]};
const atlas=new Map<string,InkTile>();
let allocated=0,measureCtx:OffscreenCanvasRenderingContext2D;

// Browsers do all shaping, kerning and rasterization. Paint clocks partition
// only when visible ink changes. A camera move never invalidates a glyph.
export function bakeInk(scene:InkScene,stacks:Map<string,Rect[]>,shot:string):InkTile{
  const ctx=measureCtx??=new OffscreenCanvas(1,1).getContext("2d")!;
  const p=scene.phrase,d=p.design,t=d.auto_clear_stack,clock=scene.clock;
  const n=d.word_timings?.filter(([start])=>start<=clock).length;
  const active=d.word_timings?.findIndex(([a,b])=>a<=clock&&clock<b);
  const layout=arrange(ctx,!d.fixed_slot_layout&&!d.shared_word_lock&&d.reveal_words&&n?
    {...scene,phrase:{...p,content:p.content.split(/\s+/).slice(0,n).join(" ")}}:scene);
  let dy=0;
  if(t){
    const key=shot+"/"+(typeof t==="object"?t.group:"default");
    const boxes=stacks.get(key)??[],pad=d.background_box?.padding_y??0;
    const x=p.x+layout.left,y=p.y+layout.top-pad;
    for(const r of boxes)if(r.x<x+layout.w&&x<r.x+r.w)dy=Math.max(dy,r.y+r.h+gutter(d)-y);
    boxes.push({x,y:y+dy,w:layout.w,h:layout.h+pad*2});stacks.set(key,boxes);
  }
  const phase=d.wipe_highlight||d.light_veil_reveal||d.active_word_style?.highlight_pill?clock:
    [n,active,scene.cursor&&Math.floor(clock/470)%2];
  const key=JSON.stringify([p,scene.peers,scene.units,scene.character,phase,dy]);
  const hit=atlas.get(key);
  if(hit){atlas.delete(key);atlas.set(key,hit);return hit;}
  const pixels=new OffscreenCanvas(1,1) as Atlas;
  const dpi=p.w<=2048?2:1;
  const rect=paint(pixels,scene,layout,dy,dpi)!;
  const tile:InkTile={pixels,key,rect,height:layout.h,box:[layout.left,layout.top+dy,layout.w,layout.h]};
  allocated+=pixels.width*pixels.height;
  while(atlas.size&&allocated>16000000){
    const old=atlas.values().next().value!;
    allocated-=old.pixels.width*old.pixels.height;
    atlas.delete(old.key);
  }
  atlas.set(key,tile);
  return tile;
}
export async function renderInk(entries:Map<InkElement,InkScene>,direct?:Map<InkElement,string>){
  if(!entries.size)return;

  const ctx=document.createElement("canvas").getContext("2d")!;
  const stacks=new Map<string,Rect[]>();
  for(const [el,scene] of [...entries].sort((a,b)=>a[1].phrase.y-b[1].phrase.y)){
    const p=scene.phrase,d=p.design,t=d.auto_clear_stack;
    const width=p.w;
    let l=arrange(ctx,scene);
    if(!d.fixed_slot_layout&&d.reveal_words&&d.word_timings&&!d.shared_word_lock){
      const n=d.word_timings.filter(([s])=>s<=scene.clock).length;
      if(!n){
        el.width=el.height=1;el.dataset.pad="0";
        el.__inkBounds={words:[],left:0,top:0,w:0,h:0,lines:0};el.__inkKey=undefined;
        const sibling=el.nextElementSibling as HTMLElement|null;
        if(sibling?.dataset.ink)sibling.style.visibility="hidden";
        continue;
      }
      l=arrange(ctx,{...scene,phrase:{...p,content:p.content.trim().split(/\s+/).slice(0,n).join(" ")}});
    }
    let dy=0;
    const group=typeof t==="object"?t.group:"default",gap=gutter(d);
    if(t&&!el.closest("[data-ghost]")){
      const shot=direct?.get(el)??el.closest<HTMLElement>("[data-key]")?.dataset.key?.split(":")[0]??"";
      const name=shot+"/"+group;
      const earlier=stacks.get(name)??[];
      const pad=d.background_box?.padding_y??0;
      const x=p.x+l.left,y=p.y+l.top-pad;
      for(const r of earlier)if(r.x<x+l.w&&x<r.x+r.w)dy=Math.max(dy,r.y+r.h+gap-y);
      earlier.push({x,y:y+dy,w:l.w,h:l.h+2*pad});stacks.set(name,earlier);
    }

    paint(el,scene,l,dy);
    if(direct?.has(el))continue;
    const outer=el.closest<HTMLElement>(".it");
    if(outer&&!outer.dataset.fixedH){outer.style.height=l.h+"px";outer.style.width=width+"px";}
  }

}

export function inkMetrics(el:InkElement){
  const r=el.getBoundingClientRect(),pad=Number(el.dataset.pad),l=el.__inkBounds!;
  const sx=r.width/el.width,sy=r.height/el.height;
  const words=l.words.map(w=>({text:w.text,x:r.x+(w.x+pad)*sx,y:r.y+(w.y-l.top+pad)*sy,w:w.w*sx,h:w.h*sy}));
  return {line_count:l.lines,words,text_rect:{x:r.x+(l.left+pad)*sx,y:r.y+pad*sy,w:l.w*sx,h:l.h*sy}};
}
