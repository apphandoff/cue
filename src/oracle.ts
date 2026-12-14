// cue v0.2 — the real Oracle: everything ops need from the outside world (ASR/pauses, ffprobe, peaks, planar tracking,
// live GLSL compilation, blueprints, Iconify icons, the local SFX library, comp pre-rendering).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { Oracle } from "./ops.js";
import type { Project } from "./schema.js";
import { assetPath, cueDir, ensureDir } from "./store.js";
import { probe, run } from "./media/ffprobe.js";
import { hear } from "./media/hear.js";
import { peakOf } from "./media/audio.js";
import { searchSounds } from "./media/sfx.js";
import { validateCustomGlsl } from "./renderer/glsl.js";

const require = createRequire(import.meta.url);

// ───────────── icons ─────────────

interface IconSet { prefix: string; icons: Record<string, { body: string; width?: number; height?: number }>; aliases?: Record<string, { parent: string; width?: number; height?: number }>; width?: number; height?: number }
const iconSets = new Map<string, IconSet>();
function iconSet(set: string): IconSet {
  let s = iconSets.get(set);
  if (!s) {
    try { s = require(`@iconify-json/${set}/icons.json`) as IconSet; } catch { throw new Error(`icon set "${set}" is not installed (npm i @iconify-json/${set})`); }
    iconSets.set(set, s);
  }
  return s;
}
export const INSTALLED_ICON_SETS = ["lucide", "tabler", "hugeicons", "mdi", "ph", "heroicons", "bxs", "bi", "ri", "simple-icons"];

export function iconData(name: string): { body: string; view_box: [number, number, number, number] } {
  const [set, id] = name.split(":");
  const s = iconSet(set);
  let key = id, w: number | undefined, h: number | undefined;
  for (let hops = 0; !s.icons[key] && s.aliases?.[key] && hops < 5; hops++) { const a = s.aliases[key]; w ??= a.width; h ??= a.height; key = a.parent; }
  const ic = s.icons[key];
  if (!ic) {
    const near = Object.keys(s.icons).filter((k) => k.includes(id.split("-")[0])).slice(0, 8);
    throw new Error(`icon "${name}" not found${near.length ? ` (similar: ${near.map((k) => `${set}:${k}`).join(", ")})` : ""}`);
  }
  return { body: ic.body, view_box: [0, 0, w ?? ic.width ?? s.width ?? 16, h ?? ic.height ?? s.height ?? 16] };
}

export function searchIcons(query: string, sets?: string[], limit = 24) {
  const q = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const out: Array<{ icon: string; set: string; name: string; score: number }> = [];
  for (const set of sets ?? INSTALLED_ICON_SETS) {
    const s = iconSet(set);
    for (const name of [...Object.keys(s.icons), ...Object.keys(s.aliases ?? {})]) {
      const parts = name.split("-");
      let score = 0;
      for (const w of q) { if (parts.includes(w)) score += 3; else if (name.includes(w)) score += 1; else { score = -1; break; } }
      if (score > 0) out.push({ icon: `${set}:${name}`, set, name, score: score - parts.length * 0.1 });
    }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit).map(({ icon, set, name }) => ({ icon, set, name }));
}

// ───────────── planar tracker (normalized cross-correlation, coarse-to-fine, scale search) ─────────────

async function grayFrame(file: string, tMs: number, w: number, h: number): Promise<Float32Array> {
  const r = await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", (tMs / 1000).toFixed(3), "-i", file, "-frames:v", "1", "-vf", `scale=${w}:${h}:flags=area,format=gray`, "-f", "rawvideo", "-"]);
  const out = new Float32Array(w * h);
  const n = Math.min(out.length, r.stdout.length);
  for (let i = 0; i < n; i++) out[i] = r.stdout[i];
  return out;
}

function sampleBilinear(img: Float32Array, W: number, H: number, x: number, y: number): number {
  const x0 = Math.max(0, Math.min(W - 2, Math.floor(x))), y0 = Math.max(0, Math.min(H - 2, Math.floor(y)));
  const fx = Math.max(0, Math.min(1, x - x0)), fy = Math.max(0, Math.min(1, y - y0));
  const i = y0 * W + x0;
  return (img[i] * (1 - fx) + img[i + 1] * fx) * (1 - fy) + (img[i + W] * (1 - fx) + img[i + W + 1] * fx) * fy;
}

/** Extract a TW×TH patch centered at (cx,cy) with half-size (hw,hh), mean-removed and unit-norm. */
function patch(img: Float32Array, W: number, H: number, cx: number, cy: number, hw: number, hh: number, TW: number, TH: number): Float32Array {
  const p = new Float32Array(TW * TH);
  let m = 0;
  for (let j = 0; j < TH; j++) for (let i = 0; i < TW; i++) { const v = sampleBilinear(img, W, H, cx - hw + (2 * hw * (i + 0.5)) / TW, cy - hh + (2 * hh * (j + 0.5)) / TH); p[j * TW + i] = v; m += v; }
  m /= p.length;
  let e = 0;
  for (let k = 0; k < p.length; k++) { p[k] -= m; e += p[k] * p[k]; }
  const n = 1 / Math.sqrt(e + 1e-6);
  for (let k = 0; k < p.length; k++) p[k] *= n;
  return p;
}
const dot = (a: Float32Array, b: Float32Array) => { let s = 0; for (let k = 0; k < a.length; k++) s += a[k] * b[k]; return s; };

