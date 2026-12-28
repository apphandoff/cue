import { parseColor,toCss } from "../color.js";
import type { Diagram } from "../graphics.js";
import { clamp,ease } from "../math.js";
import { flattenPath,pointAt,polyline,type Pt } from "../path.js";
import type {NodeScene} from "./types.js";

const rnd=(v:number)=>{const x=Math.sin(v*31.78+23)*24531.77;return x-Math.floor(x);};
const esc=(s:string)=>s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll('"',"&quot;").replaceAll(">","&gt;");
const color=(s:string)=>toCss(parseColor(s));
const pair=(x:number,y:number)=>x.toFixed(2)+","+y.toFixed(2);
export function diagram(g:Diagram,w:number,h:number,t:number,fps:number,draw:number,fonts:[string,string,string]):NodeScene {
  const ink=color("color" in g?g.color:"#faf7ee"),sw="stroke_width" in g?g.stroke_width:2;
  const accent=color("accent_color" in g?g.accent_color:"#ffc545");
  const duration="duration_ms" in g?g.duration_ms:0,stagger="stagger_ms" in g?g.stagger_ms:0;
  const progress=(i=0)=>clamp(draw*(duration?ease("settle",(t-stagger*i)/duration,duration):t>=stagger*i?1:0),0,1);
  const k=progress(),s=Math.min(w,h),parts:string[]=[];
  let timecode:string|undefined;
  function path(d:string,c=ink,width=sw,p=1,extra=""){
    if(p<=0)return;
    const trim=p<1?`pathLength="1" stroke-dasharray="${p} 2"`:"";
    parts.push(`<path fill="none" stroke="${c}" stroke-width="${width}" d="${d}" ${trim} ${extra}/>`);
  }
  function label(text:string,x:number,y:number,size:number,c=ink,anchor="start",font=0,limit=w){
    const value=Math.min(size,limit/Math.max(1,text.length*(font===1?.62:.61)));
    parts.push(`<text font-family="${esc(fonts[font])}" font-weight="${font===1?540:700}" font-size="${value}" fill="${c}" text-anchor="${anchor}" x="${x}" y="${y}">${esc(text)}</text>`);
  }
  const brackets=(x:number,y:number,width:number,height:number,l:number,p:number)=>{
    for(const i of [-1,1])for(const j of [-1,1]){
      const px=x+(i>0?width:0),py=y+(j>0?height:0);
      path(`M${px-i*l} ${py}H${px}V${py-j*l}`,ink,sw,p);
    }
  };
  switch(g.type){
    case "paper_wear":{
      const grit=Array.from({length:320},(_,i)=>`M${pair(rnd(i)*w,rnd(i+1211)*h)}l${3*rnd(i+213)} .55`).join("");
      parts.push(`<defs><filter id="fib" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency=".37 .69" numOctaves="3" seed="5"/><feColorMatrix type="saturate" values="0"/></filter>
      <radialGradient id="aging"><stop offset=".5" stop-color="#5d3811" stop-opacity="0"/><stop offset="1" stop-color="#55290e" stop-opacity=".35"/></radialGradient></defs>
      <rect width="100%" height="100%" opacity="${g.fiber}" filter="url(#fib)"/>
      <rect width="100%" height="100%" opacity="${g.wear}" fill="url(#aging)"/>
      <path d="${grit}" stroke="#573317" stroke-width=".65" opacity="${g.wear*.5}"/>`);
      break;
    }
    case "verdict_stamp":{
      const width=h*.046;
      const dash=g.border_style==="dashed"?'stroke-dasharray="10 5"':"";
      if(g.distressed)parts.push(`<defs><filter id="wear" x="-10%" y="-10%" width="120%" height="120%">
        <feTurbulence baseFrequency=".31" numOctaves="2" type="fractalNoise" seed="25" result="dust"/>
        <feColorMatrix in="dust" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 8 0 0 0 -2.3"/>
        <feComposite in="SourceGraphic" operator="in"/></filter></defs><g filter="url(#wear)">`);
      for(const m of g.border_style==="double"?[.5,1.75]:[.5]){
        parts.push(`<rect x="${width*m}" y="${width*m}" width="${w-2*m*width}" height="${h-2*m*width}" rx="${h*.05}" stroke="${ink}" stroke-width="${m<1?width:width*.44}" fill="none" ${dash}/>`);
      }
      const font=Math.min(.72*h,w*1.55/g.text.length);
      label(g.text,w*.5,h*.5+font*.4,font,ink,"middle",2,w*.94);
      if(g.distressed)parts.push("</g>");
      break;
    }
    case "viewfinder_hud":{
      if(g.corner_brackets)brackets(sw,sw,w-2*sw,h-2*sw,s*.086,1);
      const r=s*.013;
      if(Math.cos(t*.002*Math.PI*g.blink_rate)>=0)parts.push(`<circle cx="${s*.066}" cy="${s*.07}" r="${r}" fill="${color(g.rec_dot_color)}"/>`);
      label(g.label_text,s*.096,s*.082,s*.036,ink,"start",1,w*.55);
      if(g.timecode){
        const fr=Math.floor(t*fps/1000);
        timecode=[Math.floor(fr/fps/3600),Math.floor(fr/fps/60)%60,Math.floor(fr/fps)%60,fr%fps].map(v=>String(v).padStart(2,"0")).join(":");
        label(timecode,w-s*.055,h-s*.058,s*.029,ink,"end",1);
      }
      break;
    }
    case "focus_box":{
      if(g.flicker&&Math.floor(t/66)%4===1)break;
      if(g.style==="corner_brackets")brackets(sw/2,sw/2,w-sw,h-sw,s*.21,k);
      else parts.push(`<rect x="${sw/2}" y="${sw/2}" width="${w-sw}" height="${h-sw}" stroke-width="${sw}" stroke="${ink}" fill="none" ${g.style==="dashed"?`stroke-dasharray="${sw*3} ${sw*2}"`:""} opacity="${k}"/>`);
      break;
    }
    case "highlighter_sweep":{
      const width=w*g.sweep_progress*k;
      const pts=Array.from({length:42},(_,i)=>{
        const v=i>20?41-i:i;
        return pair(v/20*width+Math.sin(i*.5)*h*.035,(i>20?.89:.10)*h+(rnd(i)-.5)*h*.18*Number(g.rough_edge));
      });
      if(width>0)parts.push(`<polygon points="${pts.join(" ")}" fill="${ink}" fill-opacity=".82"/>`);
      break;
    }
    case "redaction_bar":parts.push(`<rect width="${w*g.reveal_progress*k}" height="${g.height_px??h}" fill="${ink}"/>`);break;
    case "arrow_path":{
      const [a,...rest]=g.points;
      const d="M"+a+" "+(rest.length===2?"Q"+rest.join(" "):rest.length===3?"C"+rest.join(" "):"L"+rest.join(" "));
      const pl=polyline(flattenPath(d,48)[0].points);
      const tip=pointAt(pl,k);
      const line="M"+pl.pts.filter((_,i)=>pl.cum[i]<pl.length*k).map(pt=>pt.join(" ")).concat([pair(tip.x,tip.y)]).join(" L");
      if(k>0)path(line,ink,sw,1,g.dash_pattern?`stroke-dasharray="${g.dash_pattern.join(" ")}"`:"");
      if(g.head_style!=="none"&&k>0){
        const r=sw*3.8;
        parts.push(`<path transform="translate(${tip.x} ${tip.y}) rotate(${tip.angle_deg})" d="M${-r} ${-r*.62}L0 0L${-r} ${r*.62}${g.head_style==="barbed"?`L${-r*.68} 0Z`:g.head_style==="filled"?"Z":""}" fill="${g.head_style==="open"?"none":ink}" stroke="${ink}" stroke-width="${sw}"/>`);
      }
      break;
    }
    case "hand_drawn_mark":{
      const points:Pt[]=[];
      for(let i=0;i<=72;i++){
        const u=i/72,theta=u*Math.PI*2.15,noise=(rnd(i)-.5)*g.roughness*sw;
        const pt:Pt=g.mark==="circle"?[w*(.5+.47*Math.cos(theta)),h*(.5+.43*Math.sin(theta)-.04*Math.cos(theta))]:
          g.mark==="checkmark"?[u*w,h*(u<.34?.43+u*1.3:.872-(u-.34)*1.24)]:
          [u*w,h*(g.mark==="underline"?.72-.14*Math.sin(u*Math.PI):.55-.16*u)];
        points.push([pt[0]+noise,pt[1]+noise+Math.sin(i*.24)*g.roughness*sw]);
      }
      path("M"+points.join(" L"),ink,sw,k);
      break;
    }
    case "basic_shapes":{
      const fill=g.shape==="hollow_ring"||g.shape==="hairline_divider"?"none":color(g.fill??"#ffffff");
      const stroke=g.stroke?color(g.stroke.color):fill==="none"?color(g.fill??"#ffffff"):"none";
      const attrs=`fill="${fill}" stroke="${stroke}" stroke-width="${g.stroke?.width_px??1}" opacity="${k}" ${g.dash?`stroke-dasharray="${g.dash.join(" ")}"`:""}`;
      if(g.shape==="rectangle")parts.push(`<rect width="${w}" height="${h}" rx="${g.corner_radius}" ${attrs}/>`);
      else if(g.shape==="circle"||g.shape==="hollow_ring")parts.push(`<ellipse cx="${w/2}" cy="${h/2}" rx="${w/2}" ry="${h/2}" ${attrs}/>`);
      else if(g.shape==="hairline_divider")parts.push(`<path d="M0 ${h/2}H${w*k}" ${attrs}/>`);
      else parts.push(`<path d="M${w/2} 0L${w} ${h/2}L${w/2} ${h}L0 ${h/2}Z" ${attrs}/>`);
      break;
    }
    case "bar_chart":{
      const total=g.values.length,scale=Math.max(...g.values,.0001);
      g.values.forEach((v,i)=>{
        const q=progress(i)*v/scale;
        if(g.orientation==="horizontal"){
          const pitch=h/total;
          label(g.labels[i],0,pitch*(i+.64),pitch*.44,ink,"start",0,w*.26);
          parts.push(`<rect x="${w*.3}" y="${pitch*(i+.2)}" rx="3" width="${w*.7*q}" height="${pitch*.6}" fill="${accent}"/>`);
        }else{
          const pitch=w/total;
          label(g.labels[i],pitch*(i+.5),h*.97,Math.min(h*.09,pitch*.25),ink,"middle",1,pitch*.92);
          parts.push(`<rect x="${pitch*(i+.14)}" y="${h*.82*(1.-q)}" rx="3" width="${pitch*.72}" height="${h*.82*q}" fill="${accent}"/>`);
        }
      });break;
    }
    case "line_chart":{
      const pts=g.points.flatMap((p,i)=>i&&g.step?[[p[0],g.points[i-1][1]] as Pt,p]:[p]);
      if(g.threshold_line!==undefined)path(`M0 ${g.threshold_line}H${w}`,ink,sw*.5,1,'opacity=".4" stroke-dasharray="7 8"');
      const f=stagger?g.points.slice(1).reduce((s,_,i)=>s+progress(i),0)/(g.points.length-1):k;
      path("M"+pts.join(" L"),ink,sw,f,g.glow?`style="filter:drop-shadow(0 0 ${g.glow}px ${ink})"`:"");
      if(g.highlight_dot&&f>0){
        const p=pointAt(polyline(pts),f);
        parts.push(`<circle cx="${p.x}" cy="${p.y}" r="${sw*2}" fill="${ink}"/>`);
      }break;
    }
    case "ranking_list":case "checklist":{
      const pitch=h/g.items.length;
      g.items.forEach((item,i)=>{
        const rank=g.type==="ranking_list";
        const f=rank&&!g.progressive_reveal?draw:progress(i);
        const active=rank?i===g.active_index:g.checked_indices.includes(i);
        const c=active?(rank?color(g.highlight_color):accent):ink;
        const y=(i+.5)*pitch,b=pitch*.45;
        parts.push(`<g opacity="${rank?f:1}">`);
        if(rank)label(String(i+1).padStart(2,"0"),0,y+.16*pitch,.38*pitch,c,"start",1);
        else{
          parts.push(`<rect x="2" y="${y-b/2}" rx="${b*.16}" width="${b}" height="${b}" stroke="${c}" stroke-width="${sw*.6}" fill="none" opacity=".65"/>`);
          if(active)path(`M${b*.18} ${y}l${b*.3} ${b*.27}l${b*.62} ${-b*.69}`,accent,sw,f);
        }
        label(item,pitch*.84,y+pitch*.155,pitch*.46,c,"start",0,w-pitch*.85);
        if(i)path(`M0 ${pitch*i}H${w}`,ink,sw*.38,1,'opacity=".22"');
        parts.push("</g>");
      });break;
    }
    case "icon_grid":{
      const cols=g.columns??Math.max(1,Math.ceil(Math.sqrt(g.total_count*w/h)));
      const pitch=Math.min(w/cols,h/Math.ceil(g.total_count/cols));
      const icon=g.icon_svg.replace(/<\/?svg\b[^>]*>/gi,""),vb=esc(g.icon_svg.match(/viewBox=["']([.\d\s-]+)["']/i)?.[1]??"0 0 24 24");
      for(let i=0;i<g.total_count;i++){
        const opacity=i<g.active_count?.18+.82*progress(i):.18;
        parts.push(`<svg x="${(i%cols+.1)*pitch}" y="${(Math.floor(i/cols)+.1)*pitch}" width="${pitch*.8}" height="${pitch*.8}" viewBox="${vb}" fill="currentColor" color="${accent}" opacity="${opacity}">${icon}</svg>`);
      }break;
    }
    case "versus_split":{
      const delta=Math.tan(g.tilt_deg*Math.PI/180)*h/2,m=w/2;
      for(let i=0;i<2;i++){
        const edge=i*w;
        parts.push(`<g opacity="${progress(i)}"><path fill="${color(g.colors[i])}" d="M${edge} 0 H${m+delta} L${m-delta} ${h} H${edge}Z"/>`);
        label(g.labels[i],(.25+i*.5)*w,h*.55,s*.15,ink,"middle",0,w*.41);
        parts.push("</g>");
      }
      path(`M${m+delta} 0 L${m-delta} ${h}`,ink,g.divider_width,k);
      break;
    }
  }
  const html=`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" overflow="visible" stroke-linecap="round" stroke-linejoin="round">${parts.join("")}</svg>`;
  const hud=g.type==="viewfinder_hud"?{color:ink,width:sw,corners:g.corner_brackets,label:g.label_text,family:fonts[1],
    dot:Math.cos(t*.002*Math.PI*g.blink_rate)>=0?color(g.rec_dot_color):undefined,
    time:timecode}:undefined;
  return {k:"graphic",hud,tag:"svg-html",cls:"pv",st:{position:"absolute",inset:"0",overflow:"visible"},html};
}
