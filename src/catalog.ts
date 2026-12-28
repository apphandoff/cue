import type {Expr,Fields,Call} from "./language.js";
import {fail,type SourceSpan} from "./errors.js";
export type Kind="object"|"channel"|"event"|"collection"|"relation"|"request"|"value"|"instance"|"camera";
export type Signature={
  kind:Kind;fields:string[];required:string[];defaults:Fields;types:Record<string,string>;
  readable:string[];phase:1|2;
};
export const q=(n:number,unit:string):Expr=>({q:[n,1],unit});
const zero=q(0,"px"),degrees=q(0,"deg"),instant=q(0,"f");
const clipTime={at:"instant",until:"instant"};
const pose={pos:"position",pivot:"position",scale:"scale",turn:"angle",tilt:"angle",yaw:"angle"};
const poseDefaults={scale:1,turn:degrees,tilt:degrees,yaw:degrees};
const compositing={opacity:"scalar",blur:"px",glow:"scalar",spread:"px"};
const compositeDefaults={opacity:1,blur:zero,glow:0,spread:q(24,"px")};
const geometry={fill:"paint",stroke:"paint",weight:"length"};
const paintDefaults={fill:"#FFFFFF",stroke:"#000000",weight:zero};
const sound={gain:"scalar",pan:"scalar",duck:"occurrence",reduction:"scalar",fade:"durations"};
const soundDefaults={gain:0,pan:0,reduction:8,fade:[instant,instant]};
const startEnd=["start","end"];
const ports=["box","outline","coverage"];
const names=(v:string)=>v.split(/\s+/).filter(Boolean);
function signature(kind:Kind,types:Record<string,string>,required="",defaults:Fields={},readable:string[]=[],phase:1|2=1):Signature{
  return {kind,fields:Object.keys(types),types,defaults,required:names(required),readable,phase};
}
function object(types:Record<string,string>,required:string,defaults:Fields={},paint=false):Signature{
  return signature("object",{...types,parent:"group",...clipTime,...pose,...compositing,...(paint?geometry:{})},required,
    {...poseDefaults,...compositeDefaults,...(paint?paintDefaults:{}),...defaults},[...startEnd,...ports]);
}
const media={width:"length",size:"size",fit:"string",radius:"length"};
const mediaDefaults={fit:"cover"};
const request=(fields:Record<string,string>,required="clip",defaults:Fields={},readable:string[]=[])=>signature(
  "request",{clip:"occurrence",...fields,provider:"string"},required,defaults,readable,2);
