// cue v0.2 — the page runtime (bundled by esbuild, served to headless Chromium). Keeps a persistent keyed DOM per
// plate inside an HTML-in-Canvas <canvas>, patches only what changed each frame, waits for fonts/images, lays out
// line-mode kinetic text, then hands the plates to the WebGL2 compositor. Also measures layout for lint.
import {DecodeBatch} from "./decoder.js";
import {prepareDirect} from "./direct.js";
import type {DecodeJob,EncoderSettings} from "./types.js";
import { Compositor } from "./gl.js";
import { kinCss } from "./trajectory.js";
import { oklabToSrgb, srgbToOklab } from "../color.js";
import type { FrameScene, MeasuredNode, NodeScene, PlateScene } from "./types.js";

type El = HTMLElement & { __k?: string; __st?: Record<string, string>; __at?: Record<string, string>; __html?: string; __txt?: string };

let comp: Compositor | null = null;
let canvas: HTMLCanvasElement;
const plates = new Map<string, El>();
const loadedFonts = new Set<string>();
const imgReady = new Map<string, Promise<void>>();
const genCache = new Map<string, string>();
let pending: Promise<unknown>[] = [];

// ───────────────────────────── generated gradients (diamond, mesh) ─────────────────────────────

interface GenSpec {
  type: "diamond" | "mesh"; stops: Array<{ c: number[]; p: number }>; handles: { start?: number[]; end?: number[] } | null; angle: number;
  mesh: null | { nodes: Array<{ x: number; y: number; c: number[]; size?: number; edge?: number; shape?: string; stretch?: number; angle?: number; length?: number }>; blend?: string; grain?: number; drift?: number; speed?: number; seed?: number };
  t: number; aspect: number;
}
function rampAt(stops: GenSpec["stops"], t: number): number[] {
  const s = [...stops].sort((a, b) => a.p - b.p);
  if (t <= s[0].p) return s[0].c;
  for (let i = 0; i < s.length - 1; i++) if (t <= s[i + 1].p) {
    const k = (t - s[i].p) / Math.max(1e-6, s[i + 1].p - s[i].p);
    const a = srgbToOklab(s[i].c), b = srgbToOklab(s[i + 1].c);
    const m = oklabToSrgb([a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]);
    return [m[0], m[1], m[2], s[i].c[3] + (s[i + 1].c[3] - s[i].c[3]) * k];
  }
  return s[s.length - 1].c;
}
function hash(n: number): number { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); }
function vnoise(x: number): number { const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f); return (hash(i) * (1 - u) + hash(i + 1) * u) * 2 - 1; }

