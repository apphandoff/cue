// cue v0.1 — resolves a project + time into a flat, fully-evaluated FrameScene (pure; uses math.ts).
// stage.html only applies this JSON to the DOM, so every number on screen comes from one code path.
import {
  activeAt, cameraAt, ease, poseAt, videoSourceMs,
  type CameraPose, type GlobalFrame,
} from "../math.js";
import type {
  BoxItem, CaptionsItem, GroupItem, ImageItem, Item, Pivot, Project, ShapeItem, Shot, TextItem, VideoItem,
} from "../schema.js";

export interface MediaCtx {
  /** URL of the decoded frame/image the item shows at shot-local time t (already extracted). */
  frameUrl(item: VideoItem | ImageItem, srcMs: number): string;
  /** Natural pixel size of the source (before any cache downscale). */
  dims(src: string): { w: number; h: number };
  /** URL for a local font file. */
  fontUrl(src: string): string;
}

export interface NodeScene {
  id: string;
  type: Item["type"];
  x: number; y: number; w?: number; h?: number;
  sx: number; sy: number; rot: number; opacity: number;
  origin: string;
  blend: string;
  filter: string;
  [k: string]: unknown;
}

export interface LayerScene {
  shot_id: string;
  local_ms: number;
  background: string;
  camera: CameraPose;
  fx: { opacity: number; transform: string; clip: string; filter: string };
  items: NodeScene[];
}

export interface FrameScene {
  stage: { width: number; height: number; background: string };
  layers: LayerScene[];
  overlay: { color: string; opacity: number } | null;
  fonts: Array<{ family: string; url: string }>;
  label: string;
}

const DEFAULT_FONT = "Inter, system-ui, sans-serif";

export function pivotOrigin(p: Pivot | undefined): string {
  if (Array.isArray(p)) return `${p[0] * 100}% ${p[1] * 100}%`;
  switch (p ?? "center") {
    case "center": return "50% 50%";
    case "top-left": return "0% 0%";
    case "top-right": return "100% 0%";
    case "bottom-left": return "0% 100%";
    case "bottom-right": return "100% 100%";
    case "top": return "50% 0%";
    case "bottom": return "50% 100%";
    case "left": return "0% 50%";
    case "right": return "100% 50%";
  }
  return "50% 50%";
}

export function cssFilter(f: Item["filters"], blur: number): string {
  const parts: string[] = [];
  if (f?.brightness !== undefined && f.brightness !== 1) parts.push(`brightness(${f.brightness})`);
  if (f?.contrast !== undefined && f.contrast !== 1) parts.push(`contrast(${f.contrast})`);
  if (f?.saturation !== undefined && f.saturation !== 1) parts.push(`saturate(${f.saturation})`);
  if (f?.grayscale) parts.push(`grayscale(${f.grayscale})`);
  if (blur > 0) parts.push(`blur(${blur.toFixed(2)}px)`);
  return parts.join(" ") || "none";
}

/** Exact fit/crop placement for an image inside a w×h box (computed here so DOM never guesses). */
export function fitRect(nw: number, nh: number, W: number, H: number, fit: "cover" | "contain" | "fill" = "cover", crop: ImageItem["crop"] = {}) {
  const l = crop?.left ?? 0, r = crop?.right ?? 0, t = crop?.top ?? 0, b = crop?.bottom ?? 0;
  const cx = l * nw, cy = t * nh, cw = Math.max(1, nw * (1 - l - r)), ch = Math.max(1, nh * (1 - t - b));
  let sx: number, sy: number;
  if (fit === "fill") { sx = W / cw; sy = H / ch; }
  else { const s = fit === "cover" ? Math.max(W / cw, H / ch) : Math.min(W / cw, H / ch); sx = sy = s; }
  const ox = (W - cw * sx) / 2, oy = (H - ch * sy) / 2;
  return { left: ox - cx * sx, top: oy - cy * sy, width: nw * sx, height: nh * sy, clip_left: Math.max(0, ox), clip_top: Math.max(0, oy), clip_w: Math.min(W, cw * sx), clip_h: Math.min(H, ch * sy) };
}

const PAGE_GAP_MS = 250;

