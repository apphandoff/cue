// cue v0.2 — the pure scene builder: project + time → FrameScene (keyed DOM nodes grouped into GPU plates, per-plate
// and per-shot effect stacks, camera, backgrounds, transitions). Every number on screen comes from math.ts lanes here;
// the page runtime only patches the DOM and runs the WebGL2 compositor.
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { TypeDesign } from "../typography.js";
import { evaluateProject } from "../tokens.js";
import { studioFx, groundUniforms, findSurface } from "./materials.js";
import { activeSplice } from "./splice.js";
import { timeline, type Timeline } from "./world.js";
import { diagram } from "./graphics.js";
import { isolate,mediaClock } from "./isolate.js";
import { animatePose, motion, motionFx, perUnit, pathProgress, revealFx } from "./trajectory.js";
import { editEdge, pieceLayout } from "../math.js";
import { planes } from "../schema.js";

function ordered(items: Item[]) {
  if (!items.some(it => it.plane || it.layer_order !== undefined)) return items;
  const stack = (it: Item) => 100 * planes.indexOf(it.plane ?? "bg") + (it.layer_order ?? 0);
  return [...items].sort((a,b) => stack(a)-stack(b));
}
import {
  activeAtShots, cameraAt, clamp, contentTime, ease, laneAt, laneBlocks, lerp, noise1, numLane, poseAt, positionAt,
  seededShuffle, shotLaneAt, speedCutWhoosh, staggerOffsets, videoSourceAt,
  type CameraPose, type EvalCtx, type GlobalFrame, type Pose, type SignalSampler,
} from "../math.js";
import { parseColor, toCss, mixOklab } from "../color.js";
import { catmullRom, flattenPath, pathBounds, pointAt, polygonPath, polyline, roundedRectPath, type Pt } from "../path.js";
import { EFFECTS, fxDefault } from "../effects.js";
import { getPath } from "../lanes.js";
import { expandComponent } from "../ops/frames.js";
import {
  walkItems,
  type ArrangeLayoutSchema, type BoxItem, type CaptionsItem, type Comp, type Effect, type Gradient, type GroupItem, type IconItem,
  type ImageItem, type Item, type Kinetic, type Paint, type PathItem, type Project, type Shadow, type ShapeItem, type Shot,
  type Stroke, type TextItem, type VideoItem,
} from "../schema.js";
import type { z } from "zod";
import * as M from "./mat.js";
import { IDENTITY_KIN, combineKin, kinCss, kinState, kineticDials } from "./trajectory.js";
import type { TypePhrase, BgScene, FontScene, FrameScene, FxScene, KinState, NodeScene, PlateScene, ShotScene } from "./types.js";

// ───────────────────────────── context ─────────────────────────────

export interface MediaCtx {
  masks?:Map<string,string>;
  /** URL for an absolute file path (served by the localhost FileServer) */
  url(abs: string): string;
  /** asset-relative → absolute */
  asset(src: string): string;
  /** natural size of an image/video src */
  dims(src: string): { w: number; h: number };
  /** URL of the decoded frame a video piece shows at source ms */
  videoFrame(item: VideoItem, srcMs: number, piece: number): string;
}

export interface SpectrumSource { spectrum(soundId: string | undefined, tGlobal: number, bars: number, smoothing?: number): number[] }

export interface SceneCtx {
  project: Project;
  media: MediaCtx;
  signals?: (SignalSampler & Partial<SpectrumSource>) | null;
  alpha?: boolean;
  /** motion-blur & preview quality knobs */
  draft?: boolean;
  direct?:boolean;
  /** Layout requests have no pixel consumer. Keep positioned boxes and fonts,
   * but do not seek video or create matte paint nodes for them. */
  layoutOnly?:boolean;
  world?: Timeline;
}

// ───────────────────────────── small helpers ─────────────────────────────

const f2 = (n: number) => +n.toFixed(2);
const f3 = (n: number) => +n.toFixed(3);
const px = (n: number) => `${f2(n)}px`;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const escAttr = esc;

export function rgba(c: string, mul = 1): [number, number, number, number] {
  try { const [r, g, b, a] = parseColor(c); return [r, g, b, a * mul]; } catch { return [1, 0, 1, 1]; }
}
export function cssColor(c: string, mul = 1): string {
  const [r, g, b, a] = rgba(c, mul);
  return toCss([r, g, b, clamp(a, 0, 1)]);
}
function hash(n: number): number { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); }

// ───────────────────────────── fonts ─────────────────────────────

const require_ = createRequire(import.meta.url);
function fontsourceFile(pkg: string, file: string): string | null {
  try { const p = path.join(path.dirname(require_.resolve(`${pkg}/package.json`)), "files", file); return fs.existsSync(p) ? p : null; } catch { return null; }
}
/** Bundled OFL families. */
const BUNDLED: Record<string, { normal: [string, string]; italic?: [string, string] }> = {
  anton: { normal: ["@fontsource/anton", "anton-latin-400-normal.woff2"] },
  inter: { normal: ["@fontsource-variable/inter", "inter-latin-opsz-normal.woff2"], italic: ["@fontsource-variable/inter", "inter-latin-opsz-italic.woff2"] },
  fraunces: { normal: ["@fontsource-variable/fraunces", "fraunces-latin-full-normal.woff2"], italic: ["@fontsource-variable/fraunces", "fraunces-latin-full-italic.woff2"] },
  "space grotesk": { normal: ["@fontsource-variable/space-grotesk", "space-grotesk-latin-wght-normal.woff2"] },
  "jetbrains mono": { normal: ["@fontsource-variable/jetbrains-mono", "jetbrains-mono-latin-wght-normal.woff2"], italic: ["@fontsource-variable/jetbrains-mono", "jetbrains-mono-latin-wght-italic.woff2"] },
};
export const BUNDLED_FONTS = ["Inter", "Fraunces", "Space Grotesk", "JetBrains Mono", "Anton"];
/** @font-face rules registering the bundled families under their plain names (for helper pages: code_to_layers). */
export function bundledFontFaceCss(url: (file: string) => string): string {
  const out: string[] = [];
  for (const name of BUNDLED_FONTS) {
    const b = BUNDLED[name.toLowerCase()];
    for (const [style, f] of [["normal", b.normal], ["italic", b.italic]] as const) {
      const file = f ? fontsourceFile(...f) : null;
      if (file) out.push(`@font-face{font-family:"${name}";src:url("${url(file)}") format("woff2");font-weight:100 900;font-style:${style};font-display:block}`);
    }
  }
  return out.join("\n");
}
const DEFAULT_FAMILY = "Inter";