function genGradient(spec: GenSpec): string {
  const long = 320;
  const w = spec.aspect >= 1 ? long : Math.max(8, Math.round(long * spec.aspect));
  const h = spec.aspect >= 1 ? Math.max(8, Math.round(long / spec.aspect)) : long;
  const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
  const ctx = cv.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  const d = img.data;
  if (spec.type === "diamond") {
    const c = spec.handles?.start ?? [0.5, 0.5];
    const e = spec.handles?.end ?? [1, 0.5];
    const r = Math.max(1e-3, Math.hypot((e[0] - c[0]) * spec.aspect, e[1] - c[1]));
    const a = (spec.angle * Math.PI) / 180, ca = Math.cos(a), sa = Math.sin(a);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const px = (x / w - c[0]) * spec.aspect, py = y / h - c[1];
      const rx = px * ca + py * sa, ry = -px * sa + py * ca;
      const col = rampAt(spec.stops, Math.min(1, (Math.abs(rx) + Math.abs(ry)) / r));
      const i = (y * w + x) * 4; d[i] = col[0] * 255; d[i + 1] = col[1] * 255; d[i + 2] = col[2] * 255; d[i + 3] = col[3] * 255;
    }
  } else if (spec.mesh) {
    const m = spec.mesh;
    const time = (spec.t / 1000) * (m.speed ?? 1);
    const drift = m.drift ?? 0;
    const seed = m.seed ?? 1;
    const nodes = m.nodes.map((n, i) => {
      const dx = drift * 0.12 * vnoise(time * 0.35 + i * 7.1 + seed), dy = drift * 0.12 * vnoise(time * 0.31 + i * 3.7 + seed * 2);
      return { ...n, x: n.x + dx, y: n.y + dy, lab: srgbToOklab(n.c), lin: n.c.slice(0, 3).map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))) };
    });
    const blend = m.blend ?? "oklab";
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const u = x / (w - 1), v = y / (h - 1);
      let ws = 0, L = 0, A = 0, B = 0, al = 0;
      const acc = [0, 0, 0];
      let seq: number[] | null = null;
      for (const n of nodes) {
        let dx = (u - n.x) * spec.aspect, dy = v - n.y;
        if (n.shape === "line") {
          const a = ((n.angle ?? 0) * Math.PI) / 180, ca = Math.cos(a), sa = Math.sin(a);
          const along = dx * ca + dy * sa, across = -dx * sa + dy * ca, half = (n.length ?? 0.4) / 2;
          dx = Math.max(0, Math.abs(along) - half); dy = across;
        } else if (n.stretch && n.stretch !== 1) {
          const a = ((n.angle ?? 0) * Math.PI) / 180, ca = Math.cos(a), sa = Math.sin(a);
          const rx = dx * ca + dy * sa, ry = -dx * sa + dy * ca; dx = rx / n.stretch; dy = ry;
        }
        const size = n.size ?? 0.5, edge = n.edge ?? 0.5;
        const dist = Math.hypot(dx, dy) / Math.max(0.02, size);
        const wgt = Math.exp(-Math.pow(dist, 1.2 + edge * 2.8) * 2.2) + 1e-6 / (dist * dist + 1e-3);
        if (blend === "screen" || blend === "multiply" || blend === "lighten" || blend === "darken") {
          const k = Math.min(1, wgt * 1.4) * n.c[3];
          if (!seq) seq = blend === "multiply" ? [1, 1, 1] : [0, 0, 0];
          for (let ch = 0; ch < 3; ch++) {
            const c = n.c[ch];
            const r = blend === "screen" ? 1 - (1 - seq[ch]) * (1 - c) : blend === "multiply" ? seq[ch] * c : blend === "lighten" ? Math.max(seq[ch], c) : Math.min(seq[ch], c);
            seq[ch] = seq[ch] + (r - seq[ch]) * k;
          }
          al = Math.max(al, k);
          continue;
        }
        ws += wgt; al += n.c[3] * wgt;
        if (blend === "oklab") { L += n.lab[0] * wgt; A += n.lab[1] * wgt; B += n.lab[2] * wgt; }
        else if (blend === "linear") for (let ch = 0; ch < 3; ch++) acc[ch] += n.lin[ch] * wgt;
        else for (let ch = 0; ch < 3; ch++) acc[ch] += n.c[ch] * wgt;
      }
      let col: number[];
      if (seq) col = [...seq, 1];
      else if (blend === "oklab") col = [...oklabToSrgb([L / ws, A / ws, B / ws]), al / ws];
      else if (blend === "linear") col = [...acc.map((c) => { const l = c / ws; return l <= 0.0031308 ? 12.92 * l : 1.055 * Math.pow(Math.max(0, l), 1 / 2.4) - 0.055; }), al / ws];
      else col = [...acc.map((c) => c / ws), al / ws];
      if (m.grain) { const g = (hash(x * 13.1 + y * 71.7 + seed) - 0.5) * m.grain * 0.25; col[0] += g; col[1] += g; col[2] += g; }
      const i = (y * w + x) * 4;
      d[i] = Math.max(0, Math.min(255, col[0] * 255)); d[i + 1] = Math.max(0, Math.min(255, col[1] * 255)); d[i + 2] = Math.max(0, Math.min(255, col[2] * 255)); d[i + 3] = Math.max(0, Math.min(255, (seq ? 1 : col[3]) * 255));
    }
  }
  ctx.putImageData(img, 0, 0);
  return cv.toDataURL("image/png");
}

function resolveGen(v: string): string {
  if (!v.includes("GEN{")) return v;
  return v.replace(/GEN(\{.*?\})GEN/g, (_, json: string) => {
    let url = genCache.get(json);
    if (!url) {
      url = genGradient(JSON.parse(json) as GenSpec);
      if (genCache.size > 200) genCache.clear();
      genCache.set(json, url);
    }
    preload(url);
    return `url("${url}")`;
  });
}