const relation=(fields:Record<string,string>,required:string,defaults:Fields={})=>signature("relation",fields,required,defaults,[],2);
const trackOutputs=["xy","uv","velocity","scale","angle","confidence","visible","axes"];
const anchorOutputs=["start","mid","end","peak","token","source"];
export const constructors:Record<string,Signature>={
  footage:object({asset:"asset",src:"range",at:"instant",rate:"scalar",map:"map",audio:"bool",show:"bool",fit:"string",
    ...sound,width:"length",size:"size",radius:"length"},"asset",{...soundDefaults,rate:1,show:true,fit:"cover"}),
  sound:signature("object",{asset:"asset",at:"instant",src:"range",sync:"instant",...sound,until:"instant",rate:"scalar",map:"map"},
    "asset",{...soundDefaults,rate:1},startEnd),
  "compose.text":object({text:"string",font:"font",size:"length",width:"length",tracking:"scalar",leading:"scalar",align:"string",
    features:"record",extrusion:"length",spans:"list",language:"string",direction:"string",script:"string"},"text",
    {align:"center",tracking:0,leading:{q:[23,20],unit:""}},true),
  "compose.shape":object({geometry:"outline",size:"size",width:"length",trim:"fractions",radius:"length",extrusion:"length",
    cap:"string",join:"string"},"geometry",{trim:[0,1]},true),
  "compose.image":object({asset:"asset",...media},"asset",mediaDefaults),
  "compose.video":object({clip:"occurrence",...media},"clip",mediaDefaults),
  group:object({mode:"string",parent:"group",camera:"camera",pos:"position",size:"canvasSize",at:"instant",until:"instant",
    width:"length",over:"occurrence"},"",{mode:"canvas"}),
  collection:signature("collection",{items:"record"},"items",{},["slots","count"]),
  camera:signature("camera",{focal:"px",pos:"position",turn:"angle",tilt:"angle",yaw:"angle",shutter:"angle",scene:"scene",near:"length"},
    "",{turn:degrees,tilt:degrees,yaw:degrees,shutter:degrees},["matrix","focal"]),
  event:signature("event",{at:"instant",peak:"duration",release:"duration"},"at",{peak:instant,release:instant},["start","end"]),
  motion:signature("channel",{path:"address",at:"instant",keys:"keys",ease:"ease",mode:"string",offset:"duration",stagger:"duration"},
    "path at keys",{ease:"smooth",mode:"replace",offset:instant,stagger:instant},["value"]),
  effects:signature("relation",{target:"object",type:"string",source:"coverage",invert:"bool",offset:"px2",blur:"px",color:"color",
    exposure:"scalar",contrast:"scalar",saturation:"scalar",rms:"scalar",seed:"scalar"},"target type",
    {invert:false,offset:[zero,zero],blur:zero,color:"#000000",exposure:0,contrast:1,saturation:1,rms:0}),
  transition:signature("relation",{a:"object",b:"object",at:"instant",until:"instant",keep:"coverage",expand:"px",tint:"color",mix:"scalar"},
    "a b at until",{expand:zero,tint:"#FFFFFF",mix:0},startEnd),
  speech_align:signature("request",{clip:"occurrence",transcript:"string",language:"string",provider:"string"},"clip",{},["tokens","pauses"]),
  word:signature("value",{word:"string",in:"occurrence",speaker:"string",nth:"index",token:"string"},"",{},anchorOutputs),
  pause:signature("value",{after:"word",min:"duration"},"after",{min:q(180,"ms")},["start","end","mid"]),
  transient:signature("value",{in:"source",nth:"index"},"in",{nth:1},["start","strength","source"]),
  track_person:request({part:"string",mirrored:"bool",seed:"uv",ref:"instant",subject:"subject"},"clip part",{},trackOutputs),
  track_point:request({seed:"uv",ref:"instant"},"clip seed ref",{},trackOutputs),
  track_surface:request({corners:"corners",ref:"instant",mode:"string"},"clip corners ref",{mode:"plane"},["H","mesh","visible"]),
  isolate_subject:request({seed:"uv",ref:"instant",positive:"list",negative:"list"},"clip seed ref",{},["alpha","coverage","validity"]),
  solve_camera:request({motion:"string",ref:"instant",focal:"px"},"clip",{motion:"auto"},["K","T","basis"]),
  reconstruct:request({ref:"instant",subject:"subject",mode:"string",motion:"string",constraints:"list",focal:"px",calibration:"record"},
    "clip ref",{mode:"relative",motion:"auto",constraints:[]},["K","T","Z","basis"]),
  follow:relation({target:"object",track:"track",ref:"instant",offset:"position",scene:"scene",axes:"string",view:"object"},
    "target track ref",{axes:"translate"}),
  camera_lock:relation({clip:"occurrence",track:"track",anchor:"px2",strength:"scalar",zoom:"scalar"},"clip track anchor",{strength:1,zoom:1}),
  pin:relation({target:"object",surface:"surface"},"target surface"),
  behind:relation({target:"object",subject:"subject",view:"object"},"target subject"),
  depth_occlusion:relation({target:"object",subject:"subject",scene:"scene",band:"length"},"target subject scene band"),
  at_depth:signature("value",{track:"track",scene:"scene"},"track scene",{},["pos","z"],2),
  world_light:relation({scene:"scene",target:"object",space:"string",pos:"position",direction:"vector",color:"color",power:"scalar",
    reach:"length",softness:"softness",shadows:"string",anchor:"point"},"scene target space color power",{shadows:"off"}),
  depth_blur:relation({target:"object",scene:"scene",camera:"camera",focus:"focus",gain:"px",limit:"px",
    focalLength:"physical",sensorWidth:"physical",fNumber:"scalar"},"target focus limit"),
  distribute_collection:relation({items:"collection",rule:"string",start:"position",step:"position",cell:"position",columns:"index",path:"outline",
    center:"position",rx:"length",ry:"length",rz:"length",phase:"angle",sweep:"angle",tilt:"angle",facing:"string",normal:"vector",closed:"bool"},
    "items rule",{phase:degrees,sweep:q(360,"deg"),tilt:degrees,facing:"fixed"}),
  field:signature("value",{items:"collection",expression:"value"},"items expression",{},["value"],2),
  property_relationship:relation({path:"address",expression:"value",mode:"string"},"path expression",{mode:"replace"}),
  use:signature("instance",{version:"tool"},"version",{},[],2),
  value:signature("value",{value:"value"},"value",{},["value"])
};
export const expressions:Record<string,[number,number]>={
  path:[1,1],gradient:[2,2],picture:[1,1],box:[1,2],length:[1,1],point:[2,2],tangent:[2,2],overlap:[2,2],distance:[2,2],
  project:[3,3],unproject:[4,4],bezier:[4,4],hermite:[2,2],spring:[3,3],velocity:[2,2],acceleration:[2,2],sample:[2,2],
  each:[1,1],select:[3,3],dot:[2,2],cross:[2,2],normalize:[1,1],lerp:[3,3],clamp:[3,3],smoothstep:[3,3],sin:[1,1],cos:[1,1],
  radians:[1,1],degrees:[1,1],abs:[1,1],min:[2,32],max:[2,32],floor:[1,1],random:[2,2],noise:[2,3],vec2:[2,2],vec3:[3,3]
};
export const partTypes={...pose,...compositing,...geometry};
export const partDefaults={...poseDefaults,...compositeDefaults};
export function argumentsOf(c:Call,span?:SourceSpan,signatureOverride?:Signature):Fields{
  const sig=signatureOverride??constructors[c.call];
  if(!sig||(!signatureOverride&&!Object.hasOwn(constructors,c.call)))fail("unknown_constructor","Unknown Cue constructor.",{observed:c.call,span});
  if(c.args.length>sig.fields.length)fail("extra_argument","Too many positional arguments.",{span,observed:c.args.length,required:sig.fields});
  const out:Fields={};
  c.args.forEach((x,i)=>out[sig.fields[i]]=x);
  for(const [k,x] of Object.entries(c.named)){
    if(!sig.fields.includes(k))fail("unknown_argument","No argument "+k+" on "+c.call+".",{span,observed:k,required:sig.fields});
    if(Object.hasOwn(out,k))fail("duplicate_argument","Argument supplied twice.",{span,observed:k});
    out[k]=x;
  }
  for(const name of sig.required)if(!Object.hasOwn(out,name))
    fail("missing_argument","Missing "+c.call+"."+name+".",{span,required:name});
  return out;
}
