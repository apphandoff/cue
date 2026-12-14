// cue v0.1 — render_still (optional zoom_rect crop) + labeled 6/9-panel contact sheets via sharp.
import path from "node:path";
import sharp from "sharp";
import { activeAt, totalDuration } from "../math.js";
import type { Project } from "../schema.js";
import { cueDir, ensureDir } from "../store.js";
import { findShot } from "../ops.js";
import { Renderer, stillCtx } from "./browser.js";
import { lint, type LintWarning } from "./measure.js";
import { sceneAtGlobal, sceneAtShot } from "./scene.js";

export interface ZoomRect { x: number; y: number; w: number; h: number }

async function renderShotPng(root: string, project: Project, shotId: string, t: number) {
  const shot = findShot(project, shotId);
  const local = Math.max(0, Math.min(t, shot.duration_ms - 1));
  const r = await Renderer.get();
  const ctx = await stillCtx(r, root, project, [{ shot, local_ms: local }]);
  const scene = sceneAtShot(project, shot, local, ctx);
  const png = await r.renderPng(scene);
  const nodes = await (await r.pageFor(project.stage.width, project.stage.height)).evaluate(() => (window as unknown as { __measure: () => import("./browser.js").MeasuredNode[] }).__measure());
  return { png, warnings: lint(nodes, project.stage, shotId, local), local };
}

export async function renderGlobalPng(root: string, project: Project, T: number): Promise<Buffer> {
  const r = await Renderer.get();
  const f = activeAt(project, T);
  const ctx = await stillCtx(r, root, project, f.layers.map((l) => ({ shot: l.shot, local_ms: l.local_ms })));
  return r.renderPng(sceneAtGlobal(project, T, ctx, f));
}

export async function renderStill(root: string, project: Project, args: { shot_id: string; time_ms: number; output_path?: string; zoom_rect?: ZoomRect }) {
  const { png, warnings, local } = await renderShotPng(root, project, args.shot_id, args.time_ms);
  const out = args.output_path ? path.resolve(root, args.output_path) : path.join(ensureDir(cueDir(root, "renders")), `${args.shot_id}_${local}ms${args.zoom_rect ? "_zoom" : ""}.png`);
  ensureDir(path.dirname(out));
  let img = sharp(png);
  let width = project.stage.width, height = project.stage.height;
  if (args.zoom_rect) {
    const z = args.zoom_rect;
    const left = Math.max(0, Math.round(z.x)), top = Math.max(0, Math.round(z.y));
    const w = Math.min(width - left, Math.round(z.w)), h = Math.min(height - top, Math.round(z.h));
    if (w <= 0 || h <= 0) throw new Error(`zoom_rect ${JSON.stringify(z)} is outside the ${width}×${height} frame`);
    img = img.extract({ left, top, width: w, height: h });
    width = w; height = h;
  }
  await img.png().toFile(out);
  return { path: out, width, height, shot_id: args.shot_id, time_ms: local, warnings };
}