export async function trackRegion(file: string, region: { x: number; y: number; w: number; h: number }, times: number[], src: { w: number; h: number }) {
  const AW = Math.min(480, src.w), k = AW / src.w, AH = Math.max(2, Math.round(src.h * k));
  const frames: Float32Array[] = [];
  for (let i = 0; i < times.length; i += 6) frames.push(...(await Promise.all(times.slice(i, i + 6).map((t) => grayFrame(file, t, AW, AH)))));
  const TW = 24, TH = Math.max(8, Math.round((24 * region.h) / Math.max(1, region.w)));
  let cx = (region.x + region.w / 2) * k, cy = (region.y + region.h / 2) * k, sc = 1;
  const hw0 = Math.max(4, (region.w * k) / 2), hh0 = Math.max(4, (region.h * k) / 2);
  const tmpl = patch(frames[0], AW, AH, cx, cy, hw0, hh0, TW, TH);
  const out: Array<{ t: number; x: number; y: number; scale: number }> = [{ t: times[0], x: cx / k, y: cy / k, scale: 1 }];
  let ref = tmpl;
  for (let f = 1; f < frames.length; f++) {
    const img = frames[f];
    const R = Math.max(8, Math.round(Math.max(hw0, hh0) * 0.6));
    let best = { s: -2, x: cx, y: cy, sc };
    for (const ds of [0.94, 0.97, 1, 1.03, 1.06]) {
      const s2 = Math.max(0.3, Math.min(3, sc * ds));
      for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) {
        const v = dot(ref, patch(img, AW, AH, cx + dx, cy + dy, hw0 * s2, hh0 * s2, TW, TH));
        if (v > best.s) best = { s: v, x: cx + dx, y: cy + dy, sc: s2 };
      }
    }
    // refine ±1.5 px at quarter-pixel steps
    for (let dy = -1.5; dy <= 1.5; dy += 0.5) for (let dx = -1.5; dx <= 1.5; dx += 0.5) {
      const v = dot(ref, patch(img, AW, AH, best.x + dx, best.y + dy, hw0 * best.sc, hh0 * best.sc, TW, TH));
      if (v > best.s) best = { ...best, s: v, x: best.x + dx, y: best.y + dy };
    }
    if (best.s > 0.35) { cx = best.x; cy = best.y; sc = best.sc; }
    // drift-resistant template update: blend the original with the current match
    const cur = patch(img, AW, AH, cx, cy, hw0 * sc, hh0 * sc, TW, TH);
    ref = new Float32Array(tmpl.length);
    let e = 0;
    for (let q = 0; q < ref.length; q++) { ref[q] = tmpl[q] * 0.7 + cur[q] * 0.3; e += ref[q] * ref[q]; }
    const n = 1 / Math.sqrt(e + 1e-9);
    for (let q = 0; q < ref.length; q++) ref[q] *= n;
    out.push({ t: times[f], x: cx / k, y: cy / k, scale: sc });
  }
  // light temporal smoothing (3-tap) to kill jitter
  return out.map((p, i) => {
    if (i === 0 || i === out.length - 1) return p;
    const a = out[i - 1], b = out[i + 1];
    return { t: p.t, x: (a.x + 2 * p.x + b.x) / 4, y: (a.y + 2 * p.y + b.y) / 4, scale: (a.scale + 2 * p.scale + b.scale) / 4 };
  });
}

// ───────────── blueprints ─────────────

export function blueprintDirs(root: string): string[] { return [path.join(root, "blueprints"), path.join(os.homedir(), ".cue", "blueprints")]; }
export function readBlueprintFile(root: string, slug: string): unknown {
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(slug)) throw new Error(`invalid blueprint slug "${slug}"`);
  for (const d of blueprintDirs(root)) {
    const f = path.join(d, `${slug}.json`);
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8"));
  }
  const have = listBlueprintSlugs(root);
  throw new Error(`blueprint "${slug}" not found in ${blueprintDirs(root).join(" or ")}${have.length ? ` (have: ${have.join(", ")})` : ""}`);
}
export function listBlueprintSlugs(root: string): string[] {
  const s = new Set<string>();
  for (const d of blueprintDirs(root)) if (fs.existsSync(d)) for (const f of fs.readdirSync(d)) if (f.endsWith(".json")) s.add(f.slice(0, -5));
  return [...s].sort();
}

// ───────────── the oracle ─────────────

export function makeOracle(root: string, opts: { renderComp?: (project: Project, compId: string) => Promise<string> } = {}): Oracle {
  const file = (src: string) => {
    const f = assetPath(root, src);
    if (!fs.existsSync(f)) throw new Error(`file not found: ${src}`);
    return f;
  };
  return {
    async hear(src, o) {
      const h = await hear(root, file(src), { noise_db: o?.noise_db, min_silence_ms: o?.min_silence_ms });
      return { words: h.words, pauses: h.pauses, voiced: h.voiced, beats_ms: h.beats_ms, duration_ms: h.duration_ms, asr: h.asr };
    },
    async probe(src) {
      const i = await probe(file(src));
      return { duration_ms: i.duration_ms, width: i.width, height: i.height, has_audio: i.has_audio, kind: i.kind };
    },
    peak: (src, a, b) => peakOf(file(src), a, b),
    track: (src, region, times, size) => trackRegion(file(src), region, times, size),
    validateGlsl: (glsl, controls, maps) => validateCustomGlsl({ glsl, controls: controls as never, maps }),
    async readBlueprint(slug) { return readBlueprintFile(root, slug); },
    async icon(name) { return iconData(name); },
    async searchIcons(q, sets, limit) { return searchIcons(q, sets, limit); },
    searchSounds: (q, c, l) => searchSounds(root, q, c, l),
    async renderComp(project, compId) {
      if (!opts.renderComp) throw new Error("save_as_video needs the renderer (run through cue tools, not bare applyOps)");
      return opts.renderComp(project, compId);
    },
  };
}

export function rendersDir(root: string): string { return ensureDir(cueDir(root, "renders")); }
