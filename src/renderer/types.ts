// cue v0.2 — the FrameScene contract between the pure scene builder (node, scene.ts) and the page runtime
// (page.ts DOM patcher + gl.ts WebGL2 Float16 compositor). Type-only: imported by both sides.

import type {Design} from "../typography.js";
export interface TypePhrase {
  id:string;content:string;size:number;weight:number;family:string;italic:boolean;design:Design;
  color:string;align:string;lineHeight:number;x:number;y:number;w:number;
}
export interface InkScene {
  phrase:TypePhrase;
  peers:TypePhrase[];
  /** The optical pin is resolved after native shaping, in local ink coordinates. */
  pin?:[number,number]|"baseline";
  measure?:{matrix:number[];pivot?:number[]};
  clock:number; units?:KinState[]; character?:boolean; byLine?:boolean; cursor?:boolean;
}
/** One keyed DOM node. The page keeps a persistent Map<key, Element> and patches only what changed. */
export interface NodeScene {
  k: string;
  ink?:InkScene;
  /** Browser-local resolved source, only for a filtered CSS subtree. */
  frame?:{image:VideoFrame|ImageBitmap;rotation:number};
  /** Export projection of this local plane, in stage pixel coordinates. */
  projection?:number[];
  /** Change in homogeneous translation per pixel of auto-sized ink height. */
  pivotHeight?:number[];
  radius?:number;
  softFit?:{blur_radius:number;dim_brightness:number;desaturate:number};
  natural?:number[];
  isGround?:boolean;
  hud?:{color:string;width:number;label:string;dot?:string;time?:string;corners:boolean;family:string};
  /** tag (default "div"); "img" | "svg-html" (innerHTML is an svg string) | "span" | "canvas-gen" */
  tag?: string;
  cls?: string;
  st?: Record<string, string>;
  at?: Record<string, string>;
  /** innerHTML (svg markup / pre-rendered runs); diffed as a string */
  html?: string;
  txt?: string;
  ch?: NodeScene[];
  /** line-mode kinetic text: the page groups `.ku` units by laid-out line and applies lines[i] */
  kin?: { lines: KinState[]; caret?: string | null };
}

/** A resolved kinetic state for one unit (line/word/char/whole). */
export interface KinState { o: number; tx: number; ty: number; s: number; r: number; b: number; clip?: string; glow?: string }

export interface FxScene {
  key: string;
  type: string;
  p: Record<string, unknown>;
  /** resolved uniforms u_<name>: numbers, enum indices, bools as 0/1, colours as linear RGBA, vec2 */
  u?: Record<string, number | number[]>;
  /** universal sockets (item maps name the matte plate that renders that item) */
  maps?: Record<string, { source: string; item?: string; plate?: string; amount: number; invert: boolean }>;
  mask?: { shape: "rectangle" | "ellipse"; x: number; y: number; w: number; h: number; feather: number; inverted: boolean };
}

export interface GlassScene { refraction: number; blur: number; thickness: number; dispersion: number; highlight: number; tint: [number, number, number, number] }

export interface PlateScene {
  track?:"background"|"foreground";
  subject?:boolean;
  key: string;
  /** dom: composited content; adjust: effects applied to the accumulator under the plate's silhouette;
   *  matte: matte source (rendered, never composited); shape: silhouette for backdrop/glass */
  kind: "dom" | "adjust" | "matte" | "shape";
  nodes: NodeScene[];
  composite: boolean;
  /** pinned layers ignore the camera */
  nocam?: boolean;
  blend: string;
  opacity: number;
  fx: FxScene[];
  matte?: { src: string; mode: "alpha" | "alphaInverted" | "luma" | "lumaInverted" };
  /** asset mask: another plate's alpha multiplies this plate (set_layer_mask from_asset_id) */
  amask?: { src: string; inverted: boolean; opacity: number };
  backdrop?: { shape: string; blur: number; filters?: Record<string, number>; glass?: GlassScene };
  /** world depth (px, toward camera +) of the plate's root item */
  z: number;
  /** depth-of-field blur radius (px) and bokeh */
  dof?: { r: number; bokeh: string; cat_eye: number; anamorphic: number; boost: number; samples: number; portrait?: [number, number, number] };
  /** Screen-space velocity per ms (row-major) and clipped exposure interval. */
  mb?: {velocity:number[];exposure:[number,number];samples:number;adaptive:boolean};
  trails?: { mode: "motion" | "exposure" | "streaks"; decay: number; samples: number; length: number; dx: number; dy: number };
  /** item id whose on-screen box gives layer-FX bounds (warp, fabric, screen, agent glow) */
  owner?: string;
}