/** Caption pages: lines of ≤ max_words_per_line, pages of ≤ max_lines; returns the visible page + active word. */
export function captionPage(c: CaptionsItem, t: number) {
  const words = [...c.words].sort((a, b) => a.start_ms - b.start_ms);
  const per = c.max_words_per_line ?? 4, maxLines = c.max_lines ?? 2;
  const pages: number[][][] = [];
  let line: number[] = [], page: number[][] = [];
  words.forEach((w, i) => {
    // a speech pause (≥ PAGE_GAP_MS between words) always starts a new caption page
    if (i > 0 && w.start_ms - words[i - 1].end_ms >= PAGE_GAP_MS && (line.length || page.length)) {
      if (line.length) page.push(line);
      pages.push(page); line = []; page = [];
    }
    line.push(i);
    if (line.length === per) { page.push(line); line = []; }
    if (page.length === maxLines) { pages.push(page); page = []; }
  });
  if (line.length) page.push(line);
  if (page.length) pages.push(page);
  if (!pages.length) return { lines: [] as Array<Array<{ text: string; active: boolean; spoken: boolean }>>, active: -1 };
  let active = words.findIndex((w) => t >= w.start_ms && t < w.end_ms);
  let anchor = active;
  if (anchor < 0) { for (let i = 0; i < words.length; i++) if (words[i].start_ms <= t) anchor = i; }
  if (anchor < 0) anchor = 0;
  const pg = pages.find((p) => p.some((l) => l.includes(anchor))) ?? pages[0];
  return {
    lines: pg.map((l) => l.map((i) => ({ text: words[i].text, active: i === active, spoken: words[i].start_ms <= t }))),
    active,
  };
}

const MOTION_PROPS = new Set(["x", "y", "scale", "scale_x", "scale_y", "rotation_deg"]);

function resolveItem(it: Item, t: number, ctx: MediaCtx, project: Project, fonts: Map<string, string>): NodeScene | null {
  if (t < it.start_ms || t >= it.end_ms) return null;
  const p = poseAt(it, t);
  const n: NodeScene = {
    id: it.id, type: it.type, x: p.x, y: p.y, w: p.w, h: p.h,
    sx: p.scale_x, sy: p.scale_y, rot: p.rotation_deg, opacity: p.opacity,
    origin: pivotOrigin(it.pivot), blend: it.blend_mode ?? "normal",
    filter: cssFilter(it.filters, p.blur),
  };
  // in transit: a position/scale/rotation lane block is running now (slide-ins legitimately cross the canvas edge)
  if ((it.moves ?? []).some((m) => MOTION_PROPS.has(m.prop) && t >= m.start_ms && t < m.end_ms)) n.moving = true;
  const W = p.w ?? project.stage.width, H = p.h ?? project.stage.height;
  switch (it.type) {
    case "video":
    case "image": {
      const srcMs = it.type === "video" ? videoSourceMs(it, t) : 0;
      const d = ctx.dims(it.src);
      n.w = W; n.h = H;
      n.url = ctx.frameUrl(it, srcMs);
      n.src_ms = Math.round(srcMs);
      n.fit = fitRect(d.w, d.h, W, H, it.fit ?? "cover", it.crop);
      n.flip_x = !!it.flip_x; n.flip_y = !!it.flip_y;
      break;
    }
    case "text": {
      const tx = it as any; // v0.1 renderer bridge — replaced by the v0.2 compositor
      const fam = registerFont(tx.font, tx.font_url, ctx, fonts);
      Object.assign(n, {
        content: tx.content, spans: tx.spans, font: fam, size: tx.size, weight: tx.weight ?? 600,
        line_height: tx.line_height ?? 1.15, letter_spacing: tx.letter_spacing ?? 0, align: tx.align ?? "left",
        color: tx.color, pill_bg: tx.pill_bg ?? null, shadow: tx.shadow ?? null,
      });
      if (tx.animate_by) {
        const a = tx.animate_by;
        const defaultEase = a.effect === "pop" ? "overshoot" : a.effect === "slide_up" ? "snap" : "ease-out";
        const text = tx.content ?? (tx.spans ?? []).map((s: any) => s.text).join("");
        const count = Math.max(1, text.length);
        n.animate = { unit: a.unit, effect: a.effect, progress: staggerProgress(t - it.start_ms, a.stagger_ms, a.duration_ms, a.ease ?? defaultEase, count).map((v) => +v.toFixed(5)) };
      }
      break;
    }
    case "captions": {
      const c = it as CaptionsItem;
      const margin = c.safe_margin_x ?? Math.round(project.stage.width * 0.1);
      const pg = captionPage(c, t);
      Object.assign(n, {
        font: registerFont(c.font, undefined, ctx, fonts), size: c.size, weight: c.weight ?? 800, color: c.color,
        active_color: c.active_color, active_bg: c.active_bg ?? null, active_scale: c.active_scale ?? 1.06,
        lines: pg.lines, max_w: p.w ?? project.stage.width - 2 * margin,
      });
      n.w = p.w ?? project.stage.width - 2 * margin;
      break;
    }
    case "box": {
      const b = it as any;
      Object.assign(n, {
        fill: b.fill ?? "transparent", radius: (p as any).radius ?? 0, border_width: b.border_width ?? 0, border_color: b.border_color ?? "transparent",
        shadow: b.shadow ?? null, backdrop_blur: b.backdrop_blur ?? 0, clip: !!b.clip_inside, layout: b.layout ?? null,
        children: (b.children ?? []).map((c: any) => resolveItem(c, t, ctx, project, fonts)).filter(Boolean),
      });
      break;
    }
    case "group": {
      n.children = (it as GroupItem).children.map((c) => resolveItem(c, t, ctx, project, fonts)).filter(Boolean);
      break;
    }
    case "shape": {
      const s = it as any;
      Object.assign(n, {
        kind: s.kind, points: s.points ?? null, d: s.d ?? null, stroke_color: s.stroke_color ?? "#fff",
        stroke_width: s.stroke_width ?? 6, fill: s.fill ?? "none", draw_progress: (p as any).draw_progress,
      });
      n.w = W; n.h = H;
      break;
    }
  }
  return n;
}