function preload(url: string): void {
  if (imgReady.has(url)) { pending.push(imgReady.get(url)!); return; }
  const im = new Image();
  im.src = url;
  const p = im.decode().catch(() => undefined);
  imgReady.set(url, p);
  pending.push(p);
}

// ───────────────────────────── keyed DOM patcher ─────────────────────────────

function create(n: NodeScene): El {
  const tag = n.tag === "svg-html" ? "div" : n.tag ?? "div";
  const el = document.createElement(tag) as El;
  el.__k = n.k;
  return el;
}

function patchStyle(el: El, st: Record<string, string> = {}): void {
  const prev = el.__st ?? {};
  for (const k of Object.keys(prev)) if (!(k in st)) el.style.removeProperty(k);
  for (const [k, raw] of Object.entries(st)) {
    if (prev[k] === raw) continue;
    let v = raw;
    if (v.includes("GEN{")) v = resolveGen(v);
    if (k.startsWith("background") || k.startsWith("mask") || k.startsWith("-webkit-mask")) for (const m of v.matchAll(/url\("(http[^"]+)"\)/g)) preload(m[1]);
    el.style.setProperty(k, v);
  }
  el.__st = st;
}

function patchAttrs(el: El, at: Record<string, string> = {}): void {
  const prev = el.__at ?? {};
  for (const k of Object.keys(prev)) if (!(k in at)) el.removeAttribute(k);
  for (const [k, v] of Object.entries(at)) {
    if (prev[k] === v) continue;
    el.setAttribute(k, v);
    if (k === "src" && el instanceof HTMLImageElement) pending.push(el.decode().catch(() => undefined));
  }
  el.__at = at;
}

function patchChildren(parent: El, nodes: NodeScene[]): void {
  const byKey = new Map<string, El>();
  for (const c of Array.from(parent.children) as El[]) if (c.__k !== undefined) byKey.set(c.__k, c);
  let i = 0;
  for (const n of nodes) {
    let el = byKey.get(n.k);
    const wantTag = (n.tag === "svg-html" ? "div" : n.tag ?? "div").toUpperCase();
    if (el && el.tagName !== wantTag) { el.remove(); el = undefined; }
    if (!el) el = create(n);
    else byKey.delete(n.k);
    patchNode(el, n);
    const at = parent.children[i];
    if (at !== el) parent.insertBefore(el, at ?? null);
    i++;
  }
  for (const el of byKey.values()) el.remove();
}

// Inline SVG fragment URLs resolve against the whole document. Stacked layers and
// offscreen plates can share the same "rs" reveal mask ID, even across two shots.
// Namespace only self-contained references, preserving filters used by sibling images.
let svgSerial = 0;
function scopeSvg(markup: string): string {
  if (!markup.includes("url(#")) return markup;
  const prefix = "cue-svg-" + (++svgSerial) + "-";
  const ids = new Set(Array.from(markup.matchAll(/ id="([\w-]+)"/g), m => m[1]));
  const refs = new Set(Array.from(markup.matchAll(/url\(#([\w-]+)\)/g), m => m[1]).filter(id => ids.has(id)));
  return markup.replace(/ id="([\w-]+)"|url\(#([\w-]+)\)/g, (token, id, ref) => {
    if (ref) return refs.has(ref) ? "url(#" + prefix + ref + ")" : token;
    return refs.has(id) ? ' id="' + prefix + id + '"' : token;
  });
}

import { renderInk,inkMetrics } from "./ink.js";
const inkQueue=new Map<HTMLCanvasElement,NonNullable<NodeScene["ink"]>>();
// texElementSubImage2D samples a nested canvas at the origin of its
// containing plate. When CSS must composite a video (layout, filters,
// clipping), decode its correctly oriented pixels into an image instead.
// Never serialize a frame to the filesystem or send it back to Node.
const cssFrames=new WeakMap<HTMLImageElement,NonNullable<NodeScene["frame"]>>();
async function paintMedia(el:HTMLImageElement,pic:NonNullable<NodeScene["frame"]>){
  if(cssFrames.get(el)===pic)return;
  const {image:img,rotation}=pic;
  const w=img instanceof VideoFrame?img.displayWidth:img.width;
  const h=img instanceof VideoFrame?img.displayHeight:img.height;
  const cv=new OffscreenCanvas(rotation%180?h:w,rotation%180?w:h);
  const g=cv.getContext("2d")!;
  g.translate(cv.width/2,cv.height/2);
  g.rotate(-rotation*Math.PI/180);
  g.drawImage(img,-w/2,-h/2);
  const url=URL.createObjectURL(await cv.convertToBlob());
  try{
    el.src=url;
    await el.decode();
    cssFrames.set(el,pic);
  }finally{URL.revokeObjectURL(url);}
}
function patchNode(el: El, n: NodeScene): void {
  if(n.ink)inkQueue.set(el as HTMLCanvasElement,n.ink);
  if (n.cls !== undefined && el.className !== n.cls) el.className = n.cls;
  patchStyle(el, n.st);
  patchAttrs(el, n.at);
  if(n.frame)pending.push(paintMedia(el as HTMLImageElement,n.frame));
  else if(el instanceof HTMLImageElement)cssFrames.delete(el);
  if (n.html !== undefined) {
    if (el.__html !== n.html) {
      const html = n.html.includes("GEN{") ? resolveGen(n.html) : n.html;
      el.innerHTML = n.tag === "svg-html" ? scopeSvg(html) : html;
      el.__html = n.html;
      for (const im of Array.from(el.querySelectorAll("img"))) pending.push(im.decode().catch(() => undefined));
    }
  } else if (n.txt !== undefined) {
    if (el.__txt !== n.txt) { el.textContent = n.txt; el.__txt = n.txt; }
  } else {
    if (el.__html !== undefined) { el.innerHTML = ""; el.__html = undefined; }
    patchChildren(el, n.ch ?? []);
  }
}

// ───────────────────────────── plates ─────────────────────────────

function plateEl(key: string): El {
  let p = plates.get(key);
  if (p) return p;
  p = document.createElement("div") as El;
  p.className = "plate";
  p.setAttribute("drawable", "");
  p.dataset.key = key;
  const persp = document.createElement("div"); persp.className = "persp";
  const cam = document.createElement("div") as El; cam.className = "cam";
  persp.appendChild(cam); p.appendChild(persp);
  canvas.appendChild(p);
  plates.set(key, p);
  return p;
}

function camOf(p: El): El { return p.firstElementChild!.firstElementChild as El; }

function applyLineKinetics(root: Element, scene: FrameScene): void {
  void scene;
  for (const tx of Array.from(root.querySelectorAll<HTMLElement>("[data-kin]"))) {
    const lines = JSON.parse(tx.dataset.kin!) as Array<Record<string, unknown>>;
    const units = Array.from(tx.querySelectorAll<HTMLElement>(".ku"));
    let line = -1, lastTop = -Infinity;
    for (const u of units) {
      u.style.cssText = u.style.cssText.replace(/(opacity|transform|filter|clip-path|text-shadow):[^;]*;?/g, "");
      const top = u.offsetTop;
      if (top > lastTop + 2) { line++; lastTop = top; }
      const st = lines[Math.min(line, lines.length - 1)] as never;
      for (const [k, v] of Object.entries(kinCss(st))) u.style.setProperty(k, v);
    }
  }
}

async function loadFonts(scene: FrameScene): Promise<void> {
  const ps: Promise<unknown>[] = [];
  for (const f of scene.fonts) {
    const id = `${f.family}|${f.style ?? "normal"}|${f.url}`;
    if (loadedFonts.has(id)) continue;
    loadedFonts.add(id);
    const ff = new FontFace(f.family, `url(${f.url})`, { weight: f.weight ?? "100 900", style: f.style ?? "normal" });
    document.fonts.add(ff);
    ps.push(ff.load().catch((e) => console.warn(`[cue] font ${f.family}: ${e}`)));
  }
  if (ps.length) await Promise.all(ps);
}

async function loadLuts(scene: FrameScene): Promise<void> {
  for (const [k, url] of Object.entries(scene.luts)) await comp!.loadLut(k, url);
  for(const s of scene.shots)for(const f of [...s.post,...s.plates.flatMap(p=>p.fx)])
    if(f.type==="studioTexture"&&f.p.image)await comp!.loadImage(String(f.p.image));
}

const raf = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
/** Wait until the canvas subtree has a fresh paint record (HTML-in-Canvas "paint" event; rAF fallback). */
function painted(): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    if ("onpaint" in canvas) {
      canvas.addEventListener("paint", fin, { once: true });
      (canvas as unknown as { requestPaint?: () => void }).requestPaint?.();
    }
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(fin)));
  });
}

