// A known interior needs only a run length. Unknown pixels store solved
// linear F, confidence and coverage. Also store premultiplied correction
// a(F-I) so an arbitrary transform can filter the residual with the matte.
import {deflateSync} from "node:zlib";

const linear=Float32Array.from({length:256},(_,i)=>i<11?i/3294.6:((i/255+.055)/1.055)**2.4);
const saturate=(x:number)=>Math.min(1,Math.max(0,x));
const quant=(x:number)=>Math.round(65535*saturate(x));
const dirs=Array.from({length:12},(_,i)=>[Math.cos(Math.PI*i/6),Math.sin(Math.PI*i/6)]);
const clamp=(x:number,n:number)=>x<0?0:x>=n?n-1:x|0;

export interface Guide {w:number;h:number;mask:Float32Array;rgb:Uint8Array}
export function stabilize(now:Guide,prev:Guide,strength:number){
  // Two native samples only, independent of seek order. Reject disocclusions.
  const out=now.mask.slice();
  for(let i=0;i<out.length;i++){
    const d=Math.abs(prev.mask[i]-out[i]);
    const k=3*i;
    const change=Math.max(Math.abs(now.rgb[k]-prev.rgb[k]),Math.abs(now.rgb[k+1]-prev.rgb[k+1]),
      Math.abs(now.rgb[k+2]-prev.rgb[k+2]));
    out[i]+=(prev.mask[i]-out[i])*.48*strength*saturate(1-d*3)*saturate(1-change/19);
  }
  return {...now,mask:out};
}

// Ridge-regularised inversion of I=aF+(1-a)B. Use the interior prior only
// where inversion is ill-conditioned.
function solve(v:number,B:number,F:number,a:number,confidence:number){
  const lambda=.014*(1-a);
  const estimate=(a*(v-(1-a)*B)+lambda*F)/(a*a+lambda);
  return saturate(v+(estimate-v)*confidence);
}

export function recover(rgb:Uint8Array,width:number,height:number,guide:Guide){
  if(rgb.length!==3*width*height)throw Error("invalid RGB frame");
  const {w,h,mask}=guide,sx=width/w,sy=height/h;
  const regions:number[]=[],pixels:number[]=[];
  const fg:number[]=[],bg:number[]=[];
  function mean(seeds:number[],offset:number){
    let a=0;
    for(const k of seeds)a+=linear[rgb[k+offset]];
    return a/Math.max(1,seeds.length);
  }
  let footY=0,footX=0,weight=0,area=0;
  // Use a variable trimap. Only cells within two logits of a contour or
  // with uncertain semantic confidence need the colour line solve.
  for(let y=0;y<h;y++){
    let start=-1;
    const y0=Math.round(y*sy),y1=Math.round((y+1)*sy);
    for(let x=0;x<=w;x++){
      const center=mask[y*w+x];
      const x0=Math.round(x*sx),x1=Math.round((x+1)*sx);
      let known=x===w?0:center>.98?1:center<.02?0:-1;
      if(x<w&&known>=0){
        for(const r of [1,2]){
          const a=mask[y*w+clamp(x-r,w)],b=mask[y*w+clamp(x+r,w)];
          const c=mask[clamp(y-r,h)*w+x],d=mask[clamp(y+r,h)*w+x];
          if(known?Math.min(a,b,c,d)<.96:Math.max(a,b,c,d)>.04){known=-1;break;}
        }
      }
      if(known===1){
        if(start<0)start=x0;
      }else if(start>=0){
        for(let j=y0;j<y1;j++)regions.push(j*width+start,x0-start);
        start=-1;
      }
      if(x===w)break;
      area+=center;
      if(center>.7){
        if(y>footY){footY=y;footX=weight=0;}
        footX+=x+.5;weight++;
      }
      if(known>=0)continue;
      fg.length=bg.length=0;
      // Locate hard seeds on both sides of the edge. Saturated hair detail
      // and narrow fingers often have very little support at proposal scale.
      for(const [dx,dy] of dirs){
        for(const distance of [1,2,3.5,5.5,8,12,18]){
          const i=clamp(x+.5+distance*dx,w),j=clamp(y+.5+distance*dy,h);
          const p=mask[j*w+i];
          if(p>.91||p<.06){
            (p>.91?fg:bg).push(3*(clamp((j+.5)*sy,height)*width+clamp((i+.5)*sx,width)));
            break;
          }
        }
      }
      const fr=mean(fg,0),fgreen=mean(fg,1),fb=mean(fg,2);
      const br=mean(bg,0),bgGreen=mean(bg,1),bb=mean(bg,2);
      const dr=fr-br,dg=fgreen-bgGreen,db=fb-bb;
      const contrast=dr*dr+dg*dg+db*db;
      const support=fg.length&&bg.length?contrast/(contrast+.004):0;
      for(let j=y0;j<y1;j++)for(let i=x0;i<x1;i++){
        const idx=j*width+i;
        const r=linear[rgb[idx*3]],g=linear[rgb[idx*3+1]],b=linear[rgb[idx*3+2]];
        const gx=(i+.5)/sx-.5,gy=(j+.5)/sy-.5;
        const tx=gx-Math.floor(gx),ty=gy-Math.floor(gy);
        const l=clamp(gx,w),right=clamp(gx+1,w),up=clamp(gy,h)*w,bot=clamp(gy+1,h)*w;
        const prior=(1-ty)*((1-tx)*mask[up+l]+tx*mask[up+right])+ty*((1-tx)*mask[bot+l]+tx*mask[bot+right]);
        const project=saturate(((r-br)*dr+(g-bgGreen)*dg+(b-bb)*db)/Math.max(.00001,contrast));
        const residual=(r-br-project*dr)**2+(g-bgGreen-project*dg)**2+(b-bb-project*db)**2;
        const confidence=support/(1+residual/(.012+.04*contrast));
        const a=saturate(prior+(project-prior)*confidence);
        if(a<.001)continue;
        const R=solve(r,br,fr,a,confidence),G=solve(g,bgGreen,fgreen,a,confidence),B=solve(b,bb,fb,a,confidence);
        pixels.push(idx&65535,idx>>>16,quant(a),quant(confidence),quant(R),quant(G),quant(B),
          Math.round((R-r)*a*32767),Math.round((G-g)*a*32767),Math.round((B-b)*a*32767));
      }
    }
  }
  const header=new Uint32Array([0x43554531,width,height,regions.length/2,pixels.length/10]);
  const data=deflateSync(Buffer.concat([Buffer.from(header.buffer),Buffer.from(new Uint32Array(regions).buffer),
    Buffer.from(new Uint16Array(pixels).buffer)]),{level:2});
  return {data,coverage:area/(w*h),contact:[footX/Math.max(1,weight)/w,(footY+1)/h],unknown:pixels.length/10};
}
