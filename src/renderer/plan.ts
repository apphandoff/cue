import type {VisionPlane} from "../vision/types.js";
import type {RGBA} from "../color.js";
import type {Rat} from "../clock.js";
import type {M4} from "./mat.js";
import type {Color,Pair,SampleRef} from "../media/index.js";

/** The GPU sees numeric draws and texture/mesh handles. All units have already been resolved. */
export type Paint = {top:RGBA;bottom:RGBA;local?:[number,number,number,number];uv?:[number,number,number,number];image?:string;screen?:boolean};
export type Filter =
  | {op:"transition";b:Layer;keep?:Layer;progress:number;tint:RGBA;mix:number}
  | {op:"mask";source:Layer;invert:boolean}
  | {op:"blur";sigma:number}
  | {op:"glow";strength:number;sigma:number}
  | {op:"shadow";offset:Pair;sigma:number;color:RGBA}
  | {op:"grade";exposure:number;contrast:number;saturation:number}
  | {op:"grain";rms:number;seed:number};
export type Lens={focus:number;gain:number;limit:number};
export interface Optics {
  lens?:Lens;lights:import("./lighting.js").Light[];
  capture?:{z:string;matte?:string;rays:Pair;extent:Pair};
  toView?:number[];
}
export interface Draw {
  optics?:Optics;extrusion?:number;normalMatrix?:number[];
  op:"draw";id:string;part?:string;matrix:M4;mesh:string;bounds:[number,number,number,number];
  paint:Paint; opacity:number; band?:number; plate?:Scene;
  split?:{key:string;behind?:Layer[];crossing?:{layers:Layer[];depth:string;band:number}};
}
export function opaqueDraw(d:Draw){
  return d.opacity===1&&!d.paint.image&&!d.plate&&d.paint.top[3]===1&&d.paint.bottom[3]===1;
}
export interface Stack {op:"stack";depthNear?:number;id:string;layers:Layer[];opacity:number;filters:Filter[]}
/** Convex polygon in normalized output coordinates, applied after all layer effects. */
export interface Clip {op:"clip";id:string;polygon:Pair[];layer:Layer}
export type Layer=Draw|Stack|Clip;
export type Subject={key:string;artifact:string;pts:number}&({matte:VisionPlane}|{z:VisionPlane});
export interface Scene { size:Pair;layers:Layer[] }
export interface Exposure extends Scene {time:Rat;weight:number}
export interface FramePlan {
  index:number; design:Pair; size:Pair; background:RGBA; samples:SampleRef[]; subjects:Subject[]; exposures:Exposure[];
}
export interface Mesh {positions:Float32Array;normals:Float32Array}
export interface PlaneInfo {
  key:string;size:Pair;rotation:number;format:"yuv"|"rgba"|"alpha"|"depth";depth:number;
  subsample?:Pair;color?:Color;compression?:"zlib";
}
export type OutputFormat="srgb"|"bt709"|"yuv420p";
export type GpuCommand=
  | {op:"source";plane:PlaneInfo}
  | {op:"mesh";key:string;vertices:number}
  | {op:"frame";serial:number;plan:FramePlan;transfer:OutputFormat;profile?:boolean}
  | {op:"release";sources:string[];meshes:string[]};
export interface DeviceInfo {renderer:string;samples:number;maxTexture:number;precision:number}