class Fonts {
  list = new Map<string, FontScene>();
  constructor(private media: MediaCtx, private brand?: Project["brand"]) {}
  /** Register a font string / url; returns a CSS font-family list. */
  family(font: string | undefined, url?: string): string {
    let fam = (font ?? DEFAULT_FAMILY).trim();
    if (this.brand?.fonts && this.brand.fonts[fam]) fam = this.brand.fonts[fam];
    const first = fam.split(",")[0].trim().replace(/^["']|["']$/g, "");
    if (url) {
      const id = `cue_${url.replace(/[^a-z0-9]/gi, "_").slice(-48)}`;
      if (!this.list.has(id)) this.list.set(id, { family: id, url: /^https?:/.test(url) ? url : this.media.url(this.media.asset(url)), weight: "1 1000" });
      return `"${id}", "${first}", ${DEFAULT_FAMILY}, sans-serif`;
    }
    const b = BUNDLED[first.toLowerCase()];
    if (b) {
      const fid = `cue-${first.toLowerCase().replace(/\s+/g, "-")}`;
      if (!this.list.has(fid)) {
        const n = fontsourceFile(...b.normal);
        if (n) this.list.set(fid, { family: fid, url: this.media.url(n), weight: "100 900", style: "normal" });
        const it = b.italic ? fontsourceFile(...b.italic) : null;
        if (it) this.list.set(`${fid}|i`, { family: fid, url: this.media.url(it), weight: "100 900", style: "italic" });
      }
      return `"${fid}", sans-serif`;
    }
    this.family(DEFAULT_FAMILY);
    return `"${first}", "cue-inter", sans-serif`;
  }
}

// ───────────────────────────── gradients & paints ─────────────────────────────

function stopColor(s: { color: string; opacity?: number }, mul = 1): string { return cssColor(s.color, (s.opacity ?? 1) * mul); }

/** CSS image for a gradient in a w×h box (linear/radial/angular via CSS in OkLab; diamond/mesh via page GEN). */
export function gradientCss(g: Gradient, w: number, h: number, angleOverride?: number, stopsOverride?: Gradient["stops"], timeMs = 0, mul = 1): string {
  const stops = stopsOverride ?? g.stops ?? [];
  const W = Math.max(1, w), H = Math.max(1, h);
  if (g.type === "diamond" || g.type === "mesh") {
    const spec = { type: g.type, stops: stops.map((s) => ({ c: rgba(s.color, (s.opacity ?? 1) * mul), p: s.position })), handles: g.handles ?? null, angle: angleOverride ?? g.angle ?? 0, mesh: g.mesh ? { ...g.mesh, nodes: g.mesh.nodes.map((n) => ({ ...n, c: rgba(n.color, (n.opacity ?? 1) * mul) })) } : null, t: g.mesh?.drift || g.mesh?.speed ? Math.round(timeMs) : 0, aspect: W / H };
    return `GEN${JSON.stringify(spec)}GEN`;
  }
  const sorted = [...stops].sort((a, b) => a.position - b.position);
  if (g.type === "linear") {
    let ang = angleOverride ?? g.angle ?? 180;
    let map = (p: number) => p;
    if (g.handles?.start && g.handles?.end && angleOverride === undefined) {
      const [sx, sy] = g.handles.start, [ex, ey] = g.handles.end;
      const dx = (ex - sx) * W, dy = (ey - sy) * H;
      ang = (Math.atan2(dx, -dy) * 180) / Math.PI;
      const a = (ang * Math.PI) / 180, dir = [Math.sin(a), -Math.cos(a)];
      const L = Math.abs(W * Math.sin(a)) + Math.abs(H * Math.cos(a));
      const proj = (x: number, y: number) => ((x - W / 2) * dir[0] + (y - H / 2) * dir[1]) / L + 0.5;
      const t0 = proj(sx * W, sy * H), t1 = proj(ex * W, ey * H);
      map = (p) => t0 + p * (t1 - t0);
    }
    return `linear-gradient(${f2(ang)}deg in oklab, ${sorted.map((s) => `${stopColor(s, mul)} ${f3(map(s.position) * 100)}%`).join(", ")})`;
  }
  const c = g.handles?.start ?? [0.5, 0.5];
  if (g.type === "radial") {
    const e = g.handles?.end;
    const rx = e ? Math.hypot((e[0] - c[0]) * W, (e[1] - c[1]) * H) : Math.hypot(W, H) / 2;
    const ry = g.handles?.width ? g.handles.width * H : rx;
    return `radial-gradient(${px(rx)} ${px(ry)} at ${f3(c[0] * 100)}% ${f3(c[1] * 100)}% in oklab, ${sorted.map((s) => `${stopColor(s, mul)} ${f3(s.position * 100)}%`).join(", ")})`;
  }
  return `conic-gradient(from ${f2(angleOverride ?? g.angle ?? 0)}deg at ${f3(c[0] * 100)}% ${f3(c[1] * 100)}% in oklab, ${sorted.map((s) => `${stopColor(s, mul)} ${f3(s.position * 360)}deg`).join(", ")})`;
}

let svgSeq = 0;
/** SVG filter markup (linearRGB) for image paint adjustments / exposure. */
function adjustFilter(id: string, adj: { exposure?: number; contrast?: number; saturation?: number; temperature?: number; tint?: number; highlights?: number; shadows?: number }): string {
  const e = Math.pow(2, adj.exposure ?? 0);
  const c = 1 + (adj.contrast ?? 0);
  const s = 1 + (adj.saturation ?? 0);
  const tmp = adj.temperature ?? 0, tn = adj.tint ?? 0;
  const r = e * (1 + 0.18 * tmp) * (1 + 0.06 * tn), g = e * (1 - 0.12 * tn), b = e * (1 - 0.18 * tmp) * (1 + 0.06 * tn);
  const hi = adj.highlights ?? 0, sh = adj.shadows ?? 0;
  const table = Array.from({ length: 9 }, (_, i) => {
    const x = i / 8;
    let y = x + sh * 0.35 * Math.pow(1 - x, 2) * x * 4 * 0.5 + hi * 0.35 * Math.pow(x, 2) * (1 - x) * 4 * 0.5;
    y = (y - 0.5) * c + 0.5;
    return f3(clamp(y, 0, 1));
  }).join(" ");
  return `<svg width="0" height="0" style="position:absolute"><filter id="${id}" color-interpolation-filters="linearRGB"><feColorMatrix type="saturate" values="${f3(s)}"/><feComponentTransfer><feFuncR type="linear" slope="${f3(r)}"/><feFuncG type="linear" slope="${f3(g)}"/><feFuncB type="linear" slope="${f3(b)}"/></feComponentTransfer><feComponentTransfer color-interpolation-filters="sRGB"><feFuncR type="table" tableValues="${table}"/><feFuncG type="table" tableValues="${table}"/><feFuncB type="table" tableValues="${table}"/></feComponentTransfer></filter></svg>`;
}

// ───────────────────────────── the builder ─────────────────────────────

interface RT {
  it: Item;
  key: string;
  /** outer node minus children (visuals in `vis`, kids separately) */
  outer: NodeScene;
  vis: NodeScene[];
  kids: RT[];
  /** silhouette visuals for backdrop/glass/adjustment plates */
  sil?: NodeScene[];
  aux?:Record<string,NodeScene[]>;
  gpu: PlateFx | null;
  /** world z (sum along chain) */
  z: number;
  /** screen-space matrix of the item's local plane (without kinetic per-unit) */
  m: M.M4;
  /** css transform-style flat → kids */
  pinned?: boolean;
  matteSource?: boolean;
  maskSource?: boolean;
  t: number;
}

interface PlateFx {
  fx: FxScene[];
  blend: string;
  matte?: PlateScene["matte"];
  amask?: { srcId: string; inverted: boolean; opacity: number };
  backdrop?: { blur: number; filters?: Record<string, number>; glass?: PlateScene["backdrop"] extends infer B ? B extends { glass?: infer G } ? G : never : never };
  adjust?: boolean;
  trails?: PlateScene["trails"];
}

type ShotRef = { shot: Shot; comp: Comp | null };

class ShotBuilder {
  W: number; H: number; fps: number;
  ectx: EvalCtx;
  byId = new Map<string, Item>();
  matteSources = new Set<string>();
  maskSources = new Set<string>();
  cam!: CameraPose;
  camM!: M.M4;
  private fixedPlate=false;
  camCss = "";
  fxDof: Record<string, unknown> | null = null;
  fxMb: Record<string, unknown> | null = null;
  moving = new Set<string>();
  seq = 0;

  constructor(public sc: SceneCtx, public fonts: Fonts, public ref: ShotRef, public t: number, public tc: number, public tg: number, public shotStart: number, public stage: { width: number; height: number }) {
    this.W = stage.width; this.H = stage.height;
    this.fps = sc.project.stage.fps;
    walkItems(ref.shot.items, (it) => {
      this.byId.set(it.id, it);
      for(const s of it.surfaces??[])if(s.type==="displace"&&s.map_item_id)this.matteSources.add(s.map_item_id);
      if (it.matte) this.matteSources.add(it.matte.source_id);
      if (it.mask?.from_asset_id) this.maskSources.add(it.mask.from_asset_id);
      for (const e of it.effects ?? []) for (const m of Object.values(e.maps ?? {})) if (m.item_id) this.maskSources.add(m.item_id);
    });
    for(const s of ref.shot.surfaces??[])if(s.type==="displace"&&s.map_item_id)this.matteSources.add(s.map_item_id);
    for (const e of ref.shot.effects ?? []) for (const m of Object.values(e.maps ?? {})) if (m.item_id) this.maskSources.add(m.item_id);
    this.ectx = { presets: sc.project.easing_presets, signals: sc.signals ?? null, shotStart, lookup: (id) => this.byId.get(id) ?? null };
  }

  num(it: Item, prop: string, t: number): number { return numLane(it, prop, t, this.ectx); }
  lane(it: Item, prop: string, t: number): number | string { return laneAt(it, prop, t, this.ectx); }
  animated(it: Item, prop: string): boolean { return (it.moves ?? []).some((m) => m.prop === prop) || (it.bindings ?? []).some((b) => b.prop === prop); }

  // ─────────── camera ───────────
  setupCamera(stopJitter: { x: number; y: number; r: number }): void {
    const shot = this.ref.shot;
    const cam = this.sc.world?.camera(shot, this.tc, this.tg, this.ectx) ?? cameraAt(shot, this.tc, { width: this.W, height: this.H, fps: this.fps }, this.ectx);
    cam.whoosh = speedCutWhoosh(shot, this.t);
    cam.x += stopJitter.x; cam.y += stopJitter.y; cam.roll_deg += stopJitter.r;
    this.cam = cam;
    const P = cam.perspective, D = cam.distance;
    // world → view, composed exactly as the CSS string below (origin at stage center)
    const parts: Array<[string, M.M4]> = [
      [`scale(${f3(cam.zoom)})`, M.scale(cam.zoom, cam.zoom)],
      [`rotate(${f3(-cam.roll_deg)}deg)`, M.rotZ(-cam.roll_deg)],
      [`translateZ(${f2(P)}px)`, M.translate(0, 0, P)],
      [`rotateX(${f3(-cam.tilt_deg)}deg)`, M.rotX(-cam.tilt_deg)],
      [`rotateY(${f3(cam.pan_deg)}deg)`, M.rotY(cam.pan_deg)],
      [`translateZ(${f2(-P)}px)`, M.translate(0, 0, -P)],
      [`translateZ(${f2(P - D)}px)`, M.translate(0, 0, P - D)],
      [`rotateX(${f3(cam.orbit_y_deg)}deg)`, M.rotX(cam.orbit_y_deg)],
      [`rotateY(${f3(-cam.orbit_x_deg)}deg)`, M.rotY(-cam.orbit_x_deg)],
      [`translate(${f2(-cam.x)}px, ${f2(-cam.y)}px)`, M.translate(-cam.x, -cam.y)],
    ];
    this.camCss = parts.map((p) => p[0]).join(" ");
    const c = M.translate(this.W / 2, this.H / 2), ci = M.translate(-this.W / 2, -this.H / 2);
    this.camM = M.chain(c, M.persp(P), ci, c, ...parts.map((p) => p[1]), ci);
  }
  camAt(t: number): M.M4 {
    const shot = this.ref.shot;
    const cam = this.sc.world?.camera(shot,t,this.tg+(t-this.tc),this.ectx) ?? cameraAt(shot, t, { width: this.W, height: this.H, fps: this.fps }, this.ectx);
    const P = cam.perspective, D = cam.distance;
    const c = M.translate(this.W / 2, this.H / 2), ci = M.translate(-this.W / 2, -this.H / 2);
    return M.chain(c, M.persp(P), ci, c, M.scale(cam.zoom, cam.zoom), M.rotZ(-cam.roll_deg), M.translate(0, 0, P), M.rotX(-cam.tilt_deg), M.rotY(cam.pan_deg), M.translate(0, 0, -P), M.translate(0, 0, P - D), M.rotX(cam.orbit_y_deg), M.rotY(-cam.orbit_x_deg), M.translate(-cam.x, -cam.y), ci);
  }

  /** screen-space corners of an item's local plane at time ts (for motion blur) */
  screenOf(it: Item, ts: number, withCam: boolean): Array<[number, number]> | null {

    const cam=withCam?(this.sc.world?.camera(this.ref.shot,ts,this.tg+(ts-this.tc),this.ectx) ?? cameraAt(this.ref.shot,ts,{width:this.W,height:this.H,fps:this.fps},this.ectx)):this.cam;
    const lt=this.sc.world?.local(it,this.tg + (ts-this.tc),ts) ?? ts;
    if (lt < it.start_ms || lt >= it.end_ms) return null;
    const pose = this.sc.world?.pose(it,lt,this.tg+(ts-this.tc),cam,this.ectx) ?? animatePose(poseAt(it, lt, this.ectx),it,lt,cam,this.ectx,this.W,this.H);
    const kin = this.itemKin(it, lt, 100, false);
    const lm = this.localMatrix(pose, pose.w ?? 0, pose.h ?? 0, kin);
    const cm = withCam ? this.camAt(ts) : this.camM;
    const full = it.pinned||it.layer_depth_z===0 ? lm : M.mul(cm, lm);
    return [[0, 0], [100, 0], [0, 100], [100, 100]].map(([x, y]) => M.project(full, x, y)) as Array<[number, number]>;
  }

  // ─────────── effects ───────────
  /** Resolve an effect stack at time t (lanes, bindings, wiggle, windows, looks' extras already expanded by ops). */
  effects(owner: { moves?: Item["moves"]; bindings?: Item["bindings"] }, list: Effect[] | undefined, t: number, evalLane: (prop: string) => number | string): FxScene[] {
    const out: FxScene[] = [];
    for (const e of list ?? []) {
      if (e.enabled === false) continue;
      if (e.start_ms !== undefined && t < e.start_ms) continue;
      if (e.end_ms !== undefined && t >= e.end_ms) continue;
      const p: Record<string, unknown> = structuredClone(e.params ?? {});
      const animated = new Set<string>();
      for (const m of owner.moves ?? []) if (m.prop.startsWith("fx:") && m.prop.endsWith(`:${e.id}`)) animated.add(m.prop);
      for (const b of owner.bindings ?? []) if (b.prop.startsWith("fx:") && b.prop.endsWith(`:${e.id}`)) animated.add(b.prop);
      for (const lane of animated) {
        const mm = /^fx:([A-Za-z0-9_]+)\.([A-Za-z0-9_.]+):(.+)$/.exec(lane);
        if (!mm || mm[1] !== e.type) continue;
        setPath(p, mm[2], evalLane(lane));
      }
      for (const w of e.wiggle ?? []) {
        const cur = Number(getPath(p, w.param) ?? fxDefault(e.type, w.param) ?? 0);
        setPath(p, w.param, cur + w.amount * noise1((t / 1000) * w.frequency + (w.seed ?? 1) * 17.31));
      }
      if (e.type === "colorGrade") resolveGradeWindows(p, t);
      const fx: FxScene = { key: e.id, type: e.type, p };
      if (e.mask) fx.mask = { shape: e.mask.shape, x: e.mask.x, y: e.mask.y, w: e.mask.w, h: e.mask.h, feather: e.mask.feather ?? 0, inverted: !!e.mask.inverted };
      if (e.maps) fx.maps = Object.fromEntries(Object.entries(e.maps).map(([k, m]) => [k, { source: m.source, item: m.item_id, ...(m.item_id ? { plate: `${this.ref.shot.id}:matte:${m.item_id}` } : {}), amount: m.amount ?? 1, invert: !!m.invert }]));
      fx.u = fxUniforms(e.type, p, this.sc.project.custom_effects);
      out.push(fx);
    }
    return out;
  }

  // ─────────── items ───────────
  /** Kinetic whole-item state (entrance/exit with stagger none, or non-text items). */
  itemKin(it: Item, t: number, size: number, unitMode: boolean): KinState {
    let st = IDENTITY_KIN;
    const brandEase = this.sc.project.brand?.motion?.easing;
    for (const which of ["entrance", "exit"] as const) {
      const k = it[which];
      if (!k) continue;
      if (unitMode && k.stagger_mode && k.stagger_mode !== "none") continue;
      const d = kineticDials(k, size);
      const dur = Math.max(1, k.duration_ms ?? 600);
      const easing = k.easing ?? defaultKinEase(k, brandEase);
      let p: number;
      if (which === "entrance") {
        const s0 = it.start_ms + (k.delay_ms ?? 0);
        p = ease(easing, clamp((t - s0) / dur, 0, 1), dur, this.sc.project.easing_presets);
      } else {
        const e1 = it.end_ms - (k.lead_ms ?? 0);
        const q = ease(easing, clamp((t - (e1 - dur - (k.delay_ms ?? 0))) / dur, 0, 1), dur, this.sc.project.easing_presets);
        p = 1 - q;
      }
      if (p >= 1 && which === "entrance") continue;
      if (p >= 1 && which === "exit") continue;
      st = combineKin(st, kinState(d, p));
    }
    return st;
  }

  /** Item local → parent matrix (CSS order) for projection. */
  localMatrix(pose: Pose, w: number, h: number, kin: KinState): M.M4 {
    return M.localMatrix(pose,w,h,kin);
  }

  resolve(it: Item, t: number, parentM: M.M4, parentZ: number, keyPrefix: string, depth: number): RT | null {
    if (it.hidden) return null;
    // Edits store integer milliseconds. A 2-frame edge at 30 fps is saved
    // as 67 ms and must activate on frame 2 (66.666...), not frame 3.
    const clock=Math.round(t);
    if (clock < it.start_ms || clock >= it.end_ms) return null;
    if(t<it.start_ms)t=it.start_ms;
    if (depth > 24) return null;
    if (it.type === "component") return this.component(it, t, parentM, parentZ, keyPrefix, depth);
    const boil=findSurface(it,"stop_motion_boil");
    const step=boil?boil.hold_frames*1000/this.fps:1;
    const held=Math.floor((t-it.start_ms)/step+1e-6);
    if(boil)t=it.start_ms+held*step;
    const pose = this.sc.world?.pose(it,t,this.tg,this.cam,this.ectx) ?? animatePose(poseAt(it, t, this.ectx),it,t,this.cam,this.ectx,this.W,this.H);
    if(boil){pose.x+=boil.jitter_px*(2*hash(held+boil.seed)-1);pose.y+=boil.jitter_px*(2*hash(held*13+boil.seed+7)-1);}
    const a = it as unknown as Record<string, unknown>;
    const size = typeof a.size === "number" ? (a.size as number) : Math.min(pose.w ?? 200, pose.h ?? 200);
    const unitText = it.type === "text";
    let kin = this.itemKin(it, t, size, unitText);
    const key = keyPrefix + it.id;
    const w = pose.w ?? 0, h = pose.h ?? 0;
    // constraints (non-layout parents animate w/h) are applied by the parent before calling resolve via __cw/__ch
    const lm = this.localMatrix(pose, w, h, kin);
    const m = M.mul(parentM, lm);
    const z = parentZ + pose.z;
    if ((it.moves ?? []).some((mv) => ["x", "y", "scale", "scale_x", "scale_y", "rotation_deg", "position", "z"].includes(mv.prop) && t >= mv.start_ms && t < mv.end_ms) || kin.tx || kin.ty || kin.s !== 1) this.moving.add(it.id);

    const outer = this.outerNode(it, pose, kin, key, t);
    const rt: RT = { it, key, outer, vis: [], kids: [], gpu: null, z, m, t };
    rt.pinned = !!it.pinned || it.layer_depth_z===0;
    if(this.sc.direct){
      // Camera attachment belongs to the entire top-level plate, including media in a pinned panel.
      if(depth===0)this.fixedPlate=rt.pinned;
      const projection=this.fixedPlate?m:M.mul(this.camM,m);
      outer.projection=[projection[0],projection[1],projection[3],projection[4],projection[5],projection[7],projection[12],projection[13],projection[15]];
      if(it.type==="text"&&it.design&&pose.h===undefined&&pose.pivot_y){
        const unit=M.mul(parentM,this.localMatrix(pose,w,1,kin));
        const atOne=this.fixedPlate?unit:M.mul(this.camM,unit);
        outer.pivotHeight=[12,13,15].map(i=>atOne[i]-projection[i]);
      }
      if(it.type==="video"||it.type==="image"){
        const dims=this.sc.media.dims(it.src);
        outer.natural=[dims.w,dims.h];
        if(it.type==="video")outer.softFit=it.blurred_bg_dials;
        const mask=it.mask;
        if(mask?.shape==="rectangle"&&!mask.inverted&&!this.num(it,"mask_inset",t)&&!this.num(it,"mask_expansion",t)
          &&!this.num(it,"mask_feather",t)&&this.num(it,"mask_opacity",t)===1)outer.radius=mask.corner_radius??0;
      }
      if(it.type==="shape"&&it.ground&&it.kind==="rectangle"&&!it.corner_radii&&!this.num(it,"radius",t)&&!it.stroke&&!it.fills?.length)outer.isGround=true;
    }
    const vis = rt.vis;
    switch (it.type) {
      case "video": case "image": this.media(it, pose, t, vis); break;
      case "text": this.text(it, pose, t, vis, outer); break;
      case "captions": this.captions(it, pose, t, vis, outer); break;
      case "shape": this.shape(it, pose, t, vis); break;
      case "path": this.pathItem(it, pose, t, vis); break;
      case "icon": this.icon(it, pose, t, vis); break;
      case "box": this.box(it as BoxItem, pose, t, vis, outer, rt, m, z, depth); break;
      case "group": this.group(it as GroupItem, pose, t, rt, m, z, depth); break;
      case "adjustment": vis.push({ k: "sil", cls: "pv", st: { position: "absolute", inset: "0", background: "#fff" } }); break;
      case "comp": this.compItem(it, pose, t, vis, rt); break;
    }
    if (it.type !== "box" && it.type !== "group" && it.type !== "adjustment") this.spectrum(it, pose, t, vis);
    rt.gpu = this.gpuOf(it, t, rt, pose);
    if (this.matteSources.has(it.id)) rt.matteSource = true;
    if (this.maskSources.has(it.id)) rt.maskSource = true;
    return rt;
  }

  outerNode(it: Item, pose: Pose, kin: KinState, key: string, t: number): NodeScene {
    const st: Record<string, string> = { position: "absolute", left: px(pose.x), top: px(pose.y) };
    if (pose.w !== undefined) st.width = px(pose.w);
    if (pose.h !== undefined) st.height = px(pose.h);
    st["transform-origin"] = `${f3(pose.pivot_x * 100)}% ${f3(pose.pivot_y * 100)}%`;
    const tf: string[] = [];
    if (kin.tx || kin.ty) tf.push(`translate(${f2(kin.tx)}px, ${f2(kin.ty)}px)`);
    if (pose.z) tf.push(`translateZ(${f2(pose.z)}px)`);
    if (pose.rotation_x_deg) tf.push(`rotateX(${f3(pose.rotation_x_deg)}deg)`);
    if (pose.rotation_y_deg) tf.push(`rotateY(${f3(pose.rotation_y_deg)}deg)`);
    if (pose.rotation_deg + kin.r) tf.push(`rotate(${f3(pose.rotation_deg + kin.r)}deg)`);
    if (pose.skew_x_deg || pose.skew_y_deg) tf.push(`skew(${f3(pose.skew_x_deg)}deg, ${f3(pose.skew_y_deg)}deg)`);
    const sx = pose.scale_x * kin.s, sy = pose.scale_y * kin.s;
    if (sx !== 1 || sy !== 1) tf.push(`scale(${f3(sx)}, ${f3(sy)})`);
    st.transform = tf.join(" ") || "none";
    const op = pose.opacity * kin.o;
    if (op < 1) st.opacity = String(f3(op));
    const filt = this.cssFilters(it, pose, kin.b);
    if (filt) st.filter = filt;
    if (kin.clip) st["clip-path"] = kin.clip;
    if (it.stacking === "3d" || it.type === "group" || it.type === "box") st["transform-style"] = it.stacking === "flat" ? "flat" : it.stacking === "3d" ? "preserve-3d" : "flat";
    const mk = this.maskCss(it, pose, t);
    if (mk) Object.assign(st, mk);
    const at: Record<string, string> = { "data-id": it.id, "data-type": it.type };
    if (this.moving.has(it.id)) at["data-moving"] = "1";
    if (it.type === "box" && (it as BoxItem).clip_content) at["data-clip"] = "1";
    if (it.type === "text" && (it as TextItem).box?.sizing === "fixed") at["data-fixed-h"] = "1";
    return { k: key, cls: "it", st, at };
  }

  cssFilters(it: Item, pose: Pose, extraBlur: number): string {
    const lf = it.layer_fx?.filters ?? {};
    const parts: string[] = [];
    const blur = pose.blur + (lf.blur ?? 0) + extraBlur;
    if (blur > 0.01) parts.push(`blur(${f2(blur)}px)`);
    const br = pose.brightness * (lf.brightness ?? 1);
    if (Math.abs(br - 1) > 1e-4) parts.push(`brightness(${f3(br)})`);
    const ct = pose.contrast * (lf.contrast ?? 1);
    if (Math.abs(ct - 1) > 1e-4) parts.push(`contrast(${f3(ct)})`);
    const sa = pose.saturation * (lf.saturation ?? 1);
    if (Math.abs(sa - 1) > 1e-4) parts.push(`saturate(${f3(sa)})`);
    const hue = pose.hue_deg + (lf.hue_deg ?? 0);
    if (hue) parts.push(`hue-rotate(${f2(hue)}deg)`);
    const gs = clamp(pose.grayscale + (lf.grayscale ?? 0), 0, 1);
    if (gs > 0) parts.push(`grayscale(${f3(gs)})`);
    const se = clamp(pose.sepia + (lf.sepia ?? 0), 0, 1);
    if (se > 0) parts.push(`sepia(${f3(se)})`);
    const inv = clamp(pose.invert + (lf.invert ?? 0), 0, 1);
    if (inv > 0) parts.push(`invert(${f3(inv)})`);
    return parts.join(" ");
  }

  maskCss(it: Item, pose: Pose, t: number): Record<string, string> | null {
    const mk = it.mask;
    if (!mk || mk.shape === "asset") return null;
    const w = Math.max(1, pose.w ?? this.W), h = Math.max(1, pose.h ?? this.H);
    const feather = Math.max(0, this.num(it, "mask_feather", t));
    const inset = this.num(it, "mask_inset", t) - this.num(it, "mask_expansion", t);
    const op = clamp(this.num(it, "mask_opacity", t), 0, 1);
    let shape: string;
    if (mk.shape === "rectangle") {
      const r = mk.corner_radius ?? 0;
      shape = `<rect x="${f2(inset)}" y="${f2(inset)}" width="${f2(Math.max(0, w - 2 * inset))}" height="${f2(Math.max(0, h - 2 * inset))}" rx="${f2(r)}"/>`;
    } else if (mk.shape === "ellipse") {
      shape = `<ellipse cx="${f2(w / 2)}" cy="${f2(h / 2)}" rx="${f2(Math.max(0, w / 2 - inset))}" ry="${f2(Math.max(0, h / 2 - inset))}"/>`;
    } else {
      let d = mk.d ?? "";
      if (!d && mk.contours) d = mk.contours.map((c) => contourPath(c)).join(" ");
      if (!d && mk.anchors) d = "M" + mk.anchors.map((p) => `${f2(p[0])} ${f2(p[1])}`).join(" L") + " Z";
      const grow = -inset;
      shape = `<path d="${escAttr(d)}"${grow ? ` stroke-width="${f2(Math.abs(grow) * 2)}" stroke="${grow > 0 ? "#fff" : "#000"}" stroke-linejoin="round"` : ""}/>`;
    }
    const id = "mf";
    const fill = mk.inverted ? `<rect width="${f2(w)}" height="${f2(h)}" fill="#fff"/><g fill="#000" fill-opacity="1"${feather ? ` filter="url(#${id})"` : ""}>${shape}</g>` : `<g fill="#fff"${feather ? ` filter="url(#${id})"` : ""}>${shape}</g>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${f2(w)}" height="${f2(h)}" viewBox="0 0 ${f2(w)} ${f2(h)}"><defs><filter id="${id}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${f2(feather / 2)}"/></filter></defs><g opacity="${f3(op)}">${fill}</g></svg>`;
    const url = `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
    return { "mask-image": url, "-webkit-mask-image": url, "mask-size": "100% 100%", "-webkit-mask-size": "100% 100%", "mask-mode": "luminance", "mask-repeat": "no-repeat", "-webkit-mask-repeat": "no-repeat" };
  }

  // ─────────── paints, shadows, strokes ───────────
  paintNodes(it: Item, t: number, w: number, h: number, shapeClip: { radius?: string; clip?: string; mask?: string }): NodeScene[] {
    const out: NodeScene[] = [];
    for (const p of it.fills ?? []) {
      if (p.visible === false) continue;
      const op = clamp(Number(this.lane(it, `fillOpacity:${p.id}`, t)), 0, 1);
      const st: Record<string, string> = { position: "absolute", inset: "0" };
      if (shapeClip.radius) st["border-radius"] = shapeClip.radius;
      if (shapeClip.clip) st["clip-path"] = shapeClip.clip;
      if (shapeClip.mask) { st["mask-image"] = shapeClip.mask; st["-webkit-mask-image"] = shapeClip.mask; st["mask-size"] = "100% 100%"; st["-webkit-mask-size"] = "100% 100%"; }
      if (op < 1) st.opacity = String(f3(op));
      if (p.blend_mode && p.blend_mode !== "normal") st["mix-blend-mode"] = cssBlend(p.blend_mode);
      const node: NodeScene = { k: `p_${p.id}`, cls: "pv", st };
      if (p.type === "solid") st.background = cssColor(String(this.lane(it, `fillColor:${p.id}`, t)));
      else if (p.type === "gradient" && p.gradient) {
        const g = p.gradient;
        const ang = this.animated(it, `fillGradientAngle:${p.id}`) ? Number(this.lane(it, `fillGradientAngle:${p.id}`, t)) : undefined;
        const stops = (g.stops ?? []).map((s, i) => ({ ...s, color: String(this.lane(it, `fillStopColor:${p.id}.${i}`, t)), position: Number(this.lane(it, `fillStopPosition:${p.id}.${i}`, t)) }));
        st["background-image"] = gradientCss(g, w, h, ang, g.stops ? stops : undefined, this.tg);
      } else if (p.type === "image" && p.image) {
        const im = p.image;
        const url = this.sc.media.url(this.sc.media.asset(im.src));
        const exposure = this.animated(it, `fillExposure:${p.id}`) ? Number(this.lane(it, `fillExposure:${p.id}`, t)) : im.adjustments?.exposure ?? 0;
        const adj = { ...(im.adjustments ?? {}), exposure };
        const rot = im.rotation ?? 0;
        const mode = im.scale_mode ?? "fill";
        const inner: Record<string, string> = { position: "absolute", "background-image": `url("${url}")`, "background-position": "center", "background-repeat": mode === "tile" ? "repeat" : "no-repeat" };
        const d = this.sc.media.dims(im.src);
        const sc = im.scale ?? 1;
        inner["background-size"] = mode === "fill" ? "cover" : mode === "fit" ? "contain" : mode === "tile" ? `${px(d.w * sc)} ${px(d.h * sc)}` : `${f2(sc * 100)}% auto`;
        if (rot === 90 || rot === 270) { Object.assign(inner, { left: px((w - h) / 2), top: px((h - w) / 2), width: px(h), height: px(w), transform: `rotate(${rot}deg)` }); }
        else Object.assign(inner, { inset: "0", transform: rot ? `rotate(${rot}deg)` : "none" });
        const hasAdj = Object.values(adj).some((v) => v);
        const fid = `af${++svgSeq % 1e6}`;
        if (hasAdj) inner.filter = `url(#${fid})`;
        st.overflow = "hidden";
        node.ch = [{ k: "img", st: inner }, ...(hasAdj ? [{ k: "flt", tag: "svg-html", html: adjustFilter(fid, adj), st: { position: "absolute", width: "0", height: "0" } }] : [])];
      }
      out.push(node);
    }
    return out;
  }

  shadowValues(it: Item, t: number): Array<Shadow & { x: number; y: number; blur: number; spread: number; opacity: number; color: string }> {
    return (it.shadows ?? []).map((s) => {
      const g = (k: string) => this.lane(it, `shadow_${k}:${s.id}`, t);
      let x = Number(g("x")), y = Number(g("y"));
      if (s.offset_space === "world") {
        const r = (-(it.rotation_deg ?? 0) * Math.PI) / 180;
        [x, y] = [x * Math.cos(r) - y * Math.sin(r), x * Math.sin(r) + y * Math.cos(r)];
      }
      return { ...s, x, y, blur: Math.max(0, Number(g("blur"))), spread: Number(g("spread")), opacity: clamp(Number(g("opacity")), 0, 1), color: String(g("color")) };
    });
  }

  /** Box-model shadows (boxes, media, comps): one layer per shadow so blend modes and show_behind work. */
  boxShadowNodes(it: Item, t: number, radius: string, clipPathD: string | null, w: number, h: number): { behind: NodeScene[]; inner: NodeScene[] } {
    const behind: NodeScene[] = [], inner: NodeScene[] = [];
    for (const s of this.shadowValues(it, t)) {
      const col = cssColor(s.color, s.opacity);
      const st: Record<string, string> = { position: "absolute", inset: "0", "border-radius": radius };
      if (s.blend_mode && s.blend_mode !== "normal") st["mix-blend-mode"] = cssBlend(s.blend_mode);
      if (s.type === "inner") {
        st["box-shadow"] = `inset ${px(s.x)} ${px(s.y)} ${px(s.blur)} ${px(s.spread)} ${col}`;
        if (clipPathD) st["clip-path"] = `path("${clipPathD}")`;
        inner.push({ k: `sh_${s.id}`, cls: "pv", st });
      } else {
        st["box-shadow"] = `${px(s.x)} ${px(s.y)} ${px(s.blur)} ${px(s.spread)} ${col}`;
        if (!s.show_behind) {
          const pad = Math.abs(s.x) + Math.abs(s.y) + s.blur * 2 + Math.abs(s.spread) + 50;
          const inside = clipPathD ?? roundedRectPath(w, h, parseRadius(radius, w, h));
          st["clip-path"] = `path(evenodd, "M${f2(-pad)} ${f2(-pad)} H${f2(w + pad)} V${f2(h + pad)} H${f2(-pad)} Z ${inside}")`;
        }
        behind.push({ k: `sh_${s.id}`, cls: "pv", st });
      }
    }
    return { behind, inner };
  }

  /** SVG filter defs + groups for vector shadows (shapes/paths/icons): drop + inner, spread via morphology. */
  svgShadows(it: Item, t: number, geom: string): { defs: string; behind: string; inner: string } {
    let defs = "", behind = "", inner = "";
    for (const s of this.shadowValues(it, t)) {
      const id = `s${s.id.replace(/[^A-Za-z0-9_]/g, "")}`;
      const [r, g, b, a] = rgba(s.color, s.opacity);
      const color = `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
      const morph = s.spread ? `<feMorphology operator="${s.spread > 0 ? "dilate" : "erode"}" radius="${f2(Math.abs(s.spread))}" in="SourceAlpha" result="m"/>` : `<feOffset in="SourceAlpha" result="m"/>`;
      const blend = s.blend_mode && s.blend_mode !== "normal" ? ` style="mix-blend-mode:${cssBlend(s.blend_mode)}"` : "";
      if (s.type === "inner") {
        defs += `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%">${morph}<feOffset in="m" dx="${f2(s.x)}" dy="${f2(s.y)}" result="o"/><feGaussianBlur in="o" stdDeviation="${f2(s.blur / 2)}" result="b"/><feComposite in="SourceAlpha" in2="b" operator="out" result="inv"/><feFlood flood-color="${color}" flood-opacity="${f3(a)}"/><feComposite in2="inv" operator="in" result="c"/><feComposite in="c" in2="SourceAlpha" operator="in"/></filter>`;
        inner += `<g filter="url(#${id})"${blend}>${geom}</g>`;
      } else {
        defs += `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%">${morph}<feOffset in="m" dx="${f2(s.x)}" dy="${f2(s.y)}" result="o"/><feGaussianBlur in="o" stdDeviation="${f2(s.blur / 2)}" result="b"/><feFlood flood-color="${color}" flood-opacity="${f3(a)}"/><feComposite in2="b" operator="in"/>${s.show_behind ? "" : ""}</filter>`;
        behind += `<g filter="url(#${id})"${blend}>${geom}</g>`;
      }
    }
    return { defs, behind, inner };
  }