/** Patch the DOM for a scene (no GPU work). */
async function layout(scene: FrameScene): Promise<{ els: Map<string, HTMLElement>; bgEls: Map<string, HTMLElement>; bounds: Map<string, [number, number, number, number]> }> {
  pending = [];
  await loadFonts(scene);
  inkQueue.clear();
  const used = new Set<string>();
  const els = new Map<string, HTMLElement>(), bgEls = new Map<string, HTMLElement>();
  for (const s of scene.shots) {
    if (s.bg.kind === "dom") {
      const key = `${s.key}:bg`;
      const p = plateEl(key); used.add(key);
      const persp = p.firstElementChild as HTMLElement;
      persp.style.perspective = "none";
      const cam = camOf(p); cam.style.transform = "none";
      patchChildren(cam, s.bg.nodes);
      bgEls.set(s.key, p);
    }
    for (const pl of s.plates) {
      const p = plateEl(pl.key); used.add(pl.key);
      const persp = p.firstElementChild as HTMLElement;
      const persV = `${s.persp.toFixed(2)}px`;
      if (persp.style.perspective !== persV) persp.style.perspective = persV;
      const cam = camOf(p);
      const tf = pl.nocam ? "none" : s.camCss;
      if (cam.style.transform !== tf) cam.style.transform = tf;
      patchChildren(cam, pl.nodes.map((n) => withKin(n)));
      els.set(pl.key, p);
    }
  }
  for (const [k, p] of plates) if (!used.has(k)) { p.remove(); plates.delete(k); }
  if (pending.length) await Promise.all(pending);
  await document.fonts.ready;
  await renderInk(inkQueue);
  applyLineKinetics(canvas, scene);
  const bounds = new Map<string, [number, number, number, number]>();
  for (const s of scene.shots) for (const pl of s.plates) {
    const owner = (pl as PlateScene & { owner?: string }).owner;
    const p = plates.get(pl.key);
    if (!owner || !p) continue;
    const el = p.querySelector(`[data-id="${CSS.escape(owner)}"]`);
    if (el) { const r = el.getBoundingClientRect(); bounds.set(pl.key, [r.x, r.y, Math.max(1, r.width), Math.max(1, r.height)]); }
  }
  return { els, bgEls, bounds };
}