function labelSvg(w: number, h: number, label: string, sub?: string): Buffer {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const fs1 = Math.round(Math.max(14, w * 0.06));
  const pad = Math.round(fs1 * 0.5);
  const textW = Math.round(fs1 * 0.62 * Math.max(label.length, (sub ?? "").length * 0.8)) + pad * 2;
  const boxH = sub ? fs1 * 2 + pad * 2 : fs1 + pad * 2;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <rect x="${pad}" y="${pad}" width="${textW}" height="${boxH}" rx="${pad}" fill="rgba(0,0,0,0.72)"/>
    <text x="${pad * 2}" y="${pad + fs1 * 0.95}" font-family="Inter, DejaVu Sans, sans-serif" font-weight="700" font-size="${fs1}" fill="#FFFFFF">${esc(label)}</text>
    ${sub ? `<text x="${pad * 2}" y="${pad + fs1 * 1.95}" font-family="Inter, DejaVu Sans, sans-serif" font-weight="500" font-size="${Math.round(fs1 * 0.8)}" fill="#9FB3C8">${esc(sub)}</text>` : ""}
  </svg>`);
}

/** Stitch tiles (PNG buffers) into a 3-column grid with time labels. */
export async function contactSheet(tiles: Array<{ png: Buffer; label: string; sub?: string }>, stage: { width: number; height: number }, out: string): Promise<{ path: string; width: number; height: number }> {
  const cols = 3, rows = Math.ceil(tiles.length / cols);
  const tileW = stage.width >= stage.height ? 640 : 360;
  const tileH = Math.round((tileW * stage.height) / stage.width);
  const gap = 12, pad = 16;
  const W = pad * 2 + cols * tileW + (cols - 1) * gap;
  const H = pad * 2 + rows * tileH + (rows - 1) * gap;
  const composites: Array<{ input: Buffer; left: number; top: number }> = [];
  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i];
    const left = pad + (i % cols) * (tileW + gap), top = pad + Math.floor(i / cols) * (tileH + gap);
    const resized = await sharp(t.png).resize(tileW, tileH, { fit: "fill", kernel: "lanczos3" }).png().toBuffer();
    composites.push({ input: resized, left, top });
    composites.push({ input: labelSvg(tileW, tileH, t.label, t.sub), left, top });
  }
  ensureDir(path.dirname(out));
  await sharp({ create: { width: W, height: H, channels: 3, background: "#15171c" } }).composite(composites).png().toFile(out);
  return { path: out, width: W, height: H };
}

export function evenTimes(start: number, end: number, count: number): number[] {
  if (count === 1) return [Math.round(start)];
  // inclusive start, exclusive end (last frame is one ms before end)
  return Array.from({ length: count }, (_, i) => Math.round(start + ((end - 1 - start) * i) / (count - 1)));
}

/**
 * render_filmstrip: `count` (6 or 9) evenly spaced frames across start..end.
 * With shot_id: shot-local times. Without shot_id: global movie times (labels show shot ids).
 */
export async function renderFilmstrip(root: string, project: Project, args: { shot_id?: string; start_ms?: number; end_ms?: number; count?: number; output_path?: string }) {
  const count = args.count ?? 6;
  if (count !== 6 && count !== 9) throw new Error("count must be 6 or 9");
  const tiles: Array<{ png: Buffer; label: string; sub?: string }> = [];
  const warnings: LintWarning[] = [];
  let times: number[];
  if (args.shot_id) {
    const shot = findShot(project, args.shot_id);
    const s = args.start_ms ?? 0, e = Math.min(args.end_ms ?? shot.duration_ms, shot.duration_ms);
    if (e <= s) throw new Error("end_ms must be > start_ms");
    times = evenTimes(s, e, count);
    for (const t of times) {
      const r = await renderShotPng(root, project, args.shot_id, t);
      warnings.push(...r.warnings);
      tiles.push({ png: r.png, label: `${t}ms`, sub: args.shot_id });
    }
  } else {
    const total = totalDuration(project);
    const s = args.start_ms ?? 0, e = Math.min(args.end_ms ?? total, total);
    if (e <= s) throw new Error("end_ms must be > start_ms");
    times = evenTimes(s, e, count);
    for (const t of times) {
      const f = activeAt(project, t);
      tiles.push({ png: await renderGlobalPng(root, project, t), label: `${t}ms`, sub: f.layers.map((l) => `${l.shot.id}@${Math.round(l.local_ms)}`).join(" → ") });
    }
  }
  const out = args.output_path ? path.resolve(root, args.output_path) : path.join(cueDir(root, "renders"), `filmstrip_${args.shot_id ?? "movie"}_${times[0]}-${times[times.length - 1]}ms.png`);
  const sheet = await contactSheet(tiles, project.stage, out);
  return { ...sheet, times_ms: times, count, warnings };
}

