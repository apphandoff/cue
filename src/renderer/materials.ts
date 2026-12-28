import { parseColor } from "../color.js";
import { monotoneCubic } from "../math.js";
import { grounds,presets,type Ground,type Look,type Surface } from "../materials.js";
import type { FxScene } from "./types.js";
import type { Item,Shot } from "../schema.js";

type Uniforms=Record<string,number|number[]>;
const stops=(colors:(string|{color:string;position:number})[])=>{
  const out=colors.map((s,i)=>typeof s==="string"?{color:s,position:i/(colors.length-1)}:s);
  return {nc:out.length,stops:out.length?out.map(c=>c.position):[0],palette:out.length?out.flatMap(c=>parseColor(c.color)):[0,0,0,0]};
};
export function groundUniforms(g:Ground,t:number){
  const u:Uniforms={kind:grounds.indexOf(g.type),time:t/1000,seed:"seed" in g?g.seed:1,
    color:parseColor("color" in g?g.color:"#000000"),...stops([]),perceptual:1,params:[0,0,0,0],layer:0};
  switch(g.type){
    case "linear_gradient":Object.assign(u,stops(g.stops),{perceptual:+(g.blend_space==="oklab"),params:[g.angle_deg,0,0,0]});break;
    case "studio_vignette":Object.assign(u,stops([g.center_color,g.edge_color]),{params:[g.center_x,g.center_y,g.radius_x,g.radius_y]});break;
    case "paper_dot_grid":u.params=[g.dot_spacing_px,g.dot_size_px,g.dot_opacity,0];break;
    case "dark_ruled":u.params=[g.line_spacing_px,g.line_opacity,g.vignette_strength,0];break;
    case "textured_color":u.params=[g.noise,g.mottle,g.speckle,0];break;
    case "dark_mesh":u.params=[g.spacing_px,g.opacity,g.vignette_strength,0];break;
    case "starfield":u.params=[g.star_count,g.drift_speed,0,0];break;
    case "cloud_stage":u.color=parseColor(g.tint);u.params=[g.cloud_density,g.drift_speed,0,0];break;
    case "gradient_scrim":u.params=[["bottom","top","left","right"].indexOf(g.edge),g.height_pct/100,g.max_opacity,0];break;
    case "rule_of_thirds_grid":u.params=[g.line_width_px,g.opacity,0,0];break;
  }
  return u;
}
export function lookFx(l:Look,t:number):FxScene{
  const wheels=l.lift_gamma_gain,q=l.hsl_qualifier,v=l.vignette,window=l.power_window,hal=l.halation;
  const at=(v:number|Array<{t:number;v:number}>|undefined)=>Array.isArray(v)?monotoneCubic(v,t):v??.5;
  const u={
    preset:presets.indexOf(l.look_preset),strength:l.look_strength,perceptual:+(l.blend_space==="oklab"),
    primary:[l.exposure,l.contrast,l.contrast_pivot,l.gamma],balance:[l.saturation,l.vibrance,l.temperature,l.tint],
    tone:[l.shadows,l.highlights,l.whites,l.blacks],hue:l.hue_shift,skin:l.skin_protect,
    lift:wheels?.lift??[0,0,0],gamma:wheels?.gamma??[1,1,1],gain:wheels?.gain??[1,1,1],
    ...stops(l.color_ramp_lut??[]),qualifier:q?1:0,qHue:q?.hue??[0,360],qSat:q?.saturation??[0,1],
    qLum:q?.luminance??[0,1],qAmt:[q?.softness??.05,q?.invert?1:0],
    wind:window?["ellipse","rectangle","linear_gradient"].indexOf(window.shape)+1:0,
    win:[at(window?.x),at(window?.y),window?.width??1,window?.height??1],windFx:[window?.angle_deg??0,window?.feather??0,window?.invert?1:0],
    vignette:[v?.intensity??0,v?.size??.5,v?.softness??.25,v?.roundness??1],
    corner:parseColor(v?.color??"#000"),center:[v?.center_x??.5,v?.center_y??.5],screen:[1,0,0,0],
    hal:[hal?.amount??0,hal?.radius??0,hal?.threshold??1],
  };
  return {type:"studioGrade",key:"look",u,p:{curves:l.tone_curve,lut:l.custom_cube_lut}};
}
export function studioFx(o:Item|Shot,t:number,shotId:string){
  const fx:FxScene[]=[];
  const add=(type:string,u:Uniforms,p:Record<string,unknown>={})=>fx.push({key:type+fx.length,type,u,p});
  const legacy=(type:string,p:Record<string,unknown>)=>fx.push({key:type+fx.length,type,p});
  if("ground" in o&&o.ground&&"type" in o)add("studioGround",{...groundUniforms(o.ground,t),layer:1});
  if(o.look)fx.push(lookFx(o.look,t));
  for(const s of o.surfaces??[]){
    switch(s.type){
      case "film_grain":legacy("filmGrain",{stock:s.stock,size:s.size,intensity:s.intensity,rate:s.fps_rate,chroma:s.monochrome?0:.58,seed:s.seed});break;
      case "halftone":{
        const screen=[s.dot_pitch_px,s.angle_deg,s.strength,+(s.shape==="line")];
        const last=fx.at(-1);
        if(last?.type==="studioGrade"&&!(last.u!.screen as number[])[2])last.u!.screen=screen;
        else add("studioHalftone",{screen});
        break;
      }
      case "texture_overlay":add("studioTexture",{kind:["cloth_weave","paper_fiber","film_dust","custom"].indexOf(s.texture),
        opacity:s.opacity,overlay:+(s.blend_mode==="overlay"),scale:s.scale,rate:s.fps_cycle,seed:s.seed},{image:s.texture_image});break;
      case "gaussian_blur":legacy("blur",{radius:s.radius_px});break;
      case "directional_blur":legacy("directionalBlur",{radius:s.radius_px,angle:s.angle_deg});break;
      case "radial_blur":add("studioRadial",{center:[s.center_x,s.center_y],radius:s.radius_px,spin:+(s.mode==="spin")});break;
      case "bloom":legacy("bloom",{intensity:s.intensity,radius_px:s.radius_px,threshold:s.threshold,tint:s.tint,dispersion:s.dispersion,copies:2});break;
      case "chromatic_aberration":legacy("chromaticAberration",{amount:s.amount_px,radial:s.radial,angle:s.angle_deg});break;
      case "lens_distortion":legacy("lensDistortion",{k1:s.k1,k2:s.k2,scale:s.scale});break;
      case "fisheye":legacy("fisheye",{amount:s.amount});break;
      case "crt_screen":add("studioCrt",{warp:s.barrel_warp,scan:s.scanline_opacity,pitch:s.scanline_pitch,flicker:s.flicker_hz,glow:s.phosphor_glow});break;
      case "rgb_split":legacy("rgbSplit",{amount:s.amount_px,angle:s.angle_deg,speed:s.speed});break;
      case "digital_glitch":add("studioGlitch",{amount:s.amount,block:s.block_size,rgb:s.rgb_shift,scan:s.scanlines,speed:s.speed,seed:s.seed});break;
      case "light_leak":add("studioLeak",{color:parseColor(s.color),direction:s.direction,intensity:s.intensity,pulse:s.pulse_speed});break;
      case "displace":
        if(s.map_item_id)add("studioMap",{amount:s.amount_px,scale:s.scale,angle:s.angle_deg,speed:s.speed,seed:s.seed},{name:shotId+":matte:"+s.map_item_id});
        else legacy("displace",{amount:s.amount_px,scale:s.scale,angle:s.angle_deg,speed:s.speed,seed:s.seed});
        break;
      case "glass_refraction":legacy("glass",{pattern:s.pattern,refraction:s.refraction,blur:s.blur,scale:s.scale,highlight:s.highlight});break;
    }
  }
  return fx;
}
export function findSurface<K extends Surface["type"]>(owner:Shot|Item,key:K){
  return owner.surfaces?.find(s=>s.type===key) as Extract<Surface,{type:K}>|undefined;
}