  strokeAttrs(it: Item, st: Stroke | undefined, t: number, len: number): { attrs: string; width: number; align: string } {
    const color = String(this.lane(it, "stroke_color", t));
    const width = Math.max(0, this.num(it, "stroke_width", t));
    const op = clamp(this.num(it, "stroke_opacity", t), 0, 1);
    const align = st?.align ?? "center";
    const w = align === "center" ? width : width * 2;
    const parts = [`stroke="${cssColor(color)}"`, `stroke-width="${f2(w)}"`, `stroke-opacity="${f3(op)}"`, `fill="none"`];
    parts.push(`stroke-linecap="${st?.cap ?? (st?.dash_cap ?? "butt")}"`, `stroke-linejoin="${st?.join ?? "miter"}"`);
    if (st?.miter_angle) parts.push(`stroke-miterlimit="${f2(1 / Math.sin((st.miter_angle * Math.PI) / 360))}"`);
    let dash: number[] | null = null;
    if (st?.style === "dashed") dash = [st.dash ?? width * 3, st.gap ?? width * 2];
    else if (st?.style === "custom" && st.dashes?.length) dash = st.dashes;
    if (dash) {
      parts.push(`stroke-dasharray="${dash.map(f2).join(" ")}"`);
      if (st?.dash_cap) parts.push(`stroke-linecap="${st.dash_cap}"`);
    }
    const flow = (st?.flow ?? 0) * (t / 1000);
    const off = this.num(it, "stroke_dash_offset", t) - flow;
    if (off) parts.push(`stroke-dashoffset="${f2(off)}"`);
    void len;
    return { attrs: parts.join(" "), width, align };
  }