/** Line-mode kinetic text: stash line states on the text node for applyLineKinetics. */
function withKin(n: NodeScene): NodeScene {
  const ch = n.ch?.map(withKin);
  if (n.kin) return { ...n, at: { ...(n.at ?? {}), "data-kin": JSON.stringify(n.kin.lines) }, ...(ch ? { ch } : {}) };
  return ch ? { ...n, ch } : n;
}

// ───────────────────────────── measure ─────────────────────────────

function measure(): MeasuredNode[] {
  const out: MeasuredNode[] = [];
  const seen = new Set<string>();
  for (const p of plates.values()) {
    if ((p.dataset.key ?? "").includes(":matte:") || (p.dataset.key ?? "").endsWith(":shape") || (p.dataset.key ?? "").endsWith(":bg")) continue;
    for (const el of Array.from(p.querySelectorAll<HTMLElement>(".it"))) {
      if (getComputedStyle(el).visibility !== "visible") continue;
      if (el.closest("[data-ghost]") && el.closest("[data-ghost]") === el) continue;
      const id = el.dataset.id!;
      if (seen.has(id)) continue;
      seen.add(id);
      const r = el.getBoundingClientRect();
      const rec: MeasuredNode = { id, type: el.dataset.type ?? "", rect: { x: r.x, y: r.y, w: r.width, h: r.height }, shot: (p.dataset.key ?? "").split(":")[0] };
      if (el.dataset.type === "text" || el.dataset.type === "captions") {
        const tx = el.querySelector<HTMLElement>("[data-text]") ?? el;
        const cs = getComputedStyle(tx);
        const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
        const padV = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
        rec.line_count = Math.max(1, Math.round((tx.offsetHeight - padV) / lh));
        const range = document.createRange(); range.selectNodeContents(tx);
        const rr = range.getBoundingClientRect();
        rec.text_rect = { x: rr.x, y: rr.y, w: rr.width, h: rr.height };
        if(tx instanceof HTMLCanvasElement&&tx.dataset.lines)Object.assign(rec,inkMetrics(tx));
        if (el.dataset.fixedH === "1") { rec.scroll_h = el.scrollHeight; rec.client_h = el.clientHeight; }
      }
      let a = el.parentElement, clipAnc: HTMLElement | null = null, parentBox: HTMLElement | null = null;
      while (a && !a.classList.contains("cam")) {
        if (a.classList.contains("it")) {
          if (!parentBox && a.dataset.type === "box") parentBox = a;
          if (a.dataset.clip === "1" && !clipAnc) clipAnc = a;
        }
        a = a.parentElement;
      }
      if (clipAnc) { const c = clipAnc.getBoundingClientRect(); rec.clip_by = { id: clipAnc.dataset.id!, rect: { x: c.x, y: c.y, w: c.width, h: c.height } }; }
      if (parentBox) { const c = parentBox.getBoundingClientRect(); rec.parent_box = { id: parentBox.dataset.id!, clip: parentBox.dataset.clip === "1", rect: { x: c.x, y: c.y, w: c.width, h: c.height } }; }
      if (el.closest('[data-moving="1"]')) rec.moving = true;
      out.push(rec);
    }
  }
  return out;
}

