// cue v0.1 — measure_frame: real Chromium layout (getBoundingClientRect) + 5 deterministic lint checks.
import fs from "node:fs";
import { walkItems, type Project } from "../schema.js";
import { assetPath } from "../store.js";
import { assetRefs, findShot } from "../ops.js";
import { Renderer, baseMedia, type MeasuredNode, type Rect } from "./browser.js";
import { sceneAtShot } from "./scene.js";

export type LintCode = "off_screen" | "outside_title_safe" | "text_overflow" | "text_overlap" | "missing_asset";
export interface LintWarning { code: LintCode; shot_id: string; time_ms: number; item_ids: string[]; message: string; rect?: Rect }

const r1 = (n: number) => Math.round(n * 10) / 10;
const rr = (r: Rect): Rect => ({ x: r1(r.x), y: r1(r.y), w: r1(r.w), h: r1(r.h) });
const TOL = 1;

export function intersect(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** glyph ink may poke a few px past a tight line box (line_height ~1.0); only flag real extra lines */
const LINE_TOL = 12;

export function lint(nodes: MeasuredNode[], stage: { width: number; height: number }, shotId: string, t: number): LintWarning[] {
  const W = stage.width, H = stage.height;
  const out: LintWarning[] = [];
  const textish = nodes.filter((n) => (n.type === "text" || n.type === "captions") && n.rect.w > 0 && n.rect.h > 0);
  for (const n of nodes) {
    const r = n.rect;
    if (r.w <= 0 || r.h <= 0) continue;
    // 1. off_screen (items inside a clip_inside box are judged by their box instead; full-bleed
    //    backgrounds that cover the whole canvas are intentional, not overflow; items mid x/y/scale/rotation
    //    move are in transit, e.g. a slide-in, and are judged once they land)
    const fullBleed = r.x <= TOL && r.y <= TOL && r.x + r.w >= W - TOL && r.y + r.h >= H - TOL && n.type !== "text" && n.type !== "captions";
    if (!n.clip_by && !fullBleed && !n.moving && (r.x < -TOL || r.y < -TOL || r.x + r.w > W + TOL || r.y + r.h > H + TOL)) {
      out.push({ code: "off_screen", shot_id: shotId, time_ms: t, item_ids: [n.id], rect: rr(r),
        message: `${n.type} "${n.id}" extends outside the ${W}×${H} canvas (rect ${r1(r.x)},${r1(r.y)} ${r1(r.w)}×${r1(r.h)})` });
    }
  }
  const mx = W * 0.1, my = H * 0.1;
  for (const n of textish) {
    const r = n.text_rect && n.text_rect.w > 0 ? n.text_rect : n.rect;
    // 2. outside_title_safe
    if (r.x < mx - TOL || r.y < my - TOL || r.x + r.w > W - mx + TOL || r.y + r.h > H - my + TOL) {
      out.push({ code: "outside_title_safe", shot_id: shotId, time_ms: t, item_ids: [n.id], rect: rr(r),
        message: `${n.type} "${n.id}" sits inside the outer 10% margin (title-safe area is ${r1(mx)}..${r1(W - mx)} × ${r1(my)}..${r1(H - my)})` });
    }
    // 3. text_overflow (parent box with clip_inside: true)
    if (n.parent_box?.clip) {
      const b = n.parent_box.rect;
      if (r.y < b.y - TOL || r.y + r.h > b.y + b.h + TOL || r.x < b.x - TOL || r.x + r.w > b.x + b.w + TOL) {
        out.push({ code: "text_overflow", shot_id: shotId, time_ms: t, item_ids: [n.id, n.parent_box.id], rect: rr(r),
          message: `${n.type} "${n.id}" (${r1(r.w)}×${r1(r.h)}) overflows its clipping box "${n.parent_box.id}" (${r1(b.w)}×${r1(b.h)}) and will be cut off` });
      }
    }
    // text with an explicit h whose laid-out lines need more room than that h
    if (n.scroll_h !== undefined && n.client_h !== undefined && n.scroll_h > n.client_h + LINE_TOL && n.type === "text") {
      out.push({ code: "text_overflow", shot_id: shotId, time_ms: t, item_ids: [n.id], message: `text "${n.id}" content height ${n.scroll_h}px exceeds its fixed h ${n.client_h}px` });
    }
  }
  // 4. text_overlap (same layer only)
  for (let i = 0; i < textish.length; i++) {
    for (let j = i + 1; j < textish.length; j++) {
      const a = textish[i], b = textish[j];
      if (a.shot !== b.shot) continue;
      const ra = a.text_rect && a.text_rect.w > 0 ? a.text_rect : a.rect;
      const rb = b.text_rect && b.text_rect.w > 0 ? b.text_rect : b.rect;
      if (intersect(ra, rb) > 4) {
        out.push({ code: "text_overlap", shot_id: shotId, time_ms: t, item_ids: [a.id, b.id], message: `${a.type} "${a.id}" and ${b.type} "${b.id}" overlap` });
      }
    }
  }
  return out;
}

export function missingAssets(root: string, project: Project, shotId: string, t: number): LintWarning[] {
  const shot = findShot(project, shotId);
  const out: LintWarning[] = [];
  walkItems(shot.items, (it) => {
    for (const src of assetRefs(it)) {
      if (!/^https?:/.test(src) && !fs.existsSync(assetPath(root, src))) {
        out.push({ code: "missing_asset", shot_id: shotId, time_ms: t, item_ids: [it.id], message: `${it.type} "${it.id}" references a missing file: ${src}` });
      }
    }
  });
  return out;
}

export async function measureFrame(root: string, project: Project, shotId: string, timeMs: number, projections?:Map<string,number[]>) {
  const shot = findShot(project, shotId);
  const t = Math.max(0, Math.min(timeMs, shot.duration_ms - 1));
  const missing = missingAssets(root, project, shotId, t);
  if (missing.length) return { shot_id: shotId, time_ms: t, items: [], warnings: missing };
  const r = await Renderer.get();
  const media=await baseMedia(r,root,project);
  const scene = sceneAtShot({project,media,layoutOnly:true},shot,t);
  if(projections){
    const visit = (node:import("./types.js").NodeScene) => {
      const id=node.at?.["data-id"];
      if(id && node.projection) projections.set(id,node.projection);
      node.ch?.forEach(visit);
    };
    for(const layer of scene.shots)for(const plate of layer.plates)plate.nodes.forEach(visit);
  }
  const nodes = await r.measure(scene);
  const items = nodes.map((n) => ({ id: n.id, type: n.type, rect: rr(n.rect), ...(n.line_count !== undefined ? { line_count: n.line_count } : {}), ...(n.words?{words:n.words,ink_bounds:n.text_rect}:{}), }));
  return { shot_id: shotId, time_ms: t, items, warnings: lint(nodes, project.stage, shotId, t) };
}