function registerFont(font: string | undefined, url: string | undefined, ctx: MediaCtx, fonts: Map<string, string>): string {
  if (url) {
    const fam = `cue_${url.replace(/[^a-z0-9]/gi, "_")}`;
    fonts.set(fam, /^https?:/.test(url) ? url : ctx.fontUrl(url));
    return `${fam}, ${font ?? DEFAULT_FONT}`;
  }
  return font ?? DEFAULT_FONT;
}

const IDENTITY_FX = { opacity: 1, transform: "none", clip: "none", filter: "none" };

function layerFor(project: Project, shot: Shot, local: number, ctx: MediaCtx, fonts: Map<string, string>): LayerScene {
  return {
    shot_id: shot.id,
    local_ms: local,
    background: (shot.background ?? project.stage.background) as any,
    camera: (cameraAt as any)(shot, local),
    fx: { ...IDENTITY_FX },
    items: shot.items.map((it) => resolveItem(it, local, ctx, project, fonts)).filter((x): x is NodeScene => !!x),
  };
}

/** Apply transition styling to [outgoing, incoming] layers. Exported for tests. */
export function applyTransition(type: string, rawP: number, W: number, H: number, out: LayerScene, inc: LayerScene): FrameScene["overlay"] {
  const p = ease(type === "whip_pan" || type === "zoom_cut" ? "snap-in" : "ease-in-out", rawP);
  const px = (v: number) => `${v.toFixed(2)}px`;
  switch (type) {
    case "crossfade": inc.fx.opacity = p; return null;
    case "dip_black":
    case "dip_white": {
      const color = type === "dip_black" ? "#000" : "#fff";
      if (rawP < 0.5) { inc.fx.opacity = 0; return { color, opacity: ease("ease-in-out", rawP * 2) }; }
      out.fx.opacity = 0;
      return { color, opacity: ease("ease-in-out", (1 - rawP) * 2) };
    }
    case "slide_left": out.fx.transform = `translateX(${px(-p * W)})`; inc.fx.transform = `translateX(${px((1 - p) * W)})`; return null;
    case "slide_right": out.fx.transform = `translateX(${px(p * W)})`; inc.fx.transform = `translateX(${px(-(1 - p) * W)})`; return null;
    case "slide_up": out.fx.transform = `translateY(${px(-p * H)})`; inc.fx.transform = `translateY(${px((1 - p) * H)})`; return null;
    case "slide_down": out.fx.transform = `translateY(${px(p * H)})`; inc.fx.transform = `translateY(${px(-(1 - p) * H)})`; return null;
    case "wipe_left": inc.fx.clip = `inset(0 0 0 ${((1 - p) * 100).toFixed(3)}%)`; return null;
    case "wipe_right": inc.fx.clip = `inset(0 ${((1 - p) * 100).toFixed(3)}% 0 0)`; return null;
    case "wipe_up": inc.fx.clip = `inset(${((1 - p) * 100).toFixed(3)}% 0 0 0)`; return null;
    case "wipe_down": inc.fx.clip = `inset(0 0 ${((1 - p) * 100).toFixed(3)}% 0)`; return null;
    case "whip_pan": {
      const q = ease("ease-in-out", rawP);
      const blur = Math.sin(Math.PI * rawP) * 48;
      out.fx.transform = `translateX(${px(-q * W)})`; inc.fx.transform = `translateX(${px((1 - q) * W)})`;
      out.fx.filter = inc.fx.filter = `blur(${blur.toFixed(2)}px)`;
      return null;
    }
    case "zoom_cut": {
      if (rawP < 0.5) {
        const k = ease("snap-in", rawP * 2);
        out.fx.transform = `scale(${(1 + 0.35 * k).toFixed(4)})`; out.fx.filter = `blur(${(k * 12).toFixed(2)}px)`; inc.fx.opacity = 0;
      } else {
        const k = ease("snap", (rawP - 0.5) * 2);
        inc.fx.transform = `scale(${(1.35 - 0.35 * k).toFixed(4)})`; inc.fx.filter = `blur(${((1 - k) * 12).toFixed(2)}px)`; out.fx.opacity = 0;
      }
      return null;
    }
  }
  return null;
}