// ───────────────────────────── entry points ─────────────────────────────

function init(w: number, h: number): void {
  document.body.style.cssText = "margin:0;background:transparent;overflow:hidden";
  const st = document.createElement("style");
  st.textContent = `.plate{position:absolute;left:0;top:0;width:${w}px;height:${h}px;overflow:hidden;contain:strict}
.persp{position:absolute;inset:0;perspective-origin:50% 50%;overflow:hidden}
.cam{position:absolute;inset:0;transform-origin:50% 50%;transform-style:preserve-3d}
.it{box-sizing:border-box}
.pv{pointer-events:none}
img{max-width:none;display:block}
canvas#stage{display:block;width:${w}px;height:${h}px}`;
  document.head.appendChild(st);
  canvas = document.createElement("canvas");
  canvas.id = "stage"; canvas.width = w; canvas.height = h;
  canvas.setAttribute("content", "drawable");
  canvas.setAttribute("layoutsubtree", "");
  document.body.appendChild(canvas);
  comp = new Compositor(canvas, w, h);
  (window as unknown as { __comp: Compositor }).__comp = comp;
}

let prof: Record<string, number> = {};
async function frame(scene: FrameScene, encodeThis = false): Promise<{ ms: number; plates: number }> {
  const t0 = performance.now();
  if (!comp || comp.W !== scene.w || comp.H !== scene.h) { document.body.innerHTML = ""; plates.clear(); init(scene.w, scene.h); }
  await loadLuts(scene);
  const { els, bgEls, bounds } = await layout(scene);
  const t1 = performance.now();
  await painted();
  const t2 = performance.now();
  comp!.direct=undefined;
  comp!.tvRange = encodeThis && encTv;
  comp!.render(scene, els, bgEls, bounds);
  if (encodeThis && enc) await encodeCanvas();
  if ((w as { __cueProf?: boolean }).__cueProf) { comp!.gl.finish(); prof = { layout: t1 - t0, paint: t2 - t1, gpu: performance.now() - t2 }; }
  return { ms: performance.now() - t0, plates: els.size };
}

async function layoutOnly(scene: FrameScene): Promise<void> {
  if (!comp || comp.W !== scene.w || comp.H !== scene.h) { document.body.innerHTML = ""; plates.clear(); init(scene.w, scene.h); }
  await layout(scene);
}