  /** Full SVG for a vector item: paints (via clip) + shadows + stroke with align/trim/reveal. */
  vector(it: Item, t: number, w: number, h: number, d: string, opts: { fill?: string; fillRule?: string; stroke?: Stroke; reveal?: number; trim?: [number, number]; viewBox?: [number, number, number, number]; closed: boolean; sides?: Stroke["sides"]; arrow?: Pt[] }): NodeScene[] {
    const out: NodeScene[] = [];
    const vb = opts.viewBox ?? [0, 0, w, h];
    const sxv = w / Math.max(1e-6, vb[2]), syv = h / Math.max(1e-6, vb[3]);
    const hasFills = (it.fills ?? []).some((p) => p.visible !== false);
    // paint stack via CSS clip-path (path in item px)
    const dPx = opts.viewBox ? scaledPath(d, sxv, syv, -vb[0] * sxv, -vb[1] * syv) : d;
    const fillColor = hasFills ? null : opts.fill ? String(this.lane(it, "fill_color", t)) : null;
    const reveal = clamp(opts.reveal ?? 1, 0, 1);
    const [ts, te] = opts.trim ?? [0, 1];
    const fr = opts.fillRule ?? "nonzero";
    const sh = this.svgShadows(it, t, `<path d="${escAttr(d)}" fill="#000" fill-rule="${fr}"/>`);
    const vbs = `${f2(vb[0])} ${f2(vb[1])} ${f2(vb[2])} ${f2(vb[3])}`;
    const base = `width="${f2(w)}" height="${f2(h)}" viewBox="${vbs}" preserveAspectRatio="none" style="position:absolute;left:0;top:0;overflow:visible"`;
    const needReveal = reveal < 1 || ts > 0 || te < 1;
    const big = Math.hypot(vb[2], vb[3]);
    const revealMask = (id: string, width: number) => `<mask id="${id}" maskUnits="userSpaceOnUse" x="${f2(vb[0] - big)}" y="${f2(vb[1] - big)}" width="${f2(vb[2] + 2 * big)}" height="${f2(vb[3] + 2 * big)}"><path d="${escAttr(d)}" pathLength="1" fill="none" stroke="#fff" stroke-width="${f2(width)}" stroke-linecap="butt" stroke-dasharray="0 ${f3(ts)} ${f3(Math.max(0, (te - ts) * reveal))} 2"/></mask>`;
    if (sh.behind) out.push({ k: "vsh", tag: "svg-html", cls: "pv", st: { position: "absolute", inset: "0", overflow: "visible" }, html: `<svg ${base}><defs>${sh.defs}</defs>${sh.behind}</svg>` });
    if (hasFills) {
      const clip = `path(${fr === "evenodd" ? "evenodd, " : ""}"${dPx}")`;
      const nodes = this.paintNodes(it, t, w, h, { clip });
      if (needReveal) {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${f2(w)}" height="${f2(h)}" viewBox="${vbs}" preserveAspectRatio="none">${revealMask("m", big * 0.5)}<rect x="${vb[0]}" y="${vb[1]}" width="${vb[2]}" height="${vb[3]}" fill="#fff" mask="url(#m)"/></svg>`;
        const url = `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
        out.push({ k: "vf", cls: "pv", st: { position: "absolute", inset: "0", "mask-image": url, "-webkit-mask-image": url, "mask-size": "100% 100%" }, ch: nodes });
      } else out.push(...nodes);
    }
    let svg = `<svg ${base}><defs>${sh.defs}`;
    const sw = opts.stroke ? Math.max(0, this.num(it, "stroke_width", t)) : 0;
    const strokeOn = !!opts.stroke && sw > 0;
    if (needReveal) svg += revealMask("rf", big * 0.5) + (strokeOn ? revealMask("rs", sw * 2 + 4) : "");
    if (strokeOn && opts.stroke!.align && opts.stroke!.align !== "center") {
      svg += opts.stroke!.align === "inside"
        ? `<clipPath id="ci"><path d="${escAttr(d)}" fill-rule="${fr}"/></clipPath>`
        : `<mask id="mo" maskUnits="userSpaceOnUse" x="${f2(vb[0] - big)}" y="${f2(vb[1] - big)}" width="${f2(vb[2] + 2 * big)}" height="${f2(vb[3] + 2 * big)}"><rect x="${f2(vb[0] - big)}" y="${f2(vb[1] - big)}" width="${f2(vb[2] + 2 * big)}" height="${f2(vb[3] + 2 * big)}" fill="#fff"/><path d="${escAttr(d)}" fill="#000" fill-rule="${fr}"/></mask>`;
    }
    svg += `</defs>`;
    if (fillColor) svg += `<path d="${escAttr(d)}" fill="${cssColor(fillColor)}" fill-rule="${fr}"${needReveal ? ` mask="url(#rf)"` : ""}/>`;
    svg += sh.inner;
    if (strokeOn) {
      const sa = this.strokeAttrs(it, opts.stroke, t, 0);
      const wrapA = opts.stroke!.align === "inside" ? ` clip-path="url(#ci)"` : opts.stroke!.align === "outside" ? ` mask="url(#mo)"` : "";
      let geom = `<path d="${escAttr(d)}" ${sa.attrs}/>`;
      const sides = opts.sides;
      if (sides && it.type === "shape" && (it as ShapeItem).kind === "rectangle") {
        const L: string[] = [];
        if (sides.top !== false) L.push(`M0 0 H${f2(vb[2])}`);
        if (sides.right !== false) L.push(`M${f2(vb[2])} 0 V${f2(vb[3])}`);
        if (sides.bottom !== false) L.push(`M0 ${f2(vb[3])} H${f2(vb[2])}`);
        if (sides.left !== false) L.push(`M0 0 V${f2(vb[3])}`);
        geom = `<path d="${L.join(" ")}" ${sa.attrs}/>`;
      }
      svg += `<g${wrapA}><g${needReveal ? ` mask="url(#rs)"` : ""}>${geom}</g></g>`;
      if (opts.arrow) {
        const [p0, p1] = opts.arrow;
        const ang = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
        const L = Math.max(10, sw * 4);
        const a1 = [p1[0] - L * Math.cos(ang - 0.45), p1[1] - L * Math.sin(ang - 0.45)], a2 = [p1[0] - L * Math.cos(ang + 0.45), p1[1] - L * Math.sin(ang + 0.45)];
        if (reveal >= 0.98) svg += `<path d="M${f2(a1[0])} ${f2(a1[1])} L${f2(p1[0])} ${f2(p1[1])} L${f2(a2[0])} ${f2(a2[1])}" ${sa.attrs}/>`;
      }
    }
    svg += `</svg>`;
    out.push({ k: "vec", tag: "svg-html", cls: "pv", st: { position: "absolute", inset: "0", overflow: "visible" }, html: svg });
    return out;
  }

  // ─────────── item kinds ───────────
  media(it: VideoItem | ImageItem, pose: Pose, t: number, vis: NodeScene[]): void {
    if(this.sc.layoutOnly&&it.type==="video")return;
    const W = pose.w ?? this.W, H = pose.h ?? this.H;
    const d = this.sc.media.dims(it.src);
    const crop = { top: this.num(it, "crop_top", t), right: this.num(it, "crop_right", t), bottom: this.num(it, "crop_bottom", t), left: this.num(it, "crop_left", t) };
    const fit = fitRect(d.w, d.h, W, H, it.fit ?? "cover", crop);
    if (it.type === "video" && it.reframe_crop) {
      const {focus_x,focus_y,zoom} = it.reframe_crop;
      fit.width *= zoom; fit.height *= zoom;
      fit.left = (W-fit.width)*focus_x;
      fit.top = (H-fit.height)*focus_y;
      fit.clip_left = Math.max(0,fit.left); fit.clip_top = Math.max(0,fit.top);
      fit.clip_w = Math.min(W,fit.width); fit.clip_h = Math.min(H,fit.height);
    }
    let url: string;
    if (it.type === "video") { const s = videoSourceAt(it, mediaClock(it,t,this.fps)); url = this.sc.media.videoFrame(it, s.src_ms, s.piece); }
    else url = this.sc.media.url(this.sc.media.asset(it.src));
    const radius = "0";
    const sh = this.boxShadowNodes(it, t, radius, null, W, H);
    vis.push(...sh.behind);
    if (it.type==="video" && it.blurred_bg_dials) {
      const {blur_radius:r,dim_brightness:b,desaturate:s}=it.blurred_bg_dials;
      vis.push({k:"soft-fit",cls:"pv",st:{position:"absolute",inset:"0",overflow:"hidden"},
        ch:[{k:"under",tag:"img",at:{src:url},st:{position:"absolute",width:"100%",height:"100%","object-fit":"cover",
          transform:"scale("+(1+4*r/Math.min(W,H))+")",filter:"blur("+px(r)+") brightness("+b+") saturate("+(1-s)+")"}}]});
    }
    const exposure = this.num(it, "exposure", t);
    const fid = `ex${++svgSeq % 1e6}`;
    const imgSt: Record<string, string> = { position: "absolute", left: px(fit.left - fit.clip_left), top: px(fit.top - fit.clip_top), width: px(fit.width), height: px(fit.height), "max-width": "none" };
    if (exposure) imgSt.filter = `url(#${fid})`;
    vis.push({
      k: "media", cls: "pv", st: { position: "absolute", left: px(fit.clip_left), top: px(fit.clip_top), width: px(fit.clip_w), height: px(fit.clip_h), overflow: "hidden" },
      ch: [{ k: "img", tag: "img", at: { src: url, decoding: "sync" }, st: imgSt }, ...(exposure ? [{ k: "flt", tag: "svg-html", html: adjustFilter(fid, { exposure }), st: { position: "absolute", width: "0", height: "0" } } as NodeScene] : [])],
    });
    vis.push(...this.paintNodes(it, t, W, H, {}));
    vis.push(...sh.inner);
  }

  box(it: BoxItem, pose: Pose, t: number, vis: NodeScene[], outer: NodeScene, rt: RT, m: M.M4, z: number, depth: number): void {
    const w = pose.w ?? 0, h = pose.h ?? 0;
    const r = this.num(it, "radius", t);
    const radii = (it.corner_radii ?? [r, r, r, r]) as [number, number, number, number];
    const smooth = it.corner_smoothing ?? 0;
    const squircle = smooth > 0 ? roundedRectPath(w, h, radii, smooth) : null;
    const radius = squircle ? "0" : radii.map(px).join(" ");
    const clip = squircle ? `path("${squircle}")` : undefined;
    const sh = this.boxShadowNodes(it, t, radius, squircle, w, h);
    vis.push(...sh.behind);
    const fillC = String(this.lane(it, "fill_color", t));
    const hasFills = (it.fills ?? []).some((p) => p.visible !== false);
    const bodySt: Record<string, string> = { position: "absolute", inset: "0", "border-radius": radius };
    if (clip) bodySt["clip-path"] = clip;
    if (!hasFills && (it.fill || this.animated(it, "fill_color"))) bodySt.background = cssColor(fillC);
    if (bodySt.background) vis.push({ k: "body", cls: "pv", st: bodySt });
    vis.push(...this.paintNodes(it, t, w, h, { radius, clip }));
    vis.push(...sh.inner);
    const bw = this.num(it, "border_width", t) || (this.animated(it, "stroke_width") ? this.num(it, "stroke_width", t) : 0);
    if (bw > 0) {
      const bc = this.animated(it, "stroke_color") ? String(this.lane(it, "stroke_color", t)) : String(this.lane(it, "border_color", t));
      if (squircle) vis.push({ k: "border", tag: "svg-html", cls: "pv", st: { position: "absolute", inset: "0", overflow: "visible" }, html: `<svg width="${f2(w)}" height="${f2(h)}" style="position:absolute;overflow:visible"><clipPath id="bc"><path d="${squircle}"/></clipPath><path d="${squircle}" fill="none" stroke="${cssColor(bc)}" stroke-width="${f2(bw * 2)}" clip-path="url(#bc)"/></svg>` });
      else vis.push({ k: "border", cls: "pv", st: { position: "absolute", inset: "0", "border-radius": radius, border: `${px(bw)} solid ${cssColor(bc)}`, "box-sizing": "border-box" } });
    }
    rt.sil = [{ k: "sil", cls: "pv", st: { position: "absolute", inset: "0", "border-radius": radius, background: "#fff", ...(clip ? { "clip-path": clip } : {}) } }];
    // children: layout / cloner / plain
    const st = outer.st!;
    if (it.clip_content) { st.overflow = "clip"; if (clip) st["clip-path"] = st["clip-path"] && st["clip-path"] !== "none" ? st["clip-path"] : clip; else st["border-radius"] = radius; }
    const lay = it.layout?.enabled !== false ? it.layout : undefined;
    if (it.repeat) { this.cloner(it, pose, t, rt, m, z, depth); return; }
    if (lay) {
      Object.assign(st, {
        display: "flex", "flex-direction": lay.direction, "flex-wrap": lay.wrap ? "wrap" : "nowrap",
        gap: `${px(lay.row_gap ?? lay.gap ?? 0)} ${px(lay.gap ?? 0)}`,
        "align-items": ({ start: "flex-start", center: "center", end: "flex-end", stretch: "stretch", baseline: "baseline" } as Record<string, string>)[lay.align ?? "start"],
        "justify-content": ({ start: "flex-start", center: "center", end: "flex-end", "space-between": "space-between", "space-around": "space-around", "space-evenly": "space-evenly" } as Record<string, string>)[lay.justify ?? "start"],
        "box-sizing": "border-box",
      });
      const pd = lay.padding;
      if (pd !== undefined) st.padding = Array.isArray(pd) ? pd.map(px).join(" ") : px(pd);
      if (lay.width_sizing === "hug") { delete st.width; st.width = "max-content"; }
      if (lay.height_sizing === "hug") { delete st.height; st.height = "max-content"; }
    }
    const kids = ordered(it.children ?? []);
    const rw = it.w ?? w, rh = it.h ?? h;
    const followM = it.members_follow === false ? M.mul(m, M.translate(0, 0)) : m;
    for (const c of kids) {
      const crt = this.resolveChild(c, t, followM, z, rt.key + "/", depth, it, w, h, rw, rh, !!lay);
      if (crt) rt.kids.push(crt);
    }
  }

  /** Child in a box: sizing constraints (non-layout parents resized via lanes) + flow styles (layout parents). */
  resolveChild(c: Item, t: number, m: M.M4, z: number, prefix: string, depth: number, parent: BoxItem | GroupItem, pw: number, ph: number, rw: number, rh: number, flow: boolean): RT | null {
    let item = c;
    const sz = c.sizing;
    if (!flow && sz?.constraints && (pw !== rw || ph !== rh)) {
      item = structuredClone(c);
      const dx = pw - rw, dy = ph - rh;
      const H = sz.constraints.h, V = sz.constraints.v;
      if (H === "right") item.x += dx; else if (H === "center") item.x += dx / 2;
      else if (H === "stretch") item.w = Math.max(1, (item.w ?? 0) + dx);
      else if (H === "scale") { item.x *= pw / rw; if (item.w) item.w *= pw / rw; }
      if (V === "bottom") item.y += dy; else if (V === "center") item.y += dy / 2;
      else if (V === "stretch") item.h = Math.max(1, (item.h ?? 0) + dy);
      else if (V === "scale") { item.y *= ph / rh; if (item.h) item.h *= ph / rh; }
    }
    if (!flow && sz?.width === "relative" && sz.rel_w) { item = item === c ? structuredClone(c) : item; item.w = pw * sz.rel_w; }
    if (!flow && sz?.height === "relative" && sz.rel_h) { item = item === c ? structuredClone(c) : item; item.h = ph * sz.rel_h; }
    const rt = this.resolve(item, t, m, z, prefix, depth + 1);
    if (!rt) return null;
    if (flow && sz?.layout_positioning !== "absolute") {
      const st = rt.outer.st!;
      st.position = "relative"; st.left = "0"; st.top = "0"; st.flex = "none";
      const lay = (parent as BoxItem).layout!;
      const main = lay.direction === "row" ? "width" : "height";
      const cross = lay.direction === "row" ? "height" : "width";
      const pick = (axis: "width" | "height") => (axis === "width" ? sz?.width : sz?.height);
      for (const axis of ["width", "height"] as const) {
        const mode = pick(axis);
        if (mode === "hug") delete st[axis];
        else if (mode === "fill") { if (axis === main) { st.flex = "1 1 0"; st[axis] = "auto"; } else { st["align-self"] = "stretch"; delete st[axis]; } }
        else if (mode === "relative") { const rel = axis === "width" ? sz?.rel_w : sz?.rel_h; if (rel) st[axis] = `${f3(rel * 100)}%`; }
      }
      void cross;
      if (sz?.min_w) st["min-width"] = px(sz.min_w);
      if (sz?.max_w) st["max-width"] = px(sz.max_w);
      if (sz?.min_h) st["min-height"] = px(sz.min_h);
      if (sz?.max_h) st["max-height"] = px(sz.max_h);
    } else if (sz) {
      const st = rt.outer.st!;
      if (sz.min_w) st["min-width"] = px(sz.min_w);
      if (sz.max_w) st["max-width"] = px(sz.max_w);
      if (sz.min_h) st["min-height"] = px(sz.min_h);
      if (sz.max_h) st["max-height"] = px(sz.max_h);
    }
    return rt;
  }

  group(it: GroupItem, pose: Pose, t: number, rt: RT, m: M.M4, z: number, depth: number): void {
    const kids = ordered(it.children ?? []);
    const states = groupAnimStates(it, t, this.sc.project.easing_presets);
    kids.forEach((c, i) => {
      const crt = this.resolveChild(c, t, m, z, rt.key + "/", depth, it, pose.w ?? 0, pose.h ?? 0, it.w ?? pose.w ?? 0, it.h ?? pose.h ?? 0, false);
      if (!crt) return;
      const ks = states[i];
      if (ks) applyKinToOuter(crt.outer, ks);
      rt.kids.push(crt);
    });
  }

  component(it: Extract<Item, { type: "component" }>, t: number, parentM: M.M4, parentZ: number, prefix: string, depth: number): RT | null {
    const def = this.sc.project.components.find((c) => c.id === it.component_id);
    if (!def) return null;
    const root = expandComponent(def, it);
    // instance placement: the root keeps its own animation, offset to the instance position/time and scaled to its size
    const shift = it.start_ms;
    walkItems([root], (x) => {
      x.start_ms += shift; x.end_ms = Math.min(x.end_ms + shift, it.end_ms);
      for (const mv of x.moves ?? []) { mv.start_ms += shift; mv.end_ms += shift; if (mv.keys) mv.keys = mv.keys.map((k) => ({ ...k, t: k.t + shift })); }
      for (const e of x.effects ?? []) { if (e.start_ms !== undefined) e.start_ms += shift; if (e.end_ms !== undefined) e.end_ms += shift; }
    });
    for (const x of [root]) walkItems([x], (y) => this.byId.set(y.id, y));
    const wrap: GroupItem = {
      id: it.id, type: "group", x: it.x, y: it.y, z: it.z, w: it.w ?? root.w ?? 1, h: it.h ?? root.h ?? 1, start_ms: it.start_ms, end_ms: it.end_ms,
      scale_x: it.scale_x, scale_y: it.scale_y, rotation_deg: it.rotation_deg, rotation_x_deg: it.rotation_x_deg, rotation_y_deg: it.rotation_y_deg,
      opacity: it.opacity, pivot: it.pivot, moves: it.moves, bindings: it.bindings, effects: it.effects, layer_fx: it.layer_fx, blend_mode: it.blend_mode,
      shadows: it.shadows, mask: it.mask, matte: it.matte, entrance: it.entrance, exit: it.exit, filters: it.filters, stacking: it.stacking, pinned: it.pinned,
      children: [root],
    } as GroupItem;
    const sx = it.w && root.w ? it.w / root.w : 1, sy = it.h && root.h ? it.h / root.h : sx;
    if (sx !== 1 || sy !== 1) { root.scale_x = (root.scale_x ?? 1) * sx; root.scale_y = (root.scale_y ?? 1) * sy; root.pivot = "top-left"; }
    this.byId.set(it.id, wrap);
    const rt = this.resolve(wrap, t, parentM, parentZ, prefix, depth);
    if (rt) rt.outer.at = { ...(rt.outer.at ?? {}), "data-type": "component" };
    return rt;
  }

  compItem(it: Extract<Item, { type: "comp" }>, pose: Pose, t: number, vis: NodeScene[], rt: RT): void {
    const comp = this.sc.project.comps.find((c) => c.id === it.comp_id);
    if (!comp || !comp.shots.length) return;
    const W = pose.w ?? comp.width, H = pose.h ?? comp.height;
    const local = t - it.start_ms + this.num(it, "time_offset_ms", t);
    const f = activeAtShots(comp.shots, Math.max(0, local));
    const sh = this.boxShadowNodes(it, t, "0", null, W, H);
    vis.push(...sh.behind);
    const inner: NodeScene[] = [];
    for (const L of f.layers) {
      const sub = new ShotBuilder(this.sc, this.fonts, { shot: L.shot, comp }, L.local_ms, contentTime(L.shot, L.local_ms, comp.fps, this.ectx), this.tg, this.shotStart, { width: comp.width, height: comp.height });
      sub.setupCamera({ x: 0, y: 0, r: 0 });
      const bg = shotBgCss(L.shot, comp.background, this.sc.media);
      const nodes: NodeScene[] = [];
      for (const c of ordered(L.shot.items)) { const r = sub.resolve(c, sub.tc, M.ident(), 0, `${it.id}:${L.shot.id}/`, 2); if (r) nodes.push(emit(r, () => undefined)); }
      inner.push({ k: `cs_${L.shot.id}`, st: { position: "absolute", left: "0", top: "0", width: px(comp.width), height: px(comp.height), background: bg, overflow: "hidden", perspective: px(sub.cam.perspective), "perspective-origin": "50% 50%" }, ch: [{ k: "cam", st: { position: "absolute", inset: "0", "transform-origin": "50% 50%", "transform-style": "preserve-3d", transform: sub.camCss }, ch: nodes }] });
      // comp shot effects run as this plate's effects
      const fx = sub.effects(L.shot, L.shot.effects, sub.tc, (p) => shotLaneAt(L.shot, p, sub.tc, sub.ectx));
      (rt as RT & { compFx?: FxScene[] }).compFx = [...((rt as RT & { compFx?: FxScene[] }).compFx ?? []), ...fx];
    }
    vis.push({ k: "comp", cls: "pv", st: { position: "absolute", inset: "0", overflow: "hidden" }, ch: [{ k: "scale", st: { position: "absolute", left: "0", top: "0", width: px(comp.width), height: px(comp.height), transform: `scale(${f3(W / comp.width)}, ${f3(H / comp.height)})`, "transform-origin": "0 0" }, ch: inner }] });
    vis.push(...this.paintNodes(it, t, W, H, {}));
    vis.push(...sh.inner);
  }

  shape(it: ShapeItem, pose: Pose, t: number, vis: NodeScene[]): void {
    const w = Math.max(1, pose.w ?? 100), h = Math.max(1, pose.h ?? 100);
    if(it.diagram){
      const g=it.diagram;
      const progress=this.num(it,"draw_progress",t)*pathProgress(it,t,this.ectx);
      vis.push(diagram(g,w,h,t-it.start_ms,this.fps,progress,[this.fonts.family("Inter"),this.fonts.family("JetBrains Mono"),this.fonts.family("Anton")]));
      return;
    }
    let d: string, closed = true;
    let arrow: Pt[] | undefined;
    const r = this.num(it, "radius", t);
    switch (it.kind) {
      case "rectangle": d = roundedRectPath(w, h, (it.corner_radii ?? [r, r, r, r]) as [number, number, number, number], it.corner_smoothing ?? 0); break;
      case "ellipse": d = `M${f2(w / 2)} 0 A${f2(w / 2)} ${f2(h / 2)} 0 1 1 ${f2(w / 2)} ${f2(h)} A${f2(w / 2)} ${f2(h / 2)} 0 1 1 ${f2(w / 2)} 0 Z`; break;
      case "polygon": d = it.points && it.points.length >= 3 ? "M" + it.points.map((p) => `${f2(p[0])} ${f2(p[1])}`).join(" L") + " Z" : polygonPath(w, h, it.sides ?? 6); break;
      default: {
        const pts = (it.points ?? [[0, 0], [w, h]]) as Pt[];
        d = "M" + pts.map((p) => `${f2(p[0])} ${f2(p[1])}`).join(" L");
        closed = false;
        if (it.kind === "arrow") arrow = [pts[pts.length - 2], pts[pts.length - 1]];
      }
    }
    const progress = this.num(it, "draw_progress", t)*pathProgress(it,t,this.ectx);
    vis.push(...this.vector(it, t, w, h, d, { fill: it.fill, stroke: it.stroke, reveal: progress, trim: [this.num(it, "trim_start", t), this.num(it, "trim_end", t)], closed, sides: it.stroke?.sides, arrow }));
  }

  pathItem(it: PathItem, pose: Pose, t: number, vis: NodeScene[]): void {
    const vb = it.view_box;
    const b = vb ? null : pathBounds(it.d);
    const w = Math.max(1, pose.w ?? (b ? b.x + b.w : 100)), h = Math.max(1, pose.h ?? (b ? b.y + b.h : 100));
    vis.push(...this.vector(it, t, w, h, it.d, { fill: it.fill, fillRule: it.fill_rule, stroke: it.stroke, reveal: this.num(it, "path_reveal", t)*pathProgress(it,t,this.ectx), trim: [this.num(it, "trim_start", t), this.num(it, "trim_end", t)], viewBox: vb, closed: /z\s*$/i.test(it.d) }));
  }

  icon(it: IconItem, pose: Pose, t: number, vis: NodeScene[]): void {
    const w = Math.max(1, pose.w ?? 64), h = Math.max(1, pose.h ?? 64);
    const color = cssColor(String(this.lane(it, "color", t)));
    let body = it.body;
    if (it.stroke_width) body = body.replace(/stroke-width="[^"]*"/g, `stroke-width="${it.stroke_width}"`);
    const vb = it.view_box.join(" ");
    const sh = this.svgShadows(it, t, body.replace(/currentColor/g, "#000"));
    const hasFills = (it.fills ?? []).some((p) => p.visible !== false);
    if (sh.behind) vis.push({ k: "ish", tag: "svg-html", cls: "pv", st: { position: "absolute", inset: "0", overflow: "visible" }, html: `<svg width="${f2(w)}" height="${f2(h)}" viewBox="${vb}" style="position:absolute;overflow:visible"><defs>${sh.defs}</defs>${sh.behind}</svg>` });
    if (hasFills) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${f2(w)}" height="${f2(h)}" viewBox="${vb}" color="#fff">${body.replace(/currentColor/g, "#fff")}</svg>`;
      const url = `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
      vis.push(...this.paintNodes(it, t, w, h, { mask: url }));
    } else {
      vis.push({ k: "icon", tag: "svg-html", cls: "pv", st: { position: "absolute", inset: "0", color }, html: `<svg width="${f2(w)}" height="${f2(h)}" viewBox="${vb}" style="position:absolute;left:0;top:0;overflow:visible;color:${color}"><defs>${sh.defs}</defs>${body}${sh.inner}</svg>` });
    }
  }

  spectrum(it: Item, pose: Pose, t: number, vis: NodeScene[]): void {
    const sp = it.layer_fx?.spectrum;
    if (!sp) return;
    const w = Math.max(1, pose.w ?? 400), h = Math.max(1, pose.h ?? 120);
    const gain = this.num(it, "spectrum_gain", t);
    const bars = this.sc.signals?.spectrum?.(sp.sound_id, this.shotStart + t, sp.bars, sp.smoothing) ?? new Array(sp.bars).fill(0);
    const c1 = cssColor(sp.color ?? "#ffffff"), c2 = cssColor(sp.color2 ?? sp.color ?? "#ffffff");
    const n = bars.length;
    let body = `<defs><linearGradient id="sg" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs>`;
    const style = sp.style ?? "bars";
    if (style === "bars") {
      const bw = w / n;
      body += bars.map((v, i) => { const bh = Math.max(2, clamp(v * gain, 0, 1) * h); return `<rect x="${f2(i * bw + bw * 0.15)}" y="${f2(h - bh)}" width="${f2(bw * 0.7)}" height="${f2(bh)}" rx="${f2(bw * 0.35)}" fill="url(#sg)"/>`; }).join("");
    } else if (style === "wave") {
      const pts = bars.map((v, i) => `${f2((i / (n - 1)) * w)} ${f2(h / 2 - (clamp(v * gain, 0, 1) * h * 0.5) * (i % 2 ? -1 : 1))}`);
      body += `<path d="M${pts.join(" L")}" fill="none" stroke="url(#sg)" stroke-width="${f2(Math.max(2, h * 0.03))}" stroke-linejoin="round" stroke-linecap="round"/>`;
    } else {
      const R = Math.min(w, h) * 0.28, cx = w / 2, cy = h / 2;
      body += bars.map((v, i) => { const a = (i / n) * Math.PI * 2 - Math.PI / 2, L = clamp(v * gain, 0, 1) * Math.min(w, h) * 0.22 + 2; return `<line x1="${f2(cx + R * Math.cos(a))}" y1="${f2(cy + R * Math.sin(a))}" x2="${f2(cx + (R + L) * Math.cos(a))}" y2="${f2(cy + (R + L) * Math.sin(a))}" stroke="url(#sg)" stroke-width="${f2(Math.max(2, (Math.PI * 2 * R) / n * 0.5))}" stroke-linecap="round"/>`; }).join("");
    }
    vis.push({ k: "spec", tag: "svg-html", cls: "pv", st: { position: "absolute", inset: "0" }, html: `<svg width="${f2(w)}" height="${f2(h)}" style="position:absolute;left:0;top:0;overflow:visible">${body}</svg>` });
  }

  // ─────────── text ───────────
  text(it: TextItem, pose: Pose, t: number, vis: NodeScene[], outer: NodeScene): void {
    const size = this.num(it, "size", t);
    const weight = this.num(it, "weight", t);
    const lh = this.num(it, "line_height", t);
    const ls = this.num(it, "letter_spacing", t);
    const ws = this.num(it, "word_spacing", t);
    const color = String(this.lane(it, "color", t));
    const fam = this.fonts.family(it.font, it.font_url);
    if(this.sc.direct&&!it.design){
      const sh=this.shadowValues(it,t).find(s=>s.type==="drop");
      const spans=it.styles?.flatMap(run=>[...it.content.matchAll(/\S+/gu)].flatMap((m,word_index)=>{
        if(m.index>=run.end||m.index+m[0].length<=run.start)return [];
        const {family:font,weight,italic,size,color}=run.style;
        return [{word_index,font_family:font,weight,italic,size,color}];
      }));
      it={...it,design:TypeDesign.parse({letter_spacing:ls,auto_clear_stack:false,inline_spans:spans,
        ...(sh?{drop_shadow:{offset_x:sh.x,offset_y:sh.y,color:sh.color,blur_px:sh.blur,opacity:sh.opacity}}:{}),
        ...(it.stroke?.enabled?{outline:{color:it.stroke.color??"#000",width_px:it.stroke.width??1}}:{}),
        ...(it.pill_bg?{background_box:{shape:"rounded_card",fill_color:it.pill_bg.color,corner_radius:it.pill_bg.radius,
          padding_x:it.pill_bg.padding_x,padding_y:it.pill_bg.padding_y}}:{}),
      })};
    }
    if(it.design){
      const d=it.design;
      const phrase=(item:TextItem):TypePhrase=>{
        const design=structuredClone(item.design!);
        for(const v of [...design.inline_spans??[],design.two_tier_lockup])if(v?.font_family)v.font_family=this.fonts.family(v.font_family);
        const text=item.text_case==="upper"?item.content.toUpperCase():item.text_case==="lower"?item.content.toLowerCase():
          item.text_case==="title"?item.content.replace(/\b\p{L}/gu,x=>x.toUpperCase()):item.content;
        return {id:item.id,design,content:text,italic:!!item.italic,size:item.size,weight:item.weight??600,family:this.fonts.family(item.font,item.font_url),
          color:item.color,align:item.align??"left",lineHeight:item.line_height??1.08,x:item.x,y:item.y,w:item.w??this.W};
      };
      const current=phrase(it);
      Object.assign(current,{size,weight,color,family:fam,lineHeight:lh,w:pose.w??this.W});
      if(d.number_counter){
        const n=d.number_counter;
        const dur=n.duration_ms??it.end_ms-it.start_ms;
        const f=ease("settle",(t-it.start_ms-n.start_ms)/dur,dur);
        current.content=n.prefix+lerp(n.start_val,n.end_val,f).toLocaleString("en-US",{useGrouping:n.comma_format,
          minimumFractionDigits:n.decimals,maximumFractionDigits:n.decimals})+n.suffix;
      }
      const lock=d.shared_word_lock,peers:TypePhrase[]=[];
      if(lock){
        for(const shot of this.sc.project.shots)walkItems(shot.items,item=>{
          if(item.type!=="text"||!item.design||item.design.shared_word_lock!==lock)return;
          if(lock===true&&(item.x!==it.x||item.y!==it.y||item.w!==it.w||shot!==this.ref.shot))return;
          peers.push(item===it?current:phrase(item));
        });
      }
      const m=it.motions?.find(perUnit);
      const character=m?m.unit!=="word":false;
      const n=character?Array.from(current.content.replace(/\s/g,"")).length:current.content.trim().split(/\s+/).length;
      const units=m||it.entrance?.stagger_mode||it.exit?.stagger_mode?Array.from({length:n},(_,i)=>this.unitKin(it,t,i,n,size,undefined,false)):undefined;
      vis.push({k:"ink",tag:"canvas",cls:"pv",at:{"data-text":"ink"},st:{position:"absolute","pointer-events":"none"},
        ink:{phrase:current,peers,clock:t-it.start_ms,units,character,cursor:m?.cursor}});
      return;
    }
    const st: Record<string, string> = {
      position: "relative", "font-family": fam, "font-size": px(size), "font-weight": String(Math.round(weight)), "line-height": String(f3(lh)),
      "letter-spacing": px(ls), "word-spacing": px(ws), "text-align": it.align ?? "left", color: cssColor(color),
      "white-space": "pre", "font-kerning": "normal", "text-rendering": "geometricPrecision", "-webkit-font-smoothing": "antialiased",
    };
    if (it.italic) st["font-style"] = "italic";
    const axes: Record<string, number> = { ...(it.font_axes ?? {}) };
    for (const m of [...(it.moves ?? []), ...(it.bindings ?? [])]) { const mm = /^fontAxis:([A-Za-z]{4})$/.exec(m.prop); if (mm) axes[mm[1]] = this.num(it, m.prop, t); }
    if (this.animated(it, "weight") || axes.wght === undefined) axes.wght = weight;
    if (Object.keys(axes).length) st["font-variation-settings"] = Object.entries(axes).map(([k, v]) => `"${k}" ${f2(v)}`).join(", ");
    if (it.open_type_features) st["font-feature-settings"] = Object.entries(it.open_type_features).map(([k, v]) => `"${k}" ${typeof v === "boolean" ? (v ? 1 : 0) : v}`).join(", ");
    applyCase(st, it.text_case);
    // stroke
    const sw = this.num(it, "text_stroke_width", t);
    if (it.stroke?.enabled && sw > 0) {
      st["-webkit-text-stroke"] = `${px(sw * 2)} ${cssColor(String(this.lane(it, "text_stroke_color", t)), it.stroke.opacity ?? 1)}`;
      st["paint-order"] = "stroke fill";
      if (it.stroke.fill_enabled === false) st.color = "transparent";
    }
    // gradient / paint fills via background-clip:text
    const fillLayers: string[] = [];
    for (const p of [...(it.fills ?? [])].reverse()) {
      if (p.visible === false) continue;
      const op = clamp(Number(this.lane(it, `fillOpacity:${p.id}`, t)), 0, 1);
      if (p.type === "solid") { const c = cssColor(String(this.lane(it, `fillColor:${p.id}`, t)), op); fillLayers.push(`linear-gradient(${c}, ${c})`); }
      else if (p.type === "gradient" && p.gradient) fillLayers.push(gradientCss(p.gradient, pose.w ?? 800, pose.h ?? size * lh, this.animated(it, `fillGradientAngle:${p.id}`) ? Number(this.lane(it, `fillGradientAngle:${p.id}`, t)) : undefined, p.gradient.stops?.map((s, i) => ({ ...s, color: String(this.lane(it, `fillStopColor:${p.id}.${i}`, t)), position: Number(this.lane(it, `fillStopPosition:${p.id}.${i}`, t)) })), this.tg, op));
      else if (p.type === "image" && p.image) fillLayers.push(`url("${this.sc.media.url(this.sc.media.asset(p.image.src))}")`);
    }
    if (it.fill_gradient) fillLayers.push(gradientCss(it.fill_gradient, pose.w ?? 800, pose.h ?? size * lh * Math.max(1, it.content.split("\n").length), undefined, undefined, this.tg));
    // box sizing
    const bx = it.box;
    const ost = outer.st!;
    if (!bx || bx.sizing === "auto") { if (pose.w === undefined) delete ost.width; }
    else {
      st["white-space"] = "pre-wrap"; st["overflow-wrap"] = "break-word";
      if (bx.sizing === "fixed-width") { ost.width = px(bx.max_width ?? pose.w ?? 600); delete ost.height; }
      else { ost.width = px(bx.max_width ?? pose.w ?? 600); ost.height = px(bx.box_height ?? pose.h ?? size * lh * 2); ost.display = "flex"; ost["flex-direction"] = "column"; ost["justify-content"] = bx.vertical_align === "bottom" ? "flex-end" : bx.vertical_align === "middle" ? "center" : "flex-start"; }
    }
    if (pose.w !== undefined && (!bx || bx.sizing !== "auto")) st["white-space"] = "pre-wrap";
    if (pose.w !== undefined && !bx) { st["white-space"] = "pre-wrap"; st["overflow-wrap"] = "break-word"; }
    if (it.max_lines || it.truncate) {
      st.display = "-webkit-box"; st["-webkit-box-orient"] = "vertical"; st.overflow = "hidden";
      st["-webkit-line-clamp"] = String(it.max_lines ?? 1);
      if (it.truncate && !it.max_lines) { st.display = "block"; st["white-space"] = "nowrap"; st["text-overflow"] = "ellipsis"; }
    }
    if (it.pill_bg) { Object.assign(st, { background: cssColor(it.pill_bg.color), padding: `${px(it.pill_bg.padding_y)} ${px(it.pill_bg.padding_x)}`, "border-radius": px(it.pill_bg.radius), display: st.display ?? "inline-block" }); }
    // text shadows (drop → text-shadow; spread → stroked copy behind; inner → GPU plate fx)
    const shadows = this.shadowValues(it, t);
    const drops = shadows.filter((s) => s.type !== "inner");
    const shadowCss = drops.filter((s) => !s.spread && (!s.blend_mode || s.blend_mode === "normal")).map((s) => `${px(s.x)} ${px(s.y)} ${px(s.blur)} ${cssColor(s.color, s.opacity)}`);
    if (shadowCss.length) st["text-shadow"] = shadowCss.join(", ");
    // content → html with runs + kinetic units
    const { html, kin } = this.textHtml(it, t, size, fillLayers.length > 0);
    if (fillLayers.length) { st["background-image"] = fillLayers.join(", "); st["-webkit-background-clip"] = "text"; st["background-clip"] = "text"; st.color = "transparent"; if (!st["-webkit-text-stroke"]) st["-webkit-text-fill-color"] = "transparent"; }
    for (const s of drops.filter((s) => s.spread || (s.blend_mode && s.blend_mode !== "normal"))) {
      const cs: Record<string, string> = { ...st, position: "absolute", left: "0", top: "0", color: cssColor(s.color, s.opacity), "-webkit-text-fill-color": cssColor(s.color, s.opacity), "background-image": "none", transform: `translate(${px(s.x)}, ${px(s.y)})`, filter: s.blur ? `blur(${px(s.blur / 2)})` : "none", "-webkit-text-stroke": s.spread > 0 ? `${px(s.spread * 2)} ${cssColor(s.color, s.opacity)}` : "0", "text-shadow": "none", width: "100%" };
      if (s.blend_mode && s.blend_mode !== "normal") cs["mix-blend-mode"] = cssBlend(s.blend_mode);
      vis.push({ k: `tsh_${s.id}`, cls: "pv", st: cs, html: stripKin(html) });
    }
    const node: NodeScene = { k: "tx", cls: "tx", st, html, at: { "data-text": "1" } };
    if (kin) node.kin = kin;
    vis.push(node);
  }

  /** Build run-styled, kinetic-unit html for a text item. */
  textHtml(it: TextItem, t: number, size: number, clipFill: boolean): { html: string; kin?: NodeScene["kin"] } {
    const content = it.content;
    const chars = Array.from(content);
    const N = chars.length;
    // run styles (later runs override earlier), as per-char style objects
    const runAt: Array<Record<string, string> | null> = new Array(N).fill(null);
    const cpIndex: number[] = []; // code unit index → code point index
    { let cu = 0; chars.forEach((c, i) => { for (let k = 0; k < c.length; k++) cpIndex[cu + k] = i; cu += c.length; }); cpIndex[content.length] = N; }
    for (const r of it.styles ?? []) {
      const css = this.runCss(r.style, clipFill);
      const a = cpIndex[Math.min(r.start, content.length)] ?? N, b = cpIndex[Math.min(r.end, content.length)] ?? N;
      for (let i = a; i < b; i++) runAt[i] = { ...(runAt[i] ?? {}), ...css };
    }
    const reveal = clamp(this.num(it, "text_reveal", t), 0, 1);
    const revealN = Math.round(reveal * N);
    // kinetic unit mode
    const ks = [it.entrance, it.exit].filter((k): k is Kinetic => !!k && !!k.stagger_mode && k.stagger_mode !== "none");
    const typer = [it.entrance, it.exit].find((k) => k?.typewriter);
    const unit=it.motions?.find(perUnit),studioTyper=it.motions?.find(m=>m.move==="typewriter");
    const mode = unit ? unit.unit==="word"?"word":"character" : ks.length ? (ks[0].stagger_mode as string) : typer ? "character" : revealN < N ? "character" : "none";
    // units
    type Unit = { a: number; b: number; space: boolean; word: number };
    const units: Unit[] = [];
    if (mode === "character") { let wi = 0; chars.forEach((c, i) => { const sp = /\s/.test(c); if (sp && i > 0 && !/\s/.test(chars[i - 1])) wi++; units.push({ a: i, b: i + 1, space: sp, word: wi }); }); }
    else if (mode === "word" || mode === "line") { let i = 0, wi = 0; while (i < N) { const sp = /\s/.test(chars[i]); let j = i + 1; while (j < N && /\s/.test(chars[j]) === sp && chars[j] !== "\n" && chars[i] !== "\n") j++; units.push({ a: i, b: j, space: sp, word: sp ? -1 : wi++ }); i = j; } }
    else units.push({ a: 0, b: N, space: false, word: 0 });
    const animUnits = units.filter((u) => !u.space);
    // per-unit kinetic states
    const states = new Map<Unit, KinState>();
    let lineStates: KinState[] | null = null;
    const brandEase = this.sc.project.brand?.motion?.easing;
    if (mode === "line") {
      lineStates = Array.from({ length: 64 }, (_, li) => this.unitKin(it, t, li, 64, size, brandEase, true));
    } else if (mode !== "none") {
      animUnits.forEach((u, idx) => states.set(u, this.unitKin(it, t, idx, animUnits.length, size, brandEase, false)));
    }
    // typewriter: discrete reveal + caret + glow
    let caretAt = -1;
    if (typer) {
      const k = typer, dur = Math.max(1, k.duration_ms ?? 600), per = k.stagger_delay_ms ?? 45;
      const isEnt = k === it.entrance;
      const start = isEnt ? it.start_ms + (k.delay_ms ?? 0) : it.end_ms - (k.lead_ms ?? 0) - per * N - dur;
      const shown = clamp(Math.floor((t - start) / per) + 1, 0, N);
      const vis = isEnt ? shown : N - shown;
      animUnits.forEach((u, idx) => {
        const on = idx < vis;
        const st = states.get(u) ?? { ...IDENTITY_KIN };
        st.o = on ? Math.min(1, st.o === undefined ? 1 : Math.max(st.o, on ? 1 : 0)) : 0;
        if (on && k.typewriter_glow && idx >= vis - 3) { const g = 1 - (vis - 1 - idx) / 3; st.glow = `0 0 ${f2(size * 0.35 * g)}px ${cssColor(k.typewriter_glow, g)}`; }
        states.set(u, st);
      });
      caretAt = vis;
    }
    if(studioTyper)caretAt=animUnits.filter(u=>(states.get(u)?.o??1)>0).length;
    // html
    const segHtml = (a: number, b: number) => {
      let out = "", cur: string | null = null, buf = "";
      for (let i = a; i < b; i++) {
        let ch = chars[i];
        if (i >= revealN) ch = `<span style="opacity:0">${esc(ch)}</span>`; else ch = esc(ch);
        const css = runAt[i] ? styleStr(runAt[i]!) : null;
        if (css !== cur) { if (buf) out += cur ? `<span style="${cur}">${buf}</span>` : buf; buf = ""; cur = css; }
        buf += ch;
      }
      if (buf) out += cur ? `<span style="${cur}">${buf}</span>` : buf;
      return out;
    };
    let html = "";
    const caretHtml = (typer?.typewriter_caret||studioTyper?.cursor) ? `<span class="caret" style="display:inline-block;width:0;height:1em;box-shadow:0.08em 0 currentColor;border-right:.08em solid currentColor;margin-right:-.08em;vertical-align:-0.12em;background:currentColor;opacity:${Math.floor(t / 530) % 2 === 0 || (caretAt < N && caretAt > 0) ? 1 : 0}"></span>` : "";
    if (mode === "none") html = segHtml(0, N) + caretHtml;
    else if (mode === "character") {
      // wrap each word so chars never break mid-word
      let wordOpen = false;
      let ui = 0;
      units.forEach((u) => {
        if (u.space) { if (wordOpen) { html += "</span>"; wordOpen = false; } html += segHtml(u.a, u.b); return; }
        if (!wordOpen) { html += `<span class="kw" style="display:inline-block;white-space:nowrap">`; wordOpen = true; }
        const st = states.get(u);
        html += `<span class="ku" data-i="${ui++}" style="display:inline-block;white-space:pre;${st ? styleStr(kinCss(st)) : ""}">${segHtml(u.a, u.b)}</span>`;
        if (caretAt >= 0 && ui === caretAt) html += caretHtml;
      });
      if (wordOpen) html += "</span>";
      if (caretAt === 0) html = caretHtml + html;
    } else {
      let ui = 0;
      if (caretAt===0) html+=caretHtml;
      units.forEach((u) => {
        if (u.space) { html += segHtml(u.a, u.b); return; }
        const st = mode === "line" ? null : states.get(u);
        html += `<span class="ku" data-i="${ui++}" style="display:inline-block;white-space:pre;${st ? styleStr(kinCss(st)) : ""}">${segHtml(u.a, u.b)}</span>`;
        if(caretAt===ui)html+=caretHtml;
      });
    }
    return { html, kin: lineStates ? { lines: lineStates } : undefined };
  }

  unitKin(it: TextItem, t: number, idx: number, n: number, size: number, brandEase: unknown, lineMode: boolean): KinState {
    let st = IDENTITY_KIN;
    for (const which of ["entrance", "exit"] as const) {
      const k = it[which];
      if (!k || !k.stagger_mode || k.stagger_mode === "none") continue;
      const d = kineticDials(k, size);
      const dur = Math.max(1, k.duration_ms ?? 600);
      const delay = k.stagger_delay_ms ?? (k.stagger_mode === "character" ? 30 : k.stagger_mode === "word" ? 80 : 160);
      const offs = lineMode ? Array.from({ length: n }, (_, i) => i * delay) : staggerOffsets(n, delay, k.stagger_order ?? "forward", k.stagger_pacing ?? "even", k.stagger_seed ?? 1, k.pacing_bezier);
      const o = offs[idx] ?? 0;
      const easing = k.easing ?? defaultKinEase(k, brandEase);
      if (which === "entrance") {
        const s0 = it.start_ms + (k.delay_ms ?? 0) + o;
        const p = ease(easing as never, clamp((t - s0) / dur, 0, 1), dur, this.sc.project.easing_presets);
        if (p < 1) st = combineKin(st, kinState(d, p));
      } else {
        const span = lineMode ? 0 : Math.max(0, ...offs);
        const s0 = it.end_ms - (k.lead_ms ?? 0) - dur - span + o;
        const q = ease(easing as never, clamp((t - s0) / dur, 0, 1), dur, this.sc.project.easing_presets);
        if (q > 0) st = combineKin(st, kinState(d, 1 - q));
      }
    }
    for(const m of it.motions??[])if(perUnit(m)) st=combineKin(st,motion(m,it,t,size,size,this.ectx,idx,n).s);
    return st;
  }

  runCss(s: NonNullable<TextItem["styles"]>[number]["style"], clipFill: boolean): Record<string, string> {
    const o: Record<string, string> = {};
    if (s.family || s.font_url) o["font-family"] = this.fonts.family(s.family, s.font_url);
    if (s.weight) { o["font-weight"] = String(s.weight); o["font-variation-settings"] = `"wght" ${s.weight}${s.variation_axes ? ", " + Object.entries(s.variation_axes).filter(([k]) => k !== "wght").map(([k, v]) => `"${k}" ${v}`).join(", ") : ""}`.replace(/, $/, ""); }
    else if (s.variation_axes) o["font-variation-settings"] = Object.entries(s.variation_axes).map(([k, v]) => `"${k}" ${v}`).join(", ");
    if (s.size) o["font-size"] = px(s.size);
    if (s.color) { o.color = cssColor(s.color); if (clipFill) { o["-webkit-text-fill-color"] = cssColor(s.color); } }
    if (s.bg) { o["background-color"] = cssColor(s.bg); o["-webkit-text-fill-color"] = o.color ?? "currentColor"; o["box-decoration-break"] = "clone"; o["-webkit-box-decoration-break"] = "clone"; o.padding = "0 0.12em"; o["border-radius"] = "0.18em"; }
    if (s.italic !== undefined) o["font-style"] = s.italic ? "italic" : "normal";
    if (s.letter_spacing !== undefined) o["letter-spacing"] = px(s.letter_spacing);
    if (s.decoration && s.decoration !== "none") {
      o["text-decoration-line"] = s.decoration === "strikethrough" ? "line-through" : "underline";
      if (s.decoration_style) o["text-decoration-style"] = s.decoration_style;
      if (s.decoration_thickness !== undefined) o["text-decoration-thickness"] = px(s.decoration_thickness);
      if (s.decoration_offset !== undefined) o["text-underline-offset"] = px(s.decoration_offset);
      if (s.decoration_skip_ink !== undefined) o["text-decoration-skip-ink"] = s.decoration_skip_ink ? "auto" : "none";
      if (s.decoration_color) o["text-decoration-color"] = cssColor(s.decoration_color);
    }
    if (s.open_type_features) o["font-feature-settings"] = Object.entries(s.open_type_features).map(([k, v]) => `"${k}" ${typeof v === "boolean" ? (v ? 1 : 0) : v}`).join(", ");
    applyCase(o, s.text_case);
    return o;
  }

  // ─────────── captions ───────────
  captions(it: CaptionsItem, pose: Pose, t: number, vis: NodeScene[], outer: NodeScene): void {
    const margin = it.safe_margin_x ?? Math.round(this.W * 0.1);
    const w = pose.w ?? this.W - 2 * margin;
    outer.st!.width = px(w);
    const size = this.num(it, "size", t), weight = this.num(it, "weight", t);
    const color = cssColor(String(this.lane(it, "color", t)));
    const pg = captionPage(it, t);
    const style = it.style ?? "bold-pop", hl = it.highlight ?? (style === "karaoke" ? "color" : style === "subtitle" ? "none" : "pop");
    const fam = this.fonts.family(it.font, it.font_url);
    const st: Record<string, string> = { position: "relative", width: "100%", "text-align": "center", "font-family": fam, "font-size": px(size), "font-weight": String(Math.round(weight)), "line-height": "1.18", color, "-webkit-font-smoothing": "antialiased", "font-variation-settings": `"wght" ${Math.round(weight)}` };
    applyCase(st, it.text_case ?? (style === "bold-pop" ? "upper" : "none"));
    if (it.stroke) { st["-webkit-text-stroke"] = `${px(it.stroke.width * 2)} ${cssColor(it.stroke.color)}`; st["paint-order"] = "stroke fill"; }
    const shadow = this.shadowValues(it, t).filter((s) => s.type !== "inner").map((s) => `${px(s.x)} ${px(s.y)} ${px(s.blur)} ${cssColor(s.color, s.opacity)}`);
    if (shadow.length) st["text-shadow"] = shadow.join(", ");
    const activeScale = it.active_scale ?? 1.08;
    if(this.sc.direct){
      const words=pg.lines.flat();
      const upper=(it.text_case??(style==="bold-pop"?"upper":"none"))==="upper";
      const content=pg.lines.map(line=>line.map(w=>upper?w.text.toUpperCase():w.text).join(" ")).join("\n");
      const design=TypeDesign.parse({auto_clear_stack:false,inline_spans:words.flatMap((w,word_index)=>{
        const hot=w.active&&hl!=="none",spoken=style==="karaoke"&&w.spoken;
        return hot||spoken?[{word_index,color:it.active_color,stretch:hot&&hl==="pop"?1+(activeScale-1)*ease("settle",w.since/120):1}]:[];
      }),outline:it.stroke?{width_px:it.stroke.width,color:it.stroke.color}:undefined,
        background_box:it.bg?{shape:"rounded_card",padding_x:it.bg.padding_x,padding_y:it.bg.padding_y,corner_radius:it.bg.radius,fill_color:it.bg.color}:undefined});
      vis.push({k:"ink",ink:{phrase:{id:it.id,content,design,size,weight,italic:false,family:fam,color,
        align:"center",lineHeight:1.18,x:it.x,y:it.y,w},peers:[],clock:t-it.start_ms}});
      return;
    }
    let html = "";
    for (const line of pg.lines) {
      const lst = it.bg ? `display:inline-block;background:${cssColor(it.bg.color)};padding:${px(it.bg.padding_y)} ${px(it.bg.padding_x)};border-radius:${px(it.bg.radius)};margin:${px(size * 0.06)} 0` : "display:inline-block";
      html += `<div class="line" style="display:block;white-space:nowrap"><span style="${lst}">`;
      html += line.map((wd) => {
        const s: string[] = ["display:inline-block", `padding:0 ${f2(size * 0.08)}px`, "transform-origin:50% 60%"];
        if (style === "karaoke" && wd.spoken && !wd.active) s.push(`color:${cssColor(it.active_color)}`);
        if (wd.active) {
          if (hl === "color" || style === "karaoke") s.push(`color:${cssColor(it.active_color)}`);
          if (hl === "fill") s.push(`background:${cssColor(it.active_bg ?? it.active_color)}`, `color:${cssColor(it.active_bg ? it.active_color : "#000")}`, `border-radius:${px(size * 0.16)}`);
          if (hl === "pop") { const k = clamp(wd.since / 120, 0, 1); const sc = 1 + (activeScale - 1) * Math.sin(Math.min(1, k) * Math.PI * 0.5) ; s.push(`transform:scale(${f3(sc)})`, `color:${cssColor(it.active_color)}`); }
        } else if (hl === "pop" && style === "bold-pop" && !wd.spoken) s.push("opacity:0.92");
        return `<span class="cw" style="${s.join(";")}">${esc(wd.text)}</span>`;
      }).join(" ");
      html += `</span></div>`;
    }
    vis.push({ k: "cap", cls: "cap", st, html, at: { "data-text": "1" } });
  }

  // ─────────── cloners ───────────
  cloner(it: BoxItem, pose: Pose, t: number, rt: RT, m: M.M4, z: number, depth: number): void {
    const rep = it.repeat!;
    const tpls = (it.children ?? []).filter((c) => !c.hidden);
    if (!tpls.length) return;
    const n = Math.min(rep.count, 1000);
    const w = pose.w ?? this.W, h = pose.h ?? this.H;
    const tw = (c: Item) => c.w ?? 100, th = (c: Item) => c.h ?? 100;
    // template order
    let order = Array.from({ length: n }, (_, i) => i % tpls.length);
    if (rep.repeat_order === "random") { let s = rep.repeat_seed ?? 1; order = order.map(() => Math.floor(hash(++s) * tpls.length)); }
    else if (rep.repeat_order === "alternate") order = Array.from({ length: n }, (_, i) => (Math.floor(i / tpls.length) % 2 === 0 ? i % tpls.length : tpls.length - 1 - (i % tpls.length)));
    const slotIdx = rep.shuffle ? seededShuffle(n, rep.repeat_seed ?? 1) : Array.from({ length: n }, (_, i) => i);
    const base = (layout: z.infer<typeof ArrangeLayoutSchema>) => layoutSlots(layout, n, w, h, tw(tpls[0]), th(tpls[0]), (id) => this.byId.get(id) ?? null);
    let slots = base(rep.layout);
    // morphs
    for (const mo of [...(rep.morphs ?? [])].sort((a, b) => a.at_ms - b.at_ms)) {
      if (t < mo.at_ms) break;
      const target = base(mo.layout);
      const offs = staggerOffsets(n, (mo.duration_ms * (mo.stagger ?? 0)) / Math.max(1, n - 1), mo.stagger_order ?? "forward", "even", 1);
      const each = mo.duration_ms * (1 - (mo.stagger ?? 0));
      slots = slots.map((s, i) => {
        const p = ease(mo.easing ?? "ease-in-out", clamp((t - mo.at_ms - offs[i]) / Math.max(1, each), 0, 1), each, this.sc.project.easing_presets);
        const tg = target[i];
        return { x: lerp(s.x, tg.x, p), y: lerp(s.y, tg.y, p), z: lerp(s.z, tg.z, p), rot: lerp(s.rot, tg.rot, p) + (mo.spin ?? 0) * p, rx: lerp(s.rx, tg.rx, p), ry: lerp(s.ry, tg.ry, p) };
      });
    }
    const prog = this.num(it, "arrange_progress", t);
    const fields = rep.fields ?? {};
    const tgtPos = (id: string | undefined, at: number) => { const x = id ? this.byId.get(id) : null; if (!x) return null; const p = poseAt(x, at, this.ectx); return { x: p.x + (p.w ?? 0) / 2 - pose.x, y: p.y + (p.h ?? 0) / 2 - pose.y }; };
    for (let i = 0; i < n; i++) {
      const s = slots[slotIdx[i]];
      const f = n > 1 ? i / (n - 1) : 0;
      const tr = { x: s.x, y: s.y, z: s.z, rot: s.rot, rx: s.rx, ry: s.ry, sc: 1, op: 1 };
      if (fields.twist) tr.rot += fields.twist * f;
      if (fields.depth) tr.z += fields.depth * f;
      if (fields.scale) tr.sc *= 1 + fields.scale * f;
      if (fields.fade) tr.op *= 1 - fields.fade * f;
      if (fields.scatter) { tr.x += (hash(i * 3.1 + (rep.repeat_seed ?? 1)) - 0.5) * 2 * fields.scatter; tr.y += (hash(i * 7.7 + (rep.repeat_seed ?? 1)) - 0.5) * 2 * fields.scatter; }
      for (const e of it.arrange_effects ?? []) {
        if (e.start_ms !== undefined && t < e.start_ms) continue;
        if (e.end_ms !== undefined && t >= e.end_ms) continue;
        const te = (t - (e.start_ms ?? it.start_ms)) / 1000;
        const amp = (e.amplitude ?? defaultAmp(e.type, e.axis)) * prog * (e.strength ?? 1);
        const freq = e.frequency ?? 1, speed = e.speed ?? 1, ph = e.phase ?? 0;
        const apply = (axis: string, v: number) => {
          switch (axis) { case "x": tr.x += v; break; case "y": tr.y += v; break; case "z": tr.z += v; break; case "scale": tr.sc *= Math.max(0, 1 + v); break; case "rotation": tr.rot += v; break; case "opacity": tr.op *= clamp(1 + v, 0, 1); break; }
        };
        const origin = e.origin ?? [w / 2, h / 2];
        const dist = Math.hypot(s.x - origin[0], s.y - origin[1]);
        switch (e.type) {
          case "wave": apply(e.axis ?? "y", amp * Math.sin(2 * Math.PI * (freq * f + speed * te) + ph)); break;
          case "depthWave": apply(e.axis ?? "z", amp * Math.sin(2 * Math.PI * (freq * dist / Math.max(1, e.radius ?? Math.max(w, h)) - speed * te) + ph)); break;
          case "ripple": { const R = e.radius ?? Math.max(w, h) * 0.5; const fall = Math.exp(-(e.falloff ?? 1) * dist / R); apply(e.axis ?? "scale", amp * fall * Math.sin(2 * Math.PI * (freq * dist / R - speed * te) + ph)); break; }
          case "wander": { const sd = (e.seed ?? 1) * 13.7 + i * 5.31; tr.x += amp * noise1(sd + te * speed * freq); tr.y += amp * noise1(sd + 91.3 + te * speed * freq); tr.rot += amp * 0.05 * noise1(sd + 37.1 + te * speed); break; }
          case "sweepIn": {
            const dur = e.duration_ms ?? 600, stag = e.stagger_ms ?? 60;
            const p = ease(e.easing ?? "snap-out", clamp(((t - (e.start_ms ?? it.start_ms)) - i * stag) / dur, 0, 1), dur, this.sc.project.easing_presets);
            const dist0 = e.amplitude ?? 260;
            const dir = e.direction ?? "up";
            if (dir === "left") tr.x += -dist0 * (1 - p); else if (dir === "right") tr.x += dist0 * (1 - p); else if (dir === "down") tr.y += -dist0 * (1 - p); else if (dir === "up") tr.y += dist0 * (1 - p);
            else if (dir === "in") tr.sc *= lerp(0.2, 1, p); else if (dir === "out") tr.sc *= lerp(1.8, 1, p);
            tr.op *= clamp(p * 1.4, 0, 1);
            break;
          }
          case "push": { const tp = tgtPos(e.target_item_id, t); if (!tp) break; const R = e.radius ?? 300; const dx = s.x - tp.x, dy = s.y - tp.y, dd = Math.max(1, Math.hypot(dx, dy)); const k = Math.max(0, 1 - dd / R) * (e.strength ?? 1) * prog * (e.amplitude ?? 120); tr.x += (dx / dd) * k; tr.y += (dy / dd) * k; break; }
          case "follow": { const now = tgtPos(e.target_item_id, t - i * (e.stagger_ms ?? 40)), r0 = tgtPos(e.target_item_id, e.start_ms ?? it.start_ms); if (!now || !r0) break; tr.x += (now.x - r0.x) * (e.strength ?? 1) * prog; tr.y += (now.y - r0.y) * (e.strength ?? 1) * prog; break; }
        }
      }
      const tpl = tpls[order[i]];
      const cx = tpl.x + tw(tpl) / 2, cy = tpl.y + th(tpl) / 2;
      const face = rep.face_camera ? "" : `${tr.ry ? `rotateY(${f3(tr.ry)}deg) ` : ""}${tr.rx ? `rotateX(${f3(tr.rx)}deg) ` : ""}`;
      const wrapM = M.chain(M.translate(tr.x - cx + cx, tr.y - cy + cy, tr.z), M.rotZ(tr.rot), M.scale(tr.sc, tr.sc), M.translate(-cx, -cy));
      const inst = this.resolve(tpl, t, M.mul(m, wrapM), z + tr.z, `${rt.key}#${i}/`, depth + 1);
      if (!inst) continue;
      const wrap: RT = {
        it: tpl, key: `${rt.key}#${i}`, t, z: z + tr.z, m: M.mul(m, wrapM), gpu: null, vis: [], kids: [inst],
        outer: { k: `${it.id}#${i}`, cls: "inst", st: { position: "absolute", left: px(tr.x - cx), top: px(tr.y - cy), width: "0", height: "0", "transform-origin": `${px(cx)} ${px(cy)}`, "transform-style": "preserve-3d", transform: `translateZ(${f2(tr.z)}px) ${face}rotate(${f3(tr.rot)}deg) scale(${f3(tr.sc)})`, opacity: String(f3(clamp(tr.op, 0, 1))) } },
      };
      rt.kids.push(wrap);
    }
    rt.outer.st!["transform-style"] = "preserve-3d";
  }

  // ─────────── GPU classification ───────────
  gpuOf(it: Item, t: number, rt: RT, pose:Pose): PlateFx | null {
    const lf = it.layer_fx ?? {};
    const fx: FxScene[] = this.effects(it, it.effects, t, (p) => this.lane(it, p, t));
    fx.push(...studioFx(it,t-it.start_ms,this.ref.shot.id));
    if (this.sc.world) {
      const light = this.sc.world.lighting(it, pose, this.tg,rt.pinned?rt.m:M.mul(this.camM,rt.m));
      if (light) fx.push(light);
    }
    if(!this.sc.layoutOnly&&(it.type==="video"||it.type==="image")&&it.cutout){
      const mask=isolate(it,t,this.fps,this.sc.media,this.ectx,rt.pinned?rt.m:M.mul(this.camM,rt.m),rt.vis,
        this.ref.shot.id+":aux:"+rt.key,this.W,this.H);
      if(mask){rt.aux=mask.aux;fx.unshift(mask.fx);}
    }
    if(it.reveal||it.motions?.length) {
      const mat=rt.pinned?rt.m:M.mul(this.camM,rt.m);
      const w=it.w??this.W,h=it.h??this.H;
      if(it.reveal){
        const r=it.reveal;
        fx.push(revealFx(r,t-it.start_ms,this.ectx,r.lock_to_screen?M.ident():mat,r.lock_to_screen?this.W:w,r.lock_to_screen?this.H:h));
      }
      fx.push(...motionFx(it,t,this.ectx,mat,w,h));
    }
    const compFx = (rt as RT & { compFx?: FxScene[] }).compFx;
    if (compFx?.length) fx.unshift(...compFx);
    const g = (k: string) => this.num(it, k, t);
    if (lf.color_grade) fx.push({ key: "lfx_grade", type: "colorGrade", p: { grade: structuredClone(lf.color_grade) } });
    if (lf.warp && g("warp_amount")) fx.push({ key: "lfx_warp", type: "lfx_warp", p: { ...lf.warp, amount: g("warp_amount"), time: this.tg / 1000 } });
    if (lf.fabric && g("fabric_amount")) fx.push({ key: "lfx_fabric", type: "lfx_fabric", p: { ...lf.fabric, amount: g("fabric_amount"), time: this.tg / 1000 } });
    if (lf.screen && g("screen_amount")) fx.push({ key: "lfx_screen", type: "lfx_screen", p: { ...lf.screen, amount: g("screen_amount") } });
    if ((lf.layer_blur || this.animated(it, "layer_blur")) && g("layer_blur") > 0) fx.push({ key: "lfx_blur", type: "blur", p: { radius: g("layer_blur") } });
    const inner = this.shadowValues(it, t).filter((s) => s.type === "inner");
    if (inner.length && it.type === "text") fx.push({ key: "lfx_inner", type: "lfx_innerShadow", p: { shadows: inner.map((s) => ({ x: s.x, y: s.y, blur: s.blur, spread: s.spread, color: rgba(s.color, s.opacity) })) } });
    if ((lf.glow || this.animated(it, "glow_intensity")) && g("glow_intensity") > 0) fx.push({ key: "lfx_glow", type: "lfx_glow", p: { color: rgba(lf.glow?.color ?? "#ffffff"), intensity: g("glow_intensity"), radius: g("glow_radius") } });
    if ((lf.bloom || this.animated(it, "bloom_intensity")) && g("bloom_intensity") > 0) fx.push({ key: "lfx_bloom", type: "bloom", p: { intensity: g("bloom_intensity"), threshold: lf.bloom?.threshold ?? 0.7, radius: clamp((lf.bloom?.radius ?? 60) / 200, 0, 1) } });
    if ((lf.agent_glow || this.animated(it, "agent_glow_intensity")) && g("agent_glow_intensity") > 0) fx.push({ key: "lfx_agent", type: "lfx_agentGlow", p: { colors: (lf.agent_glow?.colors ?? ["#7c3aed", "#22d3ee", "#f472b6", "#facc15"]).map((c) => rgba(c)), intensity: g("agent_glow_intensity"), width: lf.agent_glow?.width ?? 24, speed: lf.agent_glow?.speed ?? 1, time: this.tg / 1000 } });
    const backBlur = g("backdrop_blur");
    const glassRef = g("glass_refraction");
    const pf: PlateFx = { fx, blend: it.blend_mode && it.blend_mode !== "normal" ? it.blend_mode : "normal" };
    if (lf.liquid_glass) {
      const lg = lf.liquid_glass;
      pf.backdrop = { blur: g("glass_blur") || lg.blur || 0, glass: { refraction: glassRef, blur: g("glass_blur") || lg.blur || 0, thickness: lg.thickness ?? 24, dispersion: lg.dispersion ?? 0, highlight: lg.highlight ?? 0.6, tint: rgba(lg.tint ?? "#ffffff", lg.tint_opacity ?? 0) } };
    } else if (backBlur > 0 || lf.backdrop_filters) pf.backdrop = { blur: backBlur, filters: lf.backdrop_filters as Record<string, number> | undefined };
    if (it.matte) pf.matte = { src: it.matte.source_id, mode: it.matte.mode };
    if (it.mask?.shape === "asset" && it.mask.from_asset_id) pf.amask = { srcId: it.mask.from_asset_id, inverted: !!it.mask.inverted, opacity: clamp(this.num(it, "mask_opacity", t), 0, 1) };
    if (it.type === "adjustment") pf.adjust = true;
    if (lf.trails) {
      const tl = lf.trails;
      const a=this.screenOf(it,this.tc,true),prev=this.screenOf(it,Math.max(0,this.tc-1000/this.fps),true);
      const p0={x:a?.[0][0]??0,y:a?.[0][1]??0},p1={x:prev?.[0][0]??p0.x,y:prev?.[0][1]??p0.y};
      pf.trails = { mode: tl.mode, decay: tl.decay ?? 0.85, samples: tl.samples ?? 8, length: g("trails_length"), dx: p0.x - p1.x, dy: p0.y - p1.y };
    }
    for (const f of fx) if (!f.u && EFFECTS[f.type]) f.u = fxUniforms(f.type, f.p, this.sc.project.custom_effects);
    const need = findSurface(it,"depth_of_field") || fx.length || pf.blend !== "normal" || pf.backdrop || pf.matte || pf.amask || pf.adjust || pf.trails;
    return need ? pf : null;
  }
}

// ───────────────────────────── emission (RT → nodes) & plates ─────────────────────────────

/** Emit an RT subtree as nodes. vis(rt) → explicit visibility for that item's outer (undefined = inherit). */
function emit(rt: RT, vis: (r: RT) => boolean | undefined, sil?: Set<RT>, parentVisible = true): NodeScene {
  const v = vis(rt);
  const st = { ...(rt.outer.st ?? {}) };
  if (v === true) st.visibility = "visible";
  else if (v === false) st.visibility = "hidden";
  const at = { ...(rt.outer.at ?? {}) };
  if (v === false) at["data-ghost"] = "1";
  const useSil = sil?.has(rt);
  // Preserve the layout box and all descendants. A hidden plate has no use for
  // the absolute image or SVG paints that would otherwise be decoded for every copy.
  const visible = v ?? parentVisible;
  const skipPaint = !visible && ["video", "image", "path", "shape", "icon"].includes(rt.it.type);
  const ch = useSil ? (rt.sil ?? []) : [...(skipPaint ? [] : rt.vis), ...rt.kids.map((k) => emit(k, vis, sil, visible))];
  return { ...rt.outer, st, at, ch };
}

function dfs(rt: RT, out: RT[] = []): RT[] { out.push(rt); for (const k of rt.kids) dfs(k, out); return out; }
function anyGpu(rt: RT): boolean { return !!rt.gpu || !!rt.matteSource || !!rt.maskSource || rt.kids.some(anyGpu); }

class PlateAsm {
  plates: PlateScene[] = [];
  cur: PlateScene | null = null;
  seq = 0;
  constructor(public b: ShotBuilder, public shotKey: string) {}
  newPlate(kind: PlateScene["kind"], composite = true, nocam = false): PlateScene {
    const p: PlateScene = { key: `${this.shotKey}:${kind}${this.seq++}`, kind, nodes: [], composite, blend: "normal", opacity: 1, fx: [], z: 0, ...(nocam ? { nocam } : {}) };
    this.plates.push(p);
    return p;
  }
  plain(nocam: boolean): PlateScene {
    if (!this.cur || !!this.cur.nocam !== nocam) this.cur = this.newPlate("dom", true, nocam);
    return this.cur;
  }
  /** Add a top-level RT, splitting into segments around GPU descendants. */
  add(top: RT, forceOwn: boolean): void {
    const nocam = !!top.pinned;
    const all = dfs(top);
    const special = all.filter((r) => r.gpu || r.matteSource || r.maskSource);
    if (!special.length) {
      if (forceOwn) { const p = this.newPlate("dom", true, nocam); p.nodes.push(emit(top, () => undefined)); this.decorate(p, top); this.cur = null; }
      else this.plain(nocam).nodes.push(emit(top, () => undefined));
      return;
    }
    for(const r of all)for(const [name,vis] of Object.entries(r.aux??{})){
      const p=this.newPlate("matte",false,nocam);
      p.key=this.shotKey+":aux:"+r.key+":"+name;
      const saved=r.sil;r.sil=vis;
      const node=emit(top,v=>v===r,new Set([r]));
      const reset=(n:NodeScene)=>{
        if(n.at?.["data-id"]===r.it.id&&n.st){delete n.st.filter;delete n.st.opacity;}
        n.ch?.forEach(reset);
      };
      reset(node);p.nodes.push(node);r.sil=saved;
    }
    // matte/mask source plates (rendered off-screen, never composited)
    for (const s of all.filter((r) => r.matteSource || r.maskSource)) {
      const p = this.newPlate("matte", false, nocam);
      p.key = `${this.shotKey}:matte:${s.it.id}`;
      p.fx = s.gpu?.fx ?? [];
      p.nodes.push(emit(top, (r) => r === s ? true : r === top ? false : undefined));
    }
    // segments in DFS order: an item with gpu owns its whole subtree (minus nested gpu items)
    const owner = new Map<RT, RT | null>();
    const assign = (r: RT, cur: RT | null) => { const o = r.gpu ? r : cur; owner.set(r, o); for (const k of r.kids) assign(k, o); };
    assign(top, null);
    const order = all.filter((r) => !(r.matteSource && !r.maskSource));
    const hiddenSrc = new Set(all.filter((r) => r.matteSource && !r.maskSource).flatMap((r) => dfs(r)));
    type Seg = { owner: RT | null; items: Set<RT> };
    const segs: Seg[] = [];
    for (const r of order) {
      if (hiddenSrc.has(r)) continue;
      const o = owner.get(r) ?? null;
      const last = segs[segs.length - 1];
      if (last && last.owner === o) last.items.add(r); else segs.push({ owner: o, items: new Set([r]) });
    }
    for (const seg of segs) {
      const visFn = (r: RT) => (seg.items.has(r) ? true : false);
      const node = emit(top, visFn);
      if (!seg.owner) {
        const p = forceOwn ? this.newPlate("dom", true, nocam) : this.plain(nocam);
        p.nodes.push(node);
        if (forceOwn) { this.decorate(p, top); this.cur = null; }
      } else {
        const g = seg.owner.gpu!;
        const p = this.newPlate(g.adjust ? "adjust" : "dom", true, nocam);
        p.nodes.push(node);
        p.fx = g.fx; p.blend = g.blend; p.z = seg.owner.z; p.owner = seg.owner.it.id;
        if (g.matte) p.matte = { src: `${this.shotKey}:matte:${g.matte.src}`, mode: g.matte.mode };
        if (g.amask) p.amask = { src: `${this.shotKey}:matte:${g.amask.srcId}`, inverted: g.amask.inverted, opacity: g.amask.opacity };
        if (g.trails) p.trails = g.trails;
        if (g.backdrop) {
          const sp = this.newPlate("shape", false, nocam);
          sp.key = `${p.key}:shape`;
          sp.nodes.push(emit(top, (r) => (r === seg.owner ? true : false), new Set([seg.owner])));
          // shape plate must be uploaded before the content plate composites: move it before p
          this.plates.splice(this.plates.indexOf(sp), 1);
          this.plates.splice(this.plates.indexOf(p), 0, sp);
          p.backdrop = { shape: sp.key, blur: g.backdrop.blur, filters: g.backdrop.filters, glass: g.backdrop.glass as PlateScene["backdrop"] extends infer B ? B extends { glass?: infer G } ? G : never : never };
        }
        this.decorate(p, seg.owner);
        this.cur = null;
      }
    }
  }
  /** DoF / motion blur decorations from the plate's root item. */
  decorate(p: PlateScene, root: RT): void {
    const b = this.b;
    p.z = root.z;
    if (b.fxDof) {
      const d = b.fxDof;
      const focus = Number(d.focus_z ?? 0), aperture = Number(d.aperture ?? 0.5), maxBlur = Number(d.max_blur ?? 24), range = Number(d.focal_range ?? 60);
      const dist = b.cam.distance;
      const r = Math.min(maxBlur, (maxBlur * aperture * 2 * Math.max(0, Math.abs(root.z - focus) - range / 2)) / Math.max(1, dist * 0.5));
      if (r > 0.25 || d.bokeh === "portrait") p.dof = { r, bokeh: String(d.bokeh ?? "spherical"), cat_eye: Number(d.cat_eye ?? 0.4), anamorphic: Number(d.anamorphic_ratio ?? 1.8), boost: Number(d.highlight_boost ?? 1), samples: Number(d.samples ?? 32), ...(d.bokeh === "portrait" ? { portrait: [...((d.portrait_center as [number, number]) ?? [0.5, 0.42]), Number(d.portrait_radius ?? 0.28)] as [number, number, number] } : {}) };
    }
    const studioDof=findSurface(root.it,"depth_of_field")??findSurface(b.ref.shot,"depth_of_field");
    if(studioDof){
      const dist=Math.abs((root.it.layer_depth_z??root.z)-studioDof.focus_plane);
      p.dof={r:studioDof.blur_amount*Math.min(1,dist),bokeh:studioDof.bokeh_shape,cat_eye:.45,anamorphic:1.8,boost:1.25,samples:24,
        ...(studioDof.bokeh_shape==="portrait"?{portrait:[.5,.42,.28] as [number,number,number]}:{})};
    }
    const local=root.it.motions?.find(m=>m.motion_blur!==undefined)?.motion_blur;
    const mb:Record<string,unknown>|null = local===false?null:local?{camera:true,adaptive_samples:true,cut_aware_shutter:true,...(local===true?{}:local)}:b.fxMb;
    if (mb) {
      const shutter = Number(mb.shutter_angle ?? 180) / 360, n = Math.max(1, Math.min(32, Number(mb.samples ?? 12)));
      if (shutter > 0 && n > 1) {
        const frame = 1000 / b.fps;
        const mats: number[][] = [];
        const sq: Array<[number, number]> = [[0, 0], [100, 0], [0, 100], [100, 100]];
        const cur = b.screenOf(root.it, b.tc, !!mb.camera);
        if (cur) {
          let start=b.tc-0.5*shutter*frame, end=b.tc+0.5*shutter*frame;
          if(mb.cut_aware_shutter) {
            const delta=b.tc-root.t;
            start=Math.max(start,root.it.start_ms+delta,0);
            end=Math.min(end,root.it.end_ms+delta-.001,b.ref.shot.duration_ms-.001);
            const clip=(v:number)=>{if(v<=b.tc)start=Math.max(start,v);else end=Math.min(end,v-.001);};
            for(const cut of b.ref.shot.camera.cuts)clip(editEdge(cut.at_ms));
            if(root.it.type==="video"&&root.it.pieces.length>1)
              for(const l of pieceLayout(root.it))if(!l.piece.ramp)clip(editEdge(root.it.start_ms+l.start)+delta);
          }
          if(end<=start)return;
          let samples=n;
          if(mb.adaptive_samples){
            const a=b.screenOf(root.it,start,!!mb.camera),z=b.screenOf(root.it,end,!!mb.camera);
            if(a&&z){
              const max=Math.max(...a.map(([x,y],i)=>Math.hypot(x-z[i][0],y-z[i][1])));
              samples=Math.min(typeof mb.adaptive_samples==="number"?mb.adaptive_samples:12,1+Math.floor(max/1.4));
              if(samples===1)return;
            }
          }
          const Hc = M.homography(sq, cur);
          let moved = false;
          for (let s = 0; s < samples; s++) {
            const ts = lerp(start,end,s/(samples-1));
            const at = b.screenOf(root.it, ts, !!mb.camera);
            if (!at) continue;
            const Hs = M.homography(sq, at);
            const Mx = M.mul3(Hc, M.inv3(Hs));
            if (Math.abs(Mx[2]) > 0.05 || Math.abs(Mx[5]) > 0.05 || Math.abs(Mx[0] - 1) > 1e-4 || Math.abs(Mx[1]) > 1e-4) moved = true;
            mats.push(Mx.map((v) => +v.toFixed(6)));
          }
          if (moved) p.mb = mats;
        }
      }
    }
  }
}

// ───────────────────────────── shot assembly ─────────────────────────────

function shotBgCss(shot: Shot, fallback: string, media: MediaCtx): string {
  const bg = shot.background ?? fallback;
  if (typeof bg === "string") return cssColor(bg);
  switch (bg.mode) {
    case "color": return cssColor(bg.color);
    case "gradient": return gradientCss(bg.gradient, 1080, 1080).startsWith("GEN") ? cssColor(bg.gradient.stops?.[0]?.color ?? "#000") : gradientCss(bg.gradient, 1080, 1080);
    case "noise": return cssColor(bg.base_color);
    case "shader": { const cs = bg.colors ?? ["#111", "#444"]; return `linear-gradient(160deg in oklab, ${cs.map((c) => cssColor(c)).join(", ")})`; }
    case "image": return `${cssColor(bg.color ?? "#000")} url("${media.url(media.asset(bg.src))}") center/${bg.fit ?? "cover"} no-repeat`;
    case "clear": return "transparent";
  }
}

import { SHADER_DEFAULT_COLORS, ACRYLIC_PALETTES, STIPPLE_PALETTES } from "../effects.js";

function buildBg(b: ShotBuilder, shot: Shot, project: Project, media: MediaCtx): { bg: BgScene; post?: ShotScene["bgPost"] } {
  if(shot.ground)return {bg:{kind:"studio",u:groundUniforms(shot.ground,b.tc)}};
  const raw = shot.background ?? project.stage.background;
  const knob = (k: string) => Number(shotLaneAt(shot, `bg:${k}`, b.tc, b.ectx));
  const animated = (k: string) => (shot.moves ?? []).some((m) => m.prop === `bg:${k}`) || (shot.bindings ?? []).some((x) => x.prop === `bg:${k}`);
  const post = { dim: knob("dim"), blur: knob("blur"), grain: knob("grain"), hue: knob("hue_deg") };
  const postOrUndef = post.dim || post.blur || post.grain || post.hue ? post : undefined;
  if (typeof raw === "string") return { bg: { kind: "color", color: rgba(raw) }, post: postOrUndef };
  switch (raw.mode) {
    case "color": return { bg: { kind: "color", color: rgba(raw.color) }, post: postOrUndef };
    case "clear": return { bg: { kind: "clear" }, post: postOrUndef };
    case "noise": return { bg: { kind: "noise", color: rgba(raw.base_color), intensity: animated("intensity") ? knob("intensity") : raw.intensity, time: b.tg, seed: 1 }, post: postOrUndef };
    case "shader": {
      let colors = raw.colors ?? SHADER_DEFAULT_COLORS[raw.preset] ?? ["#000", "#fff"];
      if (!raw.colors && raw.preset === "acrylic" && raw.variant) colors = ACRYLIC_PALETTES[raw.variant] ?? colors;
      if (!raw.colors && raw.preset === "stipple" && raw.variant) colors = STIPPLE_PALETTES[raw.variant] ?? colors;
      const knobs: Record<string, number> = {};
      for (const k of ["speed", "waves", "focus", "glow", "shine", "angle"]) knobs[k] = animated(k) ? knob(k) : Number((raw as Record<string, unknown>)[k] ?? ({ speed: 1, waves: 1, focus: 1, glow: 0.6, shine: 0.6, angle: 0 } as Record<string, number>)[k]);
      return { bg: { kind: "shader", preset: raw.preset, colors: colors.map((c) => rgba(c).slice(0, 3) as [number, number, number]), knobs, time: b.tg / 1000, seed: raw.seed ?? 1 }, post: postOrUndef };
    }
    case "gradient": {
      const g = raw.gradient;
      const mesh = g.type === "mesh" && g.mesh ? { ...g.mesh, drift: animated("drift") ? knob("drift") : g.mesh.drift, speed: animated("speed") ? knob("speed") : g.mesh.speed } : g.mesh;
      if(b.sc.direct)return {bg:{kind:"ramp",gradient:{...g,mesh}},post:postOrUndef};
      const css = gradientCss({ ...g, mesh } as Gradient, b.W, b.H, undefined, undefined, b.tg);
      return { bg: { kind: "dom", base: [0, 0, 0, 1], nodes: [{ k: "bg", st: { position: "absolute", inset: "0", "background-image": css } }] }, post: postOrUndef };
    }
    case "image": {
      const d = media.dims(raw.src);
      const fit = fitRect(d.w, d.h, b.W, b.H, raw.fit ?? "cover");
      const dim = animated("dim") ? knob("dim") : raw.dim ?? 0, blur = animated("blur") ? knob("blur") : raw.blur ?? 0;
      return {
        bg: { kind: "dom", base: rgba(raw.color ?? "#000000"), nodes: [
          { k: "bgc", st: { position: "absolute", inset: "0", background: cssColor(raw.color ?? "#000000") } },
          { k: "bgi", tag: "img", at: { src: media.url(media.asset(raw.src)), decoding: "sync" }, st: { position: "absolute", left: px(fit.left), top: px(fit.top), width: px(fit.width), height: px(fit.height), "max-width": "none", filter: blur ? `blur(${px(blur)})` : "none" } },
          ...(dim ? [{ k: "bgd", st: { position: "absolute", inset: "0", background: `rgba(0,0,0,${f3(dim)})` } }] : []),
        ] },
        post: post.grain || post.hue ? { ...post, dim: 0, blur: 0 } : undefined,
      };
    }
  }
}

function buildShot(sc: SceneCtx, fonts: Fonts, shot: Shot, t: number, tg: number, shotStart: number): ShotScene {
  const p = sc.project;
  const fps = p.stage.fps;
  // time remap (speed cuts, time_scale, animate_on) + stopMotion hold
  const tmp = new ShotBuilder(sc, fonts, { shot, comp: null }, t, t, tg, shotStart, p.stage);
  let tc = contentTime(shot, t, fps, tmp.ectx);
  const stop = (shot.effects ?? []).find((e) => e.type === "stopMotion" && e.enabled !== false && (e.start_ms === undefined || t >= e.start_ms) && (e.end_ms === undefined || t < e.end_ms));
  let jitter = { x: 0, y: 0, r: 0 };
  if (stop) {
    const hold = Number(stop.params?.hold ?? 2), jit = Number(stop.params?.jitter ?? 1.5);
    const step = (hold * 1000) / fps;
    const k = Math.floor(tc / step);
    tc = k * step;
    jitter = { x: (hash(k * 1.7) - 0.5) * 2 * jit, y: (hash(k * 3.3 + 1) - 0.5) * 2 * jit, r: (hash(k * 5.1 + 2) - 0.5) * jit * 0.15 };
  }
  const boil=findSurface(shot,"stop_motion_boil");
  if(boil){
    const step=boil.hold_frames*1000/fps;
    const k=Math.floor(tc/step+1e-6);
    tc=k*step;
    jitter.x+=boil.jitter_px*(2*hash(k+boil.seed)-1);
    jitter.y+=boil.jitter_px*(2*hash(k*3.3+boil.seed+7)-1);
  }
  const b = tmp; b.tc=tc;
  b.setupCamera(jitter);
  const post = b.effects(shot, shot.effects, tc, (prop) => shotLaneAt(shot, prop, tc, b.ectx)).filter((e) => e.type !== "stopMotion");
  for(const f of studioFx(shot,tc,shot.id)){
    if(!f.u)f.u=fxUniforms(f.type,f.p,p.custom_effects);
    post.push(f);
  }
  const dof = post.find((e) => e.type === "depthOfField");
  const mb = post.find((e) => e.type === "motionBlur");
  if (dof) b.fxDof = dof.p;
  if (sc.world) b.fxMb={camera:true,shutter_angle:162,adaptive_samples:true,cut_aware_shutter:true};
  if (mb) b.fxMb = { shutter_angle: 180, samples: 12, camera: true, ...mb.p };
  const shutter=shot.camera.optics?.camera_motion_blur;
  if(shutter && shutter.shutter_angle>0)b.fxMb={camera:true,...shutter};
  const asm = new PlateAsm(b, shot.id);
  for (const it of ordered(sc.world?.window(shot,tg) ?? shot.items)) {
    const lt=sc.world?.local(it,tg,tc) ?? tc;
    const rt = b.resolve(it, lt, M.ident(), 0, "", 0);
    if (!rt) continue;
    const track=["subject","front","hud"].includes(it.plane??(it.type==="text"||it.type==="captions"?"front":"bg"))?"foreground":"background";
    if(asm.cur&&asm.cur.track!==track)asm.cur=null;
    const start=asm.plates.length;
    asm.add(rt, !!sc.direct || !!findSurface(shot,"depth_of_field") || !!dof || !!b.fxMb || !!it.motions?.some(m=>m.motion_blur));
    for(let i=start;i<asm.plates.length;i++){
      const pl=asm.plates[i];
      pl.track=track;
      if(it.plane==="subject"||("cutout" in it&&it.cutout))pl.subject=true;
    }
  }
  // camera motion blur for plates without own matrices: shot-level camera blur is applied per plate when mb.camera
  // On alpha masters the stage color is only a preview backdrop. Preserve any
  // deliberately authored shot backgrounds, including procedural grounds.
  const { bg, post: bgPost } = buildBg(b, sc.alpha && !shot.background ? {...shot,background:{mode:"clear"}} : shot, p, sc.media);
  const cam = b.cam;
  const room=sc.world?.world?.room;
  const cyclorama=room?.cyclorama;
  const light=room&&cyclorama?{kind:"room" as const,u:{
    center:parseColor(cyclorama[0]),corner:parseColor(cyclorama[1]),floor:room.floor,
    light:room.light,falloff:room.falloff,pulse:sc.world!.impulse(tg).pulse,cam:[cam.x/b.W,cam.y/b.H,cam.zoom],
  }}:undefined;
  return {
    key: shot.id, t, tc, tg, bg:light??bg, dither:findSurface(shot,"anti_banding_dither")?.strength, ...(bgPost ? { bgPost } : {}),
    persp: cam.perspective, camCss: b.camCss,
    cam: { x: cam.x, y: cam.y, zoom: cam.zoom, roll: cam.roll_deg, distance: cam.distance, persp: cam.perspective, whoosh: cam.whoosh, fov: cam.fov_deg },
    plates: asm.plates, post: post.filter((e) => e.type !== "depthOfField" && e.type !== "motionBlur"),
    ...(b.moving.size ? {} : {}),
  } as ShotScene & { moving?: string[] };
}

// ───────────────────────────── transitions ─────────────────────────────

function applyTransition(type: string, rawP: number, W: number, H: number, out: ShotScene, inc: ShotScene): FrameScene["overlay"] {
  const p = ease(type === "whip_pan" || type === "zoom_cut" ? "snap-in" : "ease-in-out", rawP);
  const base = () => ({ opacity: 1, tx: 0, ty: 0, scale: 1, blur: 0 });
  out.tr = base(); inc.tr = base();
  switch (type) {
    case "crossfade": inc.tr.opacity = p; return undefined;
    case "dip_black": case "dip_white": {
      const color: [number, number, number] = type === "dip_black" ? [0, 0, 0] : [1, 1, 1];
      if (rawP < 0.5) { inc.tr.opacity = 0; return { color, opacity: ease("ease-in-out", rawP * 2) }; }
      out.tr.opacity = 0;
      return { color, opacity: ease("ease-in-out", (1 - rawP) * 2) };
    }
    case "slide_left": out.tr.tx = -p * W; inc.tr.tx = (1 - p) * W; return undefined;
    case "slide_right": out.tr.tx = p * W; inc.tr.tx = -(1 - p) * W; return undefined;
    case "slide_up": out.tr.ty = -p * H; inc.tr.ty = (1 - p) * H; return undefined;
    case "slide_down": out.tr.ty = p * H; inc.tr.ty = -(1 - p) * H; return undefined;
    case "wipe_left": inc.tr.clip = [(1 - p) * W, 0, W, H]; return undefined;
    case "wipe_right": inc.tr.clip = [0, 0, p * W, H]; return undefined;
    case "wipe_up": inc.tr.clip = [0, (1 - p) * H, W, H]; return undefined;
    case "wipe_down": inc.tr.clip = [0, 0, W, p * H]; return undefined;
    case "whip_pan": {
      const q = ease("ease-in-out", rawP);
      const blur = Math.sin(Math.PI * rawP) * 90;
      out.tr.tx = -q * W; inc.tr.tx = (1 - q) * W;
      out.tr.dirBlur = inc.tr.dirBlur = blur;
      return undefined;
    }
    case "zoom_cut": {
      if (rawP < 0.5) { const k = ease("snap-in", rawP * 2); out.tr.scale = 1 + 0.35 * k; out.tr.blur = k * 14; inc.tr.opacity = 0; }
      else { const k = ease("snap", (rawP - 0.5) * 2); inc.tr.scale = 1.35 - 0.35 * k; inc.tr.blur = (1 - k) * 14; out.tr.opacity = 0; }
      return undefined;
    }
  }
  return undefined;
}

// ───────────────────────────── public API ─────────────────────────────

function finish(sc: SceneCtx, fonts: Fonts, shots: ShotScene[], label: string, overlay?: FrameScene["overlay"]): FrameScene {
  const p = sc.project;
  const customs: FrameScene["customs"] = {};
  const luts: Record<string, string> = {};
  const visitFx = (fx: FxScene[]) => {
    for (const e of fx) {
      if (e.type.startsWith("cx_")) { const cx = p.custom_effects.find((c) => c.id === e.type); if (cx) customs[cx.id] = { src: cx.glsl, controls: cx.controls.map((c) => ({ name: c.name, type: c.type })), maps: cx.maps }; }
      if(e.type==="studioGrade"&&e.p.lut){
        const url=sc.media.url(sc.media.asset(String(e.p.lut)));
        luts[url]=url;e.p.lut=url;
      }
      if(e.type==="studioTexture"&&e.p.image)e.p.image=sc.media.url(sc.media.asset(String(e.p.image)));
      if (e.type === "colorGrade") {
        const g = e.p.grade as Record<string, unknown> | undefined;
        const lut = g?.look_lut as string | undefined;
        if (lut) { const key = `lut_${lut.replace(/[^A-Za-z0-9]/g, "_")}`; luts[key] = sc.media.url(sc.media.asset(lut)); (g as Record<string, unknown>).look_lut_key = key; }
      }
    }
  };
  for (const s of shots) { visitFx(s.post); for (const pl of s.plates) visitFx(pl.fx); }
  for (const cx of p.custom_effects) if (!customs[cx.id] && shots.some((s) => s.post.some((e) => e.type === cx.id))) customs[cx.id] = { src: cx.glsl, controls: cx.controls.map((c) => ({ name: c.name, type: c.type })), maps: cx.maps };
  return { w: p.stage.width, h: p.stage.height, fps:p.stage.fps, label, fonts: [...fonts.list.values()], shots, ...(overlay ? { overlay } : {}), customs, luts, alpha: !!sc.alpha };
}

/** Scene at global movie time T (handles transitions). */
export function sceneAtGlobal(sc: SceneCtx, T: number, frame?: GlobalFrame): FrameScene {
  svgSeq=0;
  const p = evaluateProject(sc.project);
  if(!sc.world && p.world) sc={...sc,world:timeline(p)};
  if (p !== sc.project) { sc = { ...sc, project: p }; frame = undefined; }
  const f = frame ?? activeAtShots(p.shots, T);
  const fonts = new Fonts(sc.media, p.brand);
  fonts.family(DEFAULT_FAMILY);
  const crossing=activeSplice(p,T);
  const shots = (crossing?.layers??f.layers).map((l) => buildShot(sc, fonts, l.shot, l.local_ms, T, l.start_ms));
  let overlay: FrameScene["overlay"];
  if(crossing)return {...finish(sc,fonts,shots,`${Math.round(T)}ms`),splice:crossing.splice};
  if (f.transition && shots.length === 2) overlay = applyTransition(f.transition.type, f.transition.progress, p.stage.width, p.stage.height, shots[0], shots[1]);
  return finish(sc, fonts, shots, `${Math.round(T)}ms`, overlay);
}

/** Scene for one shot at shot-local time (no transitions): measure_frame / render_still. */
export function sceneAtShot(sc: SceneCtx, shot: Shot, local: number): FrameScene {
  svgSeq=0;
  const p = evaluateProject(sc.project);
  if(!sc.world && p.world) sc={...sc,world:timeline(p)};
  if (p !== sc.project) {
    sc = { ...sc, project: p };
    shot = p.shots.find(s => s.id === shot.id) ?? p.comps.flatMap(c => c.shots).find(s => s.id === shot.id) ?? shot;
  }
  const fonts = new Fonts(sc.media, p.brand);
  fonts.family(DEFAULT_FAMILY);
  let start = 0;
  const idx = p.shots.findIndex((s) => s.id === shot.id);
  if (idx >= 0) { let cur = 0; for (let i = 0; i <= idx; i++) { const prev = p.shots[i - 1]; const tr = i > 0 ? (p.shots[i].transition_in ?? prev.transition_out) : undefined; const ov = tr && tr.type !== "cut" ? Math.min(tr.duration_ms, p.shots[i].duration_ms, prev.duration_ms) : 0; start = cur - ov; cur = start + p.shots[i].duration_ms; } }
  return finish(sc, fonts, [buildShot(sc, fonts, shot, local, start + local, start)], `${shot.id}@${Math.round(local)}ms`);
}

/** Every video frame a scene needs (for pre-extraction): runs the builder with a recording media ctx. */
export function mediaRequests(sc: SceneCtx, build: (sc: SceneCtx) => FrameScene): Array<{ item: VideoItem; src_ms: number; piece: number }> {
  const out: Array<{ item: VideoItem; src_ms: number; piece: number }> = [];
  const rec: MediaCtx = { ...sc.media, videoFrame: (item, src_ms, piece) => { out.push({ item, src_ms: Math.round(src_ms), piece }); return "about:blank"; } };
  build({ ...sc, media: rec });
  return out;
}

// ───────────────────────────── shared pure helpers ─────────────────────────────

export function fitRect(nw: number, nh: number, W: number, H: number, fit: "cover" | "contain" | "fill" = "cover", crop: { top?: number; right?: number; bottom?: number; left?: number } = {}) {
  const l = crop?.left ?? 0, r = crop?.right ?? 0, t = crop?.top ?? 0, b = crop?.bottom ?? 0;
  const cx = l * nw, cy = t * nh, cw = Math.max(1, nw * (1 - l - r)), ch = Math.max(1, nh * (1 - t - b));
  let sx: number, sy: number;
  if (fit === "fill") { sx = W / cw; sy = H / ch; }
  else { const s = fit === "cover" ? Math.max(W / cw, H / ch) : Math.min(W / cw, H / ch); sx = sy = s; }
  const ox = (W - cw * sx) / 2, oy = (H - ch * sy) / 2;
  return { left: ox - cx * sx, top: oy - cy * sy, width: nw * sx, height: nh * sy, clip_left: Math.max(0, ox), clip_top: Math.max(0, oy), clip_w: Math.min(W, cw * sx), clip_h: Math.min(H, ch * sy) };
}

const PAGE_GAP_MS = 250;
/** Caption pages: lines by words/chars, pages by max_lines; a speech pause always starts a new page. */
export function captionPage(c: CaptionsItem, t: number) {
  const words = [...c.words].sort((a, b) => a.start_ms - b.start_ms);
  const perW = c.max_words_per_line ?? 4, perC = c.max_chars_per_line ?? 999, maxLines = c.max_lines ?? 2;
  const pages: number[][][] = [];
  let line: number[] = [], page: number[][] = [], chars = 0;
  const pushLine = () => { if (line.length) { page.push(line); line = []; chars = 0; } if (page.length === maxLines) { pages.push(page); page = []; } };
  words.forEach((w, i) => {
    if (i > 0 && w.start_ms - words[i - 1].end_ms >= PAGE_GAP_MS && (line.length || page.length)) { if (line.length) page.push(line); if (page.length) pages.push(page); line = []; page = []; chars = 0; }
    if (line.length && (line.length >= perW || chars + 1 + w.text.length > perC)) pushLine();
    line.push(i); chars += (line.length > 1 ? 1 : 0) + w.text.length;
  });
  if (line.length) page.push(line);
  if (page.length) pages.push(page);
  if (!pages.length) return { lines: [] as Array<Array<{ text: string; active: boolean; spoken: boolean; since: number }>>, active: -1 };
  const active = words.findIndex((w) => t >= w.start_ms && t < w.end_ms);
  let anchor = active;
  if (anchor < 0) for (let i = 0; i < words.length; i++) if (words[i].start_ms <= t) anchor = i;
  if (anchor < 0) anchor = 0;
  const pg = pages.find((p) => p.some((l) => l.includes(anchor))) ?? pages[0];
  return { lines: pg.map((l) => l.map((i) => ({ text: words[i].text, active: i === active, spoken: words[i].start_ms <= t, since: t - words[i].start_ms }))), active };
}

function layoutSlots(L: z.infer<typeof ArrangeLayoutSchema>, n: number, W: number, H: number, cw: number, ch: number, lookup: (id: string) => Item | null) {
  const out: Array<{ x: number; y: number; z: number; rot: number; rx: number; ry: number }> = [];
  if (L.mode === "grid") {
    const cols = L.cols ?? Math.ceil(Math.sqrt(n)), rows = L.rows ?? Math.ceil(n / cols);
    const cellW = L.cell_w ?? cw, cellH = L.cell_h ?? ch, gx = L.gap_x ?? 24, gy = L.gap_y ?? 24;
    const tw = cols * cellW + (cols - 1) * gx, th = rows * cellH + (rows - 1) * gy;
    for (let i = 0; i < n; i++) { const c = i % cols, r = Math.floor(i / cols); out.push({ x: (W - tw) / 2 + c * (cellW + gx) + cellW / 2, y: (H - th) / 2 + r * (cellH + gy) + cellH / 2, z: 0, rot: 0, rx: 0, ry: 0 }); }
  } else if (L.mode === "circle") {
    const R = L.radius ?? Math.min(W, H) * 0.38, s0 = L.start_deg ?? -90, sw = L.sweep_deg ?? 360;
    const step = Math.abs(sw) >= 360 ? sw / n : sw / Math.max(1, n - 1);
    for (let i = 0; i < n; i++) { const a = ((s0 + i * step) * Math.PI) / 180; out.push({ x: W / 2 + R * Math.cos(a), y: H / 2 + R * Math.sin(a), z: 0, rot: L.align_to_path ? s0 + i * step + 90 : 0, rx: 0, ry: 0 }); }
  } else if (L.mode === "sphere") {
    const R = L.radius ?? Math.min(W, H) * 0.38;
    const ga = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < n; i++) {
      const y = n > 1 ? 1 - (i / (n - 1)) * 2 : 0, r = Math.sqrt(1 - y * y), th = ga * i;
      const x = Math.cos(th) * r, zz = Math.sin(th) * r;
      out.push({ x: W / 2 + R * x, y: H / 2 + R * y, z: R * zz, rot: 0, rx: (-Math.asin(y) * 180) / Math.PI, ry: (Math.atan2(x, zz) * 180) / Math.PI });
    }
  } else {
    let pts: Pt[] = [];
    if (L.path_item_id) { const p = lookup(L.path_item_id); if (p && p.type === "path") pts = (flattenPath((p as PathItem).d)[0]?.points ?? []).map(([x, y]) => [x + p.x, y + p.y] as Pt); }
    else if (L.d) pts = flattenPath(L.d)[0]?.points ?? [];
    if (pts.length < 2) pts = [[0, H / 2], [W, H / 2]];
    const pl = polyline(pts);
    for (let i = 0; i < n; i++) { const q = pointAt(pl, n > 1 ? i / (n - 1) : 0.5); out.push({ x: q.x, y: q.y, z: 0, rot: L.align_to_path ? q.angle_deg : 0, rx: 0, ry: 0 }); }
  }
  return out;
}

function defaultAmp(type: string, axis?: string): number {
  if (axis === "scale" || (type === "ripple" && !axis)) return 0.15;
  if (axis === "rotation") return 12;
  if (axis === "opacity") return -0.5;
  return type === "wander" ? 24 : 40;
}

const GROUP_KIN: Record<string, string> = { fade: "fade", slide: "slide", scale: "scale", blur: "blur", rise: "rise", pop: "pop", spin: "spin", cascade: "rise" };
function groupAnimStates(g: GroupItem, t: number, presets: Project["easing_presets"]): Array<KinState | null> {
  const kids = g.children ?? [];
  const out: Array<KinState | null> = kids.map(() => null);
  for (const a of g.group_anims ?? []) {
    const n = kids.length;
    const offs = staggerOffsets(n, a.stagger_ms ?? (a.kind === "cascade" ? 90 : 0), a.order ?? "forward", "even", 7);
    kids.forEach((_, i) => {
      const dist = a.distance;
      const k: Record<string, unknown> = { type: GROUP_KIN[a.kind] };
      if (a.kind === "slide" || a.kind === "rise" || a.kind === "cascade") {
        const d = dist ?? (a.kind === "slide" ? 120 : 60);
        const dir = a.direction ?? (a.kind === "slide" ? "left" : "up");
        if (dir === "left") k.slide_x = -d; else if (dir === "right") k.slide_x = d; else if (dir === "up") k.slide_y = d; else k.slide_y = -d;
        if (a.kind === "cascade") k.rotate_from = dir === "left" ? -6 : 6;
      }
      const d = kineticDials(k as never, 100);
      const lin = clamp((t - a.start_ms - offs[i]) / a.duration_ms, 0, 1);
      const e = ease(a.easing ?? (a.kind === "pop" ? "overshoot" : "snap-out"), lin, a.duration_ms, presets);
      const p = a.out ? 1 - e : e;
      if (p >= 1 && !a.out) return;
      out[i] = out[i] ? combineKin(out[i]!, kinState(d, p)) : kinState(d, p);
    });
  }
  return out;
}

function applyKinToOuter(n: NodeScene, k: KinState): void {
  const st = n.st!;
  const add: string[] = [];
  if (k.tx || k.ty) add.push(`translate(${f2(k.tx)}px, ${f2(k.ty)}px)`);
  st.transform = [...add, st.transform && st.transform !== "none" ? st.transform : "", k.r ? `rotate(${f3(k.r)}deg)` : "", k.s !== 1 ? `scale(${f3(k.s)})` : ""].filter(Boolean).join(" ") || "none";
  st.opacity = String(f3(Number(st.opacity ?? 1) * k.o));
  if (k.b > 0.01) st.filter = `${st.filter && st.filter !== "none" ? st.filter + " " : ""}blur(${f2(k.b)}px)`;
  if (k.clip) st["clip-path"] = k.clip;
}

function defaultKinEase(k: Kinetic, brand: unknown): never {
  if (k.type === "pop") return "overshoot" as never;
  if (k.type === "spin") return "back-in" as never;
  if (brand) return brand as never;
  return (k.type === "slide" || k.type === "rise" || k.type === "drop" || k.stagger_mode ? "snap-out" : "ease-out") as never;
}

function applyCase(st: Record<string, string>, c?: string): void {
  if (!c || c === "none") return;
  if (c === "upper") st["text-transform"] = "uppercase";
  else if (c === "lower") st["text-transform"] = "lowercase";
  else if (c === "title") st["text-transform"] = "capitalize";
  else if (c === "small-caps") st["font-variant-caps"] = "all-small-caps";
}

function styleStr(o: Record<string, string>): string { return Object.entries(o).map(([k, v]) => `${k}:${v.replace(/"/g, "'")}`).join(";"); }
function stripKin(html: string): string { return html.replace(/(opacity|transform|filter|clip-path|text-shadow):[^;"]*;?/g, ""); }

export function cssBlend(b: string): string { return b === "linear-burn" ? "multiply" : b === "linear-dodge" ? "plus-lighter" : b; }

function parseRadius(r: string, w: number, h: number): [number, number, number, number] {
  const v = r.split(/\s+/).map((x) => parseFloat(x) || 0);
  const q = (i: number) => Math.min(v[i] ?? v[0] ?? 0, w / 2, h / 2);
  return [q(0), q(1), q(2), q(3)];
}

function contourPath(c: Array<[number, number, number, number, number, number]>): string {
  if (!c.length) return "";
  let d = `M${f2(c[0][0])} ${f2(c[0][1])}`;
  for (let i = 1; i <= c.length; i++) {
    const a = c[i - 1], b = c[i % c.length];
    d += ` C${f2(a[0] + a[4])} ${f2(a[1] + a[5])} ${f2(b[0] + b[2])} ${f2(b[1] + b[3])} ${f2(b[0])} ${f2(b[1])}`;
  }
  return d + " Z";
}

function scaledPath(d: string, sx: number, sy: number, tx: number, ty: number): string {
  if (sx === 1 && sy === 1 && !tx && !ty) return d;
  return flattenPath(d, 12).map((s) => "M" + s.points.map((p) => `${f2(p[0] * sx + tx)} ${f2(p[1] * sy + ty)}`).join(" L") + (s.closed ? " Z" : "")).join(" ");
}

function resolveGradeWindows(p: Record<string, unknown>, t: number): void {
  const g = p.grade as { nodes?: Array<{ windows?: Array<Record<string, unknown>> }> } | undefined;
  for (const n of g?.nodes ?? []) for (const w of n.windows ?? []) {
    const tr = w.track as Array<{ t: number; x: number; y: number; scale?: number; rotation_deg?: number }> | undefined;
    if (!tr?.length) continue;
    let a = tr[0], b = tr[tr.length - 1];
    for (let i = 0; i < tr.length - 1; i++) if (t >= tr[i].t && t <= tr[i + 1].t) { a = tr[i]; b = tr[i + 1]; break; }
    const k = b.t > a.t ? clamp((t - a.t) / (b.t - a.t), 0, 1) : t < a.t ? 0 : 1;
    const base = tr[0];
    const x = lerp(a.x, b.x, k), y = lerp(a.y, b.y, k), s = lerp(a.scale ?? 1, b.scale ?? 1, k), r = lerp(a.rotation_deg ?? 0, b.rotation_deg ?? 0, k);
    w.x = Number(w.x) + (x - base.x); w.y = Number(w.y) + (y - base.y);
    w.w = Number(w.w) * s / (base.scale ?? 1); w.h = Number(w.h) * s / (base.scale ?? 1);
    w.rotation_deg = Number(w.rotation_deg ?? 0) + r - (base.rotation_deg ?? 0);
    delete w.track;
  }
}

const s2l = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
function linColor(c: unknown): number[] {
  if (typeof c !== "string" || c === "") return [-1, -1, -1, -1];
  const [r, g, b, a] = rgba(c);
  return [s2l(r), s2l(g), s2l(b), a];
}
/** Effect params → shader uniforms (defaults filled from the registry; enums → index; colours → linear RGBA). */
export function fxUniforms(type: string, p: Record<string, unknown>, customs: Project["custom_effects"]): Record<string, number | number[]> {
  const u: Record<string, number | number[]> = {};
  if (type.startsWith("cx_")) {
    const cx = customs.find((c) => c.id === type);
    for (const c of cx?.controls ?? []) {
      const v = p[c.name] ?? c.default;
      if (c.type === "float") u[c.name] = Number(v ?? 0);
      else if (c.type === "bool") u[c.name] = v ? 1 : 0;
      else if (c.type === "vec2") u[c.name] = Array.isArray(v) ? (v as number[]) : [0, 0];
      else u[c.name] = linColor(v ?? "#ffffff").slice(0, 3);
    }
    return u;
  }
  for (const d of EFFECTS[type]?.params ?? []) {
    const v = p[d.name] ?? d.default;
    switch (d.type) {
      case "number": case "int": u[d.name] = Number(v); break;
      case "bool": u[d.name] = v ? 1 : 0; break;
      case "enum": u[d.name] = Math.max(0, d.options.indexOf(String(v))); break;
      case "color": u[d.name] = linColor(v); break;
      case "vec2": u[d.name] = v as number[]; break;
    }
  }
  return u;
}

function setPath(obj: Record<string, unknown>, dotted: string, v: unknown): void {
  const ks = dotted.split(".");
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < ks.length - 1; i++) {
    const k = ks[i];
    if (cur[k] === undefined || cur[k] === null || typeof cur[k] !== "object") cur[k] = /^\d+$/.test(ks[i + 1]) ? [] : {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[ks[ks.length - 1]] = v;
}

void mixOklab; void catmullRom; void positionAt; void laneBlocks; void paintUnused;
function paintUnused(_: Paint | undefined): void { /* type anchor */ }
export type { RT };