/** Scene for global movie time T (handles transitions). */
export function sceneAtGlobal(project: Project, T: number, ctx: MediaCtx, frame?: GlobalFrame): FrameScene {
  const f = frame ?? activeAt(project, T);
  const fonts = new Map<string, string>();
  const layers = f.layers.map((l) => layerFor(project, l.shot, l.local_ms, ctx, fonts));
  let overlay: FrameScene["overlay"] = null;
  if (f.transition && layers.length === 2) overlay = applyTransition(f.transition.type, f.transition.progress, project.stage.width, project.stage.height, layers[0], layers[1]);
  return {
    stage: { width: project.stage.width, height: project.stage.height, background: project.stage.background },
    layers, overlay, fonts: [...fonts].map(([family, url]) => ({ family, url })),
    label: `${Math.round(T)}ms`,
  };
}

/** Scene for one shot at shot-local time (no transitions) — used by measure_frame / render_still. */
export function sceneAtShot(project: Project, shot: Shot, local: number, ctx: MediaCtx): FrameScene {
  const fonts = new Map<string, string>();
  return {
    stage: { width: project.stage.width, height: project.stage.height, background: project.stage.background },
    layers: [layerFor(project, shot, local, ctx, fonts)], overlay: null,
    fonts: [...fonts].map(([family, url]) => ({ family, url })), label: `${shot.id}@${Math.round(local)}ms`,
  };
}

/** Every visible video/image item in a shot at time t (depth-first), for frame pre-extraction. */
export function visibleMedia(shot: Shot, t: number): Array<VideoItem | ImageItem> {
  const out: Array<VideoItem | ImageItem> = [];
  const walk = (items: Item[]) => {
    for (const it of items) {
      if (t < it.start_ms || t >= it.end_ms) continue;
      if (it.type === "video" || it.type === "image") out.push(it);
      const kids = (it as BoxItem | GroupItem).children;
      if (kids) walk(kids);
    }
  };
  walk(shot.items);
  return out;
}

function staggerProgress(t: number, staggerMs: number, durMs: number, e: string, count: number): number[] {
  return Array.from({ length: count }, (_, i) => ease(e as never, Math.max(0, Math.min(1, (t - i * staggerMs) / Math.max(1, durMs))), durMs) as number);
}