function b64(u8: Uint8Array): string {
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, Array.from(u8.subarray(i, i + CH)));
  return btoa(s);
}

const w = window as unknown as Record<string, unknown>;
w.__cueFrame = frame;
w.__cueLayout = layoutOnly;
w.__cueMeasure = measure;
/** 16-bit RGB(A) of the last frame, base64 little-endian */
w.__cueRead16 = (alpha: boolean, withAlpha: boolean) => {
  const px = comp!.read16(alpha);
  if (withAlpha) return b64(new Uint8Array(px.buffer));
  const rgb = new Uint16Array((px.length / 4) * 3);
  for (let i = 0, j = 0; i < px.length; i += 4) { rgb[j++] = px[i]; rgb[j++] = px[i + 1]; rgb[j++] = px[i + 2]; }
  return b64(new Uint8Array(rgb.buffer));
};
w.__cueRead8 = () => b64(comp!.read8());
w.__cueProfGet = () => prof;
// ── in-page hardware encode (WebCodecs): the presented canvas goes straight to the GPU encoder, only the bitstream leaves
let enc: VideoEncoder | null = null;
let encCfg = { fps: 30, q: 18, kind: "avc" as "avc" | "hevc", gop: 60 };
let encN = 0, encSent = 0;
let encErr: string | null = null;
let encTv = false;
let wakeEncoder:(()=>void)|undefined;
async function encodeCanvas(): Promise<void> {
  while(!encErr&&enc!.encodeQueueSize>3)await new Promise<void>(resolve=>{
    const timeout=setTimeout(()=>{encErr="encoder queue stalled";wakeEncoder?.();},15000);
    wakeEncoder=()=>{clearTimeout(timeout);wakeEncoder=undefined;resolve();};
    enc!.addEventListener("dequeue",wakeEncoder,{once:true});
  });
  if(encErr)throw new Error(encErr);
  const us = 1e6 / encCfg.fps;
  const vf = new VideoFrame(canvas, { timestamp: Math.round(encN * us), duration: Math.round(us), alpha: "discard" });
  const opts: Record<string, unknown> = { keyFrame: encN % encCfg.gop === 0 };
  opts[encCfg.kind] = { quantizer: encCfg.q };
  try{enc!.encode(vf, opts as VideoEncoderEncodeOptions);}finally{vf.close();}
  encN++;
}
// On first use Chromium enumerates platform encoders. Start that query
// alongside shader linking and keep it local to this browser context.
let capability:{key:string;result:Promise<VideoEncoderConfig|null>}|undefined;
function encoderConfig(c:EncoderSettings){
  if(typeof VideoEncoder==="undefined")return Promise.resolve(null);
  const cfg:VideoEncoderConfig={codec:c.codec,width:c.width,height:c.height,framerate:c.fps,
    hardwareAcceleration:"prefer-hardware",bitrateMode:"quantizer",latencyMode:"quality",
    [c.kind]:{format:"annexb"}};
  const key=JSON.stringify(cfg);
  if(capability?.key!==key){
    capability={key,result:VideoEncoder.isConfigSupported(cfg).then(s=>s.supported?cfg:null)};
  }
  return capability.result;
}
w.__cueEncStart = async (c: EncoderSettings) => {
  encCfg = c; encN = 0; encSent = 0; encErr = null;
  const cfg=await encoderConfig(c);
  if(!cfg)return false;
  enc = new VideoEncoder({
    output: (chunk) => {
      if(sink?.readyState!==WebSocket.OPEN){encErr="encoder output socket closed";wakeEncoder?.();return;}
      const b = new Uint8Array(chunk.byteLength); chunk.copyTo(b); sink.send(b); encSent++;
    },
    error: (e) => { encErr = String(e); wakeEncoder?.(); },
  });
  enc.configure(cfg);
  encTv = true;
  return true;
};
w.__cuePrepare=async({width,height,outputWidth,outputHeight,effects,encoder}:{width:number;height:number;outputWidth:number;outputHeight:number;effects:string[];encoder?:EncoderSettings})=>{
  const support=encoder&&encoderConfig(encoder);
  if(!comp||comp.W!==width||comp.H!==height){document.body.innerHTML="";plates.clear();init(width,height);}
  if(canvas.width!==outputWidth||canvas.height!==outputHeight){
    canvas.width=outputWidth;canvas.height=outputHeight;
  }
  await Promise.all([support,comp!.prepare(effects)]);
  const gl=comp!.gl,info=gl.getExtension("WEBGL_debug_renderer_info");
  return String(gl.getParameter(info?.UNMASKED_RENDERER_WEBGL??gl.RENDERER));
};
w.__cueBatch=async(url:string,encode:boolean)=>{
  const {frames,jobs,pre,raw,size}=await (await fetch(url)).json() as {frames:FrameScene[];jobs:DecodeJob[];pre:number;raw:number;size:{width:number;height:number}};
  const decoder=new DecodeBatch(jobs);
  const stats={decode_open:0,layout:0,paint:0,draw:0,submit:0,dom_frames:0,frames:frames.length};
  const t0=performance.now();
  try{
    const first=frames[0];
    if(!comp||comp.W!==first.w||comp.H!==first.h){document.body.innerHTML="";plates.clear();init(first.w,first.h);}
    const c=comp!;
    c.resetTemporal();
    await Promise.all([decoder.open(),...frames.map(loadFonts)]);
    stats.decode_open=performance.now()-t0;
    for(const [i,scene] of frames.entries()){
      const a=performance.now();
      await loadLuts(scene);
      const direct=await prepareDirect(scene,decoder);
      c.direct=direct;
      const b=performance.now();
      let els=new Map<string,HTMLElement>(),bgEls=new Map<string,HTMLElement>();
      if(direct.dom.shots.length){
        const result=await layout(direct.dom);
        els=result.els;bgEls=result.bgEls;
        result.bounds.forEach((v,k)=>direct.bounds.set(k,v));
        await painted();stats.dom_frames++;
      }
      const d=performance.now();
      c.tvRange=encode&&encTv;
      c.render(scene,els,bgEls,direct.bounds);
      const e=performance.now();
      if(i>=pre){
        if(encode)await encodeCanvas();
        else{
          while(sink!.bufferedAmount>8*1024*1024)await new Promise(r=>setTimeout(r,1));
          sink!.send(c.readBytes(raw,size.width,size.height) as Uint8Array<ArrayBuffer>);
        }
      }
      decoder.advance(i);
      c.direct=undefined;
      stats.layout+=b-a;stats.paint+=d-b;stats.draw+=e-d;stats.submit+=performance.now()-e;
    }
    if(c.gl.isContextLost())throw new Error("GPU context lost during export");
    return {...stats,...decoder.stats()};
  }finally{decoder.close();if(comp)comp.direct=undefined;}
};
w.__cueFrameEnc = (scene: FrameScene) => frame(scene, true);
w.__cueEncEnd = async () => {
  encTv = false;
  try{
    if(!encErr)await enc!.flush();
    if(encErr)throw new Error(encErr);
    return encSent;
  }finally{
    if(enc&&enc.state!=="closed")enc.close();
    enc=null;
  }
};
w.__cuePassProf = (on: boolean) => { const r = comp!.passProf; comp!.passProf = on ? {} : null; return r; };
let sink: WebSocket | null = null;
w.__cueSink = (url: string) => new Promise<void>((res, rej) => { sink = new WebSocket(url); w.__sinkWs = sink; sink.binaryType = "arraybuffer"; sink.onopen = () => res(); sink.onerror = () => rej(new Error("sink connect failed")); });
/** push the last frame over the binary sink: 8 = RGBA8, 48 = RGB16LE, 64 = RGBA16LE */
w.__cuePush = (kind: number) => {
  if (kind === 8) { sink!.send(comp!.readBytes() as Uint8Array<ArrayBuffer>); return; }
  const px = comp!.read16(kind === 64);
  if (kind === 64) { sink!.send(px as Uint16Array<ArrayBuffer>); return; }
  const rgb = new Uint16Array((px.length / 4) * 3);
  for (let i = 0, j = 0; i < px.length; i += 4) { rgb[j++] = px[i]; rgb[j++] = px[i + 1]; rgb[j++] = px[i + 2]; }
  sink!.send(rgb);
};
w.__cueReady = true;