export type BgScene =
  | {kind:"ramp";gradient:import("../schema.js").Gradient}
  | {kind:"room";u:Record<string,number|number[]>}
  | {kind:"studio";u:Record<string,number|number[]>}
  | { kind: "color"; color: [number, number, number, number] }
  | { kind: "clear" }
  | { kind: "shader"; preset: string; colors: Array<[number, number, number]>; knobs: Record<string, number>; time: number; seed: number }
  | { kind: "noise"; color: [number, number, number, number]; intensity: number; time: number; seed: number }
  | { kind: "dom"; nodes: NodeScene[]; base: [number, number, number, number] };

export interface ShotScene {
  dither?:number;
  key: string;
  /** shot-local display ms / content ms / global ms */
  t: number; tc: number; tg: number;
  bg: BgScene;
  bgPost?: { dim: number; blur: number; grain: number; hue: number };
  persp: number;
  camCss: string;
  cam: { x: number; y: number; zoom: number; roll: number; distance: number; persp: number; whoosh: number; fov: number };
  plates: PlateScene[];
  post: FxScene[];
  /** transition styling for this shot (applied in GL) */
  tr?: { opacity: number; tx: number; ty: number; scale: number; clip?: [number, number, number, number]; mb?:PlateScene["mb"] };
}

export interface CustomScene { src: string; controls: Array<{ name: string; type: string }>; maps: string[] }

export interface FontScene { family: string; url: string; weight?: string; style?: string }

export interface SpliceScene {
  track:"background"|"foreground"|"all";kind:string;after:boolean;
  u:Record<string,number|number[]>;
}
export interface EncoderSettings {
  width:number;height:number;fps:number;codec:string;kind:"avc"|"hevc";q:number;gop:number;
}
export interface DecodeJob {
  crop?:[number,number,number,number];
  key:string;url:string;offset:number;
  config?:{codec:string;description:string;width:number;height:number;rotation:number};
  units:{offset:number;size:number;key:boolean;index:number;pts:number}[];
  uses:{url:string;index:number;first:number;last:number}[];
  raw:string;format:"RGBA"|"I420";first:number;last:number;width:number;height:number;
}
export interface FrameScene {
  compiled?:boolean;
  splice?:SpliceScene;
  fps?:number;
  w: number; h: number;
  label: string;
  fonts: FontScene[];
  shots: ShotScene[];
  overlay?: { color: [number, number, number]; opacity: number };
  customs: Record<string, CustomScene>;
  /** look LUT urls by key */
  luts: Record<string, string>;
  /** keep alpha (clear backgrounds) for alpha codecs */
  alpha: boolean;
  /** frames to discard before this one (trails pre-roll) is handled by the caller */
  seq?: number;
}

export interface MeasuredNode {
  id: string; type: string; rect: Rect; line_count?: number; text_rect?: Rect;
  words?:Array<Rect & {text:string}>;
  scroll_h?: number; client_h?: number; shot: string | null; moving?: boolean;
  clip_by?: { id: string; rect: Rect };
  parent_box?: { id: string; clip: boolean; rect: Rect };
}
export interface Rect { x: number; y: number; w: number; h: number }
