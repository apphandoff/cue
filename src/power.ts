// cue v0.2 — the superiority flywheel: save_blueprint, reverse_motion, run_script, code_to_layers, extract_brand,
// render_ab and render_stills (region + layers[].px calibration).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import * as esbuild from "esbuild";
import { shotOffsets, soundStart, totalDuration } from "./math.js";
import { applyOps, findShot, EditError } from "./ops.js";
import type { Oracle } from "./ops-core.js";
import { BlueprintSchema, SLOT_TYPES, type Blueprint } from "./ops/power.js";
import { walkItems, type Item, type Project } from "./schema.js";
import { assetPath, cueDir, ensureDir, listHistory, readCheckpoint, parseProject, readProject, snapshot, writeProject } from "./store.js";
import { detectScenes, probe, run } from "./media/ffprobe.js";
import { hear } from "./media/hear.js";
import { kmeansPalette, linearToSrgb, luminance, oklabToSrgb, parseColor, srgbToLinear, srgbToOklab, toHex } from "./color.js";
import { Renderer, stillScene } from "./renderer/browser.js";
import { bundledFontFaceCss, sceneAtShot } from "./renderer/scene.js";
import { lint, measureFrame } from "./renderer/measure.js";
import type { MeasuredNode } from "./renderer/types.js";

// ───────────────────────────── css helpers ─────────────────────────────

/** Any computed CSS color (rgb/hsl/hex/oklch + oklab() and color(srgb|srgb-linear|display-p3 …)) → sRGB RGBA 0..1. */
export function cssToRgba(c: string): [number, number, number, number] {
  const s = c.trim();
  const alpha = (v?: string) => (v === undefined ? 1 : v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v));
  let m = /^oklab\(([^)]+)\)$/i.exec(s);
  if (m) {
    const [body, al] = m[1].split("/");
    const p = body.trim().split(/[\s,]+/).map((v) => (v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v)));
    const [r, g, b] = oklabToSrgb([p[0], p[1], p[2]]);
    return [clamp01(r), clamp01(g), clamp01(b), alpha(al?.trim())];
  }
  m = /^color\((srgb|srgb-linear|display-p3)\s+([^)]+)\)$/i.exec(s);
  if (m) {
    const [body, al] = m[2].split("/");
    let [r, g, b] = body.trim().split(/\s+/).map((v) => (v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v)));
    if (m[1] === "srgb-linear") [r, g, b] = [r, g, b].map(linearToSrgb);
    if (m[1] === "display-p3") {
      const [lr, lg, lb] = [r, g, b].map(srgbToLinear);
      [r, g, b] = [1.2249 * lr - 0.2247 * lg, -0.042 * lr + 1.0419 * lg, -0.0197 * lr - 0.0786 * lg + 1.0979 * lb].map(linearToSrgb);
    }
    return [clamp01(r), clamp01(g), clamp01(b), alpha(al?.trim())];
  }
  return parseColor(s);
}
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** CSS timing function → cue easing (named curve or cubic-bezier tuple). */
export function cssEasing(e: string): string | [number, number, number, number] {
  const s = e.trim();
  const named: Record<string, string> = { ease: "ease-in-out", linear: "linear", "ease-in": "ease-in", "ease-out": "ease-out", "ease-in-out": "ease-in-out", "step-start": "hold", "step-end": "hold" };
  if (named[s]) return named[s];
  const m = /^cubic-bezier\(([^)]+)\)$/.exec(s);
  if (m) { const v = m[1].split(",").map(Number); if (v.length === 4 && v.every(Number.isFinite)) return v as [number, number, number, number]; }
  return /^steps/.test(s) ? "hold" : "ease-in-out";
}

// ───────────────────────────── save_blueprint ─────────────────────────────

export interface SaveBlueprintArgs {
  shot_id: string; slug: string; name?: string; description?: string;
  slots?: Array<{ name: string; type: (typeof SLOT_TYPES)[number]; default?: unknown; doc?: string; bind?: Array<{ item_id: string; field: string }> }>;
  auto_slots?: boolean; scope?: "project" | "user"; overwrite?: boolean;
}

/** Extract a shot (+ its anchored / overlapping sounds, custom effects, components, easing presets, brand) into a typed,
 *  parameterized blueprint JSON. With no slots given (or auto_slots), every text layer, video layer and the duration become slots. */
export function saveBlueprint(root: string, project: Project, a: SaveBlueprintArgs) {
  const shot = findShot(project, a.shot_id);
  const idx = project.shots.indexOf(shot);
  const off = shotOffsets(project)[idx];
  const shotJson = JSON.stringify(shot);
  // sounds: anchored to the shot, or starting inside its window (re-anchored)
  const sounds = project.sounds.filter((s) => s.anchor_shot_id === shot.id || (!s.anchor_shot_id && soundStart(project, s) >= off.start_ms && soundStart(project, s) < off.end_ms)).map((s) => {
    const c = structuredClone(s);
    if (c.anchor_shot_id !== shot.id) { c.anchor_offset_ms = soundStart(project, s) - off.start_ms; c.anchor_shot_id = shot.id; delete (c as { start_ms?: number }).start_ms; }
    return c;
  });
  const used = (id: string) => shotJson.includes(`"${id}"`) || JSON.stringify(sounds).includes(`"${id}"`);
  const custom_effects = project.custom_effects.filter((c) => used(c.id));
  const components = project.components.filter((c) => used(c.id));
  const easing_presets = Object.fromEntries(Object.entries(project.easing_presets).filter(([k]) => used(k)));
  const items = new Map<string, Item>();
  walkItems(shot.items, (it) => items.set(it.id, it));
  let slots = (a.slots ?? []).map((s) => ({ ...s, bind: s.bind ?? [] }));
  if (!slots.length || a.auto_slots) {
    const auto: typeof slots = [{ name: "duration_ms", type: "duration_ms", default: shot.duration_ms, doc: "shot length (all timing scales)", bind: [] }];
    let nt = 0, nv = 0;
    walkItems(shot.items, (it) => {
      if (it.type === "text") auto.push({ name: `text_${++nt}`, type: "text", default: it.content, doc: `text of layer ${it.id}`, bind: [{ item_id: it.id, field: "content" }] });
      if (it.type === "video") auto.push({ name: `footage_${++nv}`, type: "footage", default: it.src, doc: `footage of layer ${it.id}`, bind: [{ item_id: it.id, field: "src" }] });
    });
    if (project.brand) auto.push({ name: "brand", type: "brand", doc: "re-skin with the target project's brand kit", bind: [] });
    const have = new Set(slots.map((s) => s.name));
    slots = [...slots, ...auto.filter((s) => !have.has(s.name))];
  }
  for (const s of slots) for (const b of s.bind) if (!items.has(b.item_id)) throw new Error(`slot "${s.name}" binds layer "${b.item_id}", which is not in shot "${shot.id}"`);
  const bp: Blueprint = BlueprintSchema.parse({
    version: 1, slug: a.slug, name: a.name ?? a.slug, description: a.description, created_at: new Date().toISOString(),
    stage: { width: project.stage.width, height: project.stage.height, fps: project.stage.fps },
    shot: structuredClone(shot), sounds, custom_effects, components, easing_presets, brand: project.brand, slots,
  });
  const dir = a.scope === "user" ? path.join(os.homedir(), ".cue", "blueprints") : path.join(root, "blueprints");
  const file = path.join(ensureDir(dir), `${a.slug}.json`);
  if (fs.existsSync(file) && !a.overwrite) throw new Error(`blueprint "${a.slug}" already exists at ${file} (pass overwrite: true)`);
  fs.writeFileSync(file, JSON.stringify(bp, null, 2) + "\n");
  // copy referenced project assets alongside user-scope blueprints so they resolve in other projects
  return { path: file, slug: bp.slug, duration_ms: shot.duration_ms, slots: bp.slots.map((s) => ({ name: s.name, type: s.type, default: s.default, binds: s.bind.length })), sounds: sounds.length, custom_effects: custom_effects.map((c) => c.id), components: components.map((c) => c.id) };
}

// ───────────────────────────── reverse_motion ─────────────────────────────

/** Inverse reference analysis: cuts + beats/words + per-sample luma/saturation/motion energy + per-scene palettes →
 *  a timing/cut/beat/pacing/palette skeleton plus ready-to-run apply_edits ops and blueprint slot suggestions. */
export async function reverseMotion(root: string, file: string, a: { threshold?: number; sample_fps?: number; palette_k?: number } = {}) {
  const f = assetPath(root, file);
  if (!fs.existsSync(f)) throw new Error(`file not found: ${file}`);
  const info = await probe(f);
  if (info.kind !== "video") throw new Error(`${file} is not a video`);
  const sfps = Math.max(1, Math.min(12, a.sample_fps ?? 6));
  const W = 48, H = Math.max(16, Math.round((48 * (info.height ?? 9)) / (info.width ?? 16)) & ~1);
  const [scenes, heard, raw] = await Promise.all([
    detectScenes(f, a.threshold ?? 0.3),
    info.has_audio ? hear(root, f) : Promise.resolve(null),
    run("ffmpeg", ["-v", "error", "-i", f, "-an", "-vf", `fps=${sfps},scale=${W}:${H}:flags=area,format=rgb24`, "-f", "rawvideo", "pipe:1"]),
  ]);
  const buf = raw.stdout as Buffer;
  const fsz = W * H * 3, n = Math.floor(buf.length / fsz);
  const samples: Array<{ t_ms: number; luma: number; sat: number; motion: number }> = [];
  let prev: Buffer | null = null;
  for (let i = 0; i < n; i++) {
    const fr = buf.subarray(i * fsz, (i + 1) * fsz);
    let L = 0, S = 0, M = 0;
    for (let p = 0; p < fsz; p += 3) {
      const r = fr[p] / 255, g = fr[p + 1] / 255, b = fr[p + 2] / 255;
      L += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      S += Math.max(r, g, b) - Math.min(r, g, b);
      if (prev) M += (Math.abs(fr[p] - prev[p]) + Math.abs(fr[p + 1] - prev[p + 1]) + Math.abs(fr[p + 2] - prev[p + 2])) / 765;
    }
    const px = fsz / 3;
    samples.push({ t_ms: Math.round((i * 1000) / sfps), luma: +(L / px).toFixed(3), sat: +(S / px).toFixed(3), motion: +(prev ? M / px : 0).toFixed(4) });
    prev = fr;
  }
  const beats = heard?.beats_ms ?? [];
  const nearBeat = (t: number) => beats.reduce((best, b) => Math.min(best, Math.abs(b - t)), Infinity);
  const shots = scenes.scenes.map((sc) => {
    const ss = samples.filter((s) => s.t_ms >= sc.start_ms && s.t_ms < sc.end_ms);
    const pix: Array<[number, number, number]> = [];
    for (let i = 0; i < n; i++) {
      const t = (i * 1000) / sfps;
      if (t < sc.start_ms || t >= sc.end_ms) continue;
      const fr = buf.subarray(i * fsz, (i + 1) * fsz);
      for (let p = 0; p < fsz; p += 3 * 7) pix.push([fr[p], fr[p + 1], fr[p + 2]]);
    }
    const avg = (k: "luma" | "sat" | "motion") => (ss.length ? +(ss.reduce((x, s) => x + s[k], 0) / ss.length).toFixed(4) : 0);
    const motion = avg("motion");
    return {
      index: sc.index, start_ms: sc.start_ms, end_ms: sc.end_ms, duration_ms: sc.duration_ms,
      cut_on_beat: sc.index > 0 && beats.length ? nearBeat(sc.start_ms) <= 80 : null,
      luma: avg("luma"), saturation: avg("sat"), motion_energy: motion,
      motion_class: motion > 0.08 ? "fast" : motion > 0.03 ? "moving" : motion > 0.008 ? "drift" : "static",
      palette: kmeansPalette(pix, a.palette_k ?? 5),
    };
  });
  const durs = shots.map((s) => s.duration_ms).sort((x, y) => x - y);
  const iois = beats.slice(1).map((b, i) => b - beats[i]).filter((d) => d > 200 && d < 2000).sort((x, y) => x - y);
  const bpm = iois.length ? Math.round(60000 / iois[Math.floor(iois.length / 2)]) : null;
  const cutsOnBeat = shots.filter((s) => s.cut_on_beat).length;
  const pacing = {
    shot_count: shots.length, mean_shot_ms: Math.round(durs.reduce((x, d) => x + d, 0) / Math.max(1, durs.length)), median_shot_ms: durs[Math.floor(durs.length / 2)] ?? 0,
    min_shot_ms: durs[0] ?? 0, max_shot_ms: durs[durs.length - 1] ?? 0, cuts_per_min: +((Math.max(0, shots.length - 1) / (info.duration_ms / 60000)) || 0).toFixed(1),
    bpm, beats_per_shot: bpm ? +((pacing_mean(durs) / (60000 / bpm)) || 0).toFixed(2) : null,
    cuts_on_beat_ratio: shots.length > 1 && beats.length ? +(cutsOnBeat / (shots.length - 1)).toFixed(2) : null,
    energy_curve: shots.map((s) => s.motion_energy),
  };
  // global palette weighted across the whole reference
  const allPix: Array<[number, number, number]> = [];
  for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 60))) { const fr = buf.subarray(i * fsz, (i + 1) * fsz); for (let p = 0; p < fsz; p += 3 * 5) allPix.push([fr[p], fr[p + 1], fr[p + 2]]); }
  const palette = kmeansPalette(allPix, 6);
  const ops: Record<string, unknown>[] = [];
  shots.forEach((s, i) => {
    const ref = `s${i + 1}`;
    ops.push({ op: "add_shot", ref, duration_ms: Math.max(100, s.duration_ms) });
    const cols = s.palette.slice(0, 3).map((p) => p.hex);
    if (cols.length >= 2) ops.push({ op: "set_background", shot_id: `$${ref}`, background: { mode: "gradient", gradient: { type: "linear", angle: 160, stops: cols.map((c, k) => ({ color: c, position: k / Math.max(1, cols.length - 1) })) } } });
    if (s.motion_class === "fast" || s.motion_class === "moving") ops.push({ op: "add_camera_move", shot_id: `$${ref}`, start_ms: 0, end_ms: Math.max(100, s.duration_ms), mode: s.motion_class === "fast" ? "dollyzoom" : "dolly", to_dolly: s.motion_class === "fast" ? 0.35 : 0.15, ease: "ease-in-out" });
    if (i > 0 && s.cut_on_beat === false && shots[i - 1].motion_class !== "static") ops.push({ op: "set_transition", shot_id: `$${ref}`, transition: { type: "crossfade", duration_ms: Math.min(400, Math.round(s.duration_ms / 4)) } });
  });
  return {
    file, duration_ms: info.duration_ms, width: info.width, height: info.height, has_audio: info.has_audio,
    cuts_ms: scenes.cuts_ms, beats_ms: beats, bpm, words: heard?.words ?? [], pauses: heard?.pauses ?? [], asr: heard?.asr ?? "none",
    palette, pacing, shots, samples,
    suggested: { apply_edits: ops.slice(0, 200), blueprint_slots: [{ name: "duration_ms", type: "duration_ms", default: info.duration_ms }, ...shots.map((s, i) => ({ name: `footage_${i + 1}`, type: "footage", doc: `${s.motion_class} ${s.duration_ms}ms shot` }))] },
  };
}
function pacing_mean(d: number[]) { return d.reduce((x, y) => x + y, 0) / Math.max(1, d.length); }

// ───────────────────────────── run_script ─────────────────────────────

/** Run `async (api) => …` against a draft of the live project. Every api.apply() batch is atomic and immediately visible to
 *  later reads/measures; the whole script commits as ONE undo step (or nothing, if it throws). No op or time ceiling. */
export async function runScript(root: string, a: { code: string; dry_run?: boolean; label?: string; args?: unknown }, oracle: Oracle) {
  let draft = readProject(root);
  const logs: string[] = [];
  let applied = 0;
  const modified = new Set<string>();
  const api = {
    get project(): Project { return draft; },
    args: a.args,
    root,
    async apply(ops: unknown[]) {
      const res = await applyOps(draft, ops, { root, oracle });
      draft = res.project; applied += res.applied;
      for (const s of res.modified_shots) modified.add(s);
      return { refs: res.refs, results: res.results, modified_shots: res.modified_shots };
    },
    find(id: string): Item | undefined { let f: Item | undefined; walkItems(draft.shots.flatMap((s) => s.items), (it) => { if (it.id === id) f = it; }); return f; },
    shot(id: string) { return findShot(draft, id); },
    offsets() { return shotOffsets(draft); },
    duration() { return totalDuration(draft); },
    async measure(shot_id: string, time_ms: number) { return measureFrame(root, draft, shot_id, time_ms); },
    async still(shot_id: string, time_ms: number, output_path?: string) { return renderStills(root, draft, { shot_id, times_ms: [time_ms], output_path }); },
    async probe(src: string) { return probe(assetPath(root, src)); },
    async hear(src: string) { return hear(root, assetPath(root, src)); },
    log(...x: unknown[]) { logs.push(x.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ")); },
  };
  const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (...a: string[]) => (...x: unknown[]) => Promise<unknown>;
  const src = a.code.trim();
  // accept `async (api) => {…}`, `function(api){…}` or a bare body using `api`
  const isFn = /^(async\s+)?(\(\s*[A-Za-z_$][\w$]*\s*\)|[A-Za-z_$][\w$]*)\s*=>/.test(src) || /^(async\s+)?function\b/.test(src);
  const fn = isFn ? new AsyncFunction("api", `return (${src})(api);`) : new AsyncFunction("api", src);
  let value: unknown;
  try { value = await fn(api); } catch (e) {
    throw new Error(`run_script failed (nothing committed): ${e instanceof EditError ? e.message : (e as Error).stack?.split("\n").slice(0, 3).join(" | ") ?? String(e)}`);
  }
  let snap: string | null = null;
  if (applied && !a.dry_run) { snap = snapshot(root, a.label ?? "run_script"); writeProject(root, draft); }
  return { ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value)), applied, modified_shots: [...modified], committed: !!applied && !a.dry_run, snapshot: snap ? path.relative(root, snap) : null, logs };
}

// ───────────────────────────── code_to_layers ─────────────────────────────

let twCompiler: Promise<{ build(c: string[]): string }> | null = null;
async function tailwind(): Promise<{ build(c: string[]): string }> {
  if (!twCompiler) twCompiler = (async () => {
    const { compile } = await import("tailwindcss");
    const { createRequire } = await import("node:module");
    const req = createRequire(import.meta.url);
    const dir = path.dirname(req.resolve("tailwindcss/package.json"));
    const css = `@import "tailwindcss";\n@theme { --font-sans: "Inter", sans-serif; --font-serif: "Fraunces", serif; --font-mono: "JetBrains Mono", monospace; --font-display: "Space Grotesk", sans-serif; }`;
    return compile(css, {
      base: dir,
      loadStylesheet: async (id: string, base: string) => {
        const f = id === "tailwindcss" ? path.join(dir, "index.css") : id.startsWith("tailwindcss/") ? path.join(dir, id.slice(12)) : path.resolve(base, id);
        return { content: fs.readFileSync(f, "utf8"), base: path.dirname(f), path: f };
      },
    } as never);
  })();
  return twCompiler;
}

interface CNode {
  tag: string; rect: { x: number; y: number; w: number; h: number }; st: Record<string, string>; text?: { content: string; runs: Array<{ start: number; end: number; st: Record<string, string> }>; box: { x: number; y: number; w: number; h: number } };
  src?: string; icon?: string; svg?: { view_box: string; paths: Array<{ d: string; fill: string; stroke: string; sw: string; rule: string }> }; kids: CNode[];
}

/** Lay out React/JSX/TSX + Tailwind in real Chromium, then rebuild it from native cue frames / text / shapes / images /
 *  icons / paths at the exact measured positions (text keeps its real line breaks and inline style runs). */
export async function codeToLayers(root: string, project: Project, a: { shot_id: string; code: string; props?: Record<string, unknown>; x?: number; y?: number; w?: number; h?: number; parent_id?: string; start_ms?: number; prefix?: string; dry_run?: boolean }, oracle: Oracle) {
  findShot(project, a.shot_id);
  const W = Math.round(a.w ?? project.stage.width), H = Math.round(a.h ?? project.stage.height);
  let code = a.code.trim();
  if (!/\bexport\s+default\b/.test(code) && !/\bfunction\b|=>/.test(code.split("\n")[0])) code = `export default () => (${code});`;
  else if (!/\bexport\s+default\b/.test(code)) {
    const m = /(?:function|const|let)\s+([A-Z][A-Za-z0-9_]*)/.exec(code);
    if (!m) throw new Error("code_to_layers: export a default component or pass a JSX expression");
    code += `\nexport default ${m[1]};`;
  }
  const js = (await esbuild.transform(code, { loader: "tsx", format: "cjs", jsx: "transform", jsxFactory: "__h", jsxFragment: "__F", target: "es2022" })).code;
  const candidates = [...new Set(a.code.split(/[\s"'`{}<>=;]+/))].filter((c) => c.length > 0 && c.length < 120);
  const css = (await tailwind()).build(candidates);
  const r = await Renderer.get();
  const page = await r.rawPage(W, H);
  try {
    const fontCss = bundledFontFaceCss((f) => r.files.url(f));
    const imgUrl = (src: string) => (/^(https?:|data:)/.test(src) ? src : r.files.url(assetPath(root, src)));
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${fontCss}\n${css}\nhtml,body{margin:0;background:transparent}#root{position:relative;width:${W}px;min-height:${H}px;font-family:Inter,sans-serif}</style></head><body><div id="root"></div></body></html>`;
    await page.setContent(html);
    const tree = await page.evaluate(async ([js, props, rootSize]) => {
      const SVG = new Set(["svg", "path", "circle", "rect", "line", "polyline", "polygon", "ellipse", "g", "defs", "linearGradient", "stop"]);
      const kebab = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Za-z])(\d)/g, "$1-$2").toLowerCase();
      const F = Symbol("frag");
      function h(type: unknown, p: Record<string, unknown> | null, ...ch: unknown[]): unknown {
        p = p ?? {};
        if (type === F) return ch.flat(Infinity);
        if (typeof type === "function") return (type as (x: unknown) => unknown)({ ...p, children: ch.length <= 1 ? ch[0] : ch });
        const tag = String(type);
        const el = SVG.has(tag) ? document.createElementNS("http://www.w3.org/2000/svg", tag) : document.createElement(tag);
        for (const [k, v] of Object.entries(p)) {
          if (v === undefined || v === null || v === false || k === "children" || k === "key" || k.startsWith("on")) continue;
          if (k === "className" || k === "class") el.setAttribute("class", String(v));
          else if (k === "style" && typeof v === "object") { for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) (el as HTMLElement).style.setProperty(sk.startsWith("--") ? sk : kebab(sk), typeof sv === "number" && !/opacity|z-index|font-weight|line-height|flex/.test(kebab(sk)) ? `${sv}px` : String(sv)); }
          else if (k === "htmlFor") el.setAttribute("for", String(v));
          else el.setAttribute(SVG.has(tag) ? (k === "viewBox" ? k : kebab(k)) : k, String(v === true ? "" : v));
        }
        const add = (c: unknown) => { if (c === null || c === undefined || c === false || c === true) return; if (Array.isArray(c)) c.forEach(add); else if (c instanceof Node) el.appendChild(c); else el.appendChild(document.createTextNode(String(c))); };
        ch.forEach(add);
        return el;
      }
      const iconProxy = (set: string) => new Proxy({}, { get: (_t, name: string) => (p: Record<string, unknown>) => { const i = document.createElement("i"); i.setAttribute("data-icon", `${set}:${kebab(name.replace(/Icon$/, ""))}`); const sz = Number(p?.size ?? 24); i.style.cssText = `display:inline-block;width:${sz}px;height:${sz}px;flex:none`; if (p?.className) i.className = String(p.className); if (p?.color) i.style.color = String(p.color); if (p?.strokeWidth) i.setAttribute("data-sw", String(p.strokeWidth)); return i; } });
      const React = { createElement: h, Fragment: F, useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => undefined], useMemo: (f: () => unknown) => f(), useRef: (v: unknown) => ({ current: v }), useEffect: () => undefined, useCallback: (f: unknown) => f };
      const req = (m: string) => {
        if (m === "react" || m === "react/jsx-runtime") return { ...React, default: React };
        if (m === "lucide-react") return iconProxy("lucide");
        if (m.startsWith("@tabler/icons-react")) return iconProxy("tabler");
        if (m.startsWith("@heroicons/react")) return iconProxy("heroicons");
        if (m === "react-icons" || m.startsWith("react-icons/")) return iconProxy(m.split("/")[1] ?? "mdi");
        return new Proxy({}, { get: () => () => document.createElement("span") });
      };
      const mod: { exports: Record<string, unknown> } = { exports: {} };
      new Function("module", "exports", "require", "__h", "__F", "React", js)(mod, mod.exports, req, h, F, React);
      const C = (mod.exports.default ?? mod.exports) as unknown;
      const out = typeof C === "function" ? (C as (p: unknown) => unknown)(props) : C;
      const root = document.getElementById("root")!;
      (Array.isArray(out) ? out : [out]).forEach((n) => n instanceof Node && root.appendChild(n));
      await document.fonts.ready;
      await Promise.all([...document.images].map((im) => (im.complete ? null : new Promise((r) => { im.onload = im.onerror = r; }))));
      const R = root.getBoundingClientRect();
      const rr = (b: DOMRect) => ({ x: b.left - R.left, y: b.top - R.top, w: b.width, h: b.height });
      const KEYS = ["background-color", "background-image", "border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius", "border-top-width", "border-top-color", "border-top-style", "box-shadow", "opacity", "overflow", "color", "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-transform", "padding-left", "padding-right", "padding-top", "padding-bottom", "backdrop-filter", "filter", "display", "visibility", "transform", "text-decoration-line", "object-fit"];
      const sty = (el: Element) => { const cs = getComputedStyle(el); const o: Record<string, string> = {}; for (const k of KEYS) o[k] = cs.getPropertyValue(k); return o; };
      const INLINE = new Set(["SPAN", "STRONG", "EM", "B", "I", "A", "CODE", "SMALL", "MARK", "U", "S", "SUB", "SUP", "BR", "LABEL"]);
      const textLeaf = (el: Element) => el.childNodes.length > 0 && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim()) && [...el.children].every((c) => INLINE.has(c.tagName) && c.children.length === 0 && getComputedStyle(c).display.startsWith("inline") && getComputedStyle(c).backgroundColor === "rgba(0, 0, 0, 0)");
      const onlyInlineText = (el: Element) => el.children.length > 0 && !([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim())) && false;
      void onlyInlineText;
      function textOf(el: Element) {
        // walk text nodes, collapse whitespace like CSS, record per-run style and real line breaks
        let content = "";
        const runs: Array<{ start: number; end: number; st: Record<string, string> }> = [];
        let lastTop: number | null = null;
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        let n: Node | null = walker.currentNode;
        while ((n = walker.nextNode())) {
          if (n.nodeType === 1) { if ((n as Element).tagName === "BR") { content = content.replace(/ $/, "") + "\n"; lastTop = null; } continue; }
          const t = n as Text;
          const raw = t.textContent ?? "";
          const start = content.length;
          for (let i = 0; i < raw.length; i++) {
            let ch = raw[i];
            if (/\s/.test(ch)) { if (content === "" || /[\s]$/.test(content)) continue; ch = " "; }
            const rg = document.createRange(); rg.setStart(t, i); rg.setEnd(t, i + 1);
            const rc = rg.getClientRects()[0];
            if (rc && ch !== " ") {
              if (lastTop !== null && rc.top > lastTop + rc.height * 0.5) content = content.replace(/ $/, "") + "\n";
              lastTop = rc.top;
            }
            content += ch;
          }
          const par = t.parentElement!;
          if (par !== el && content.length > start) runs.push({ start, end: content.length, st: sty(par) });
        }
        return { content: content.replace(/[ ]+$/g, "").replace(/ \n/g, "\n"), runs };
      }
      function walk(el: Element): unknown {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") return null;
        const node: Record<string, unknown> = { tag: el.tagName.toLowerCase(), rect: rr(el.getBoundingClientRect()), st: sty(el), kids: [] };
        if (el.tagName === "IMG") node.src = (el as HTMLImageElement).getAttribute("src");
        if (el.hasAttribute("data-icon")) { node.icon = el.getAttribute("data-icon"); return node; }
        if (el.tagName.toLowerCase() === "svg") {
          const vb = el.getAttribute("viewBox") ?? `0 0 ${(el as SVGSVGElement).getBoundingClientRect().width} ${(el as SVGSVGElement).getBoundingClientRect().height}`;
          const paths: unknown[] = [];
          el.querySelectorAll("path,circle,rect,line,polyline,polygon,ellipse").forEach((p) => {
            const g = p as SVGGeometryElement; const pc = getComputedStyle(p);
            let d = p.getAttribute("d") ?? "";
            const at = (k: string) => Number(p.getAttribute(k) ?? 0);
            if (p.tagName === "circle") { const cx = at("cx"), cy = at("cy"), r = at("r"); d = `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`; }
            if (p.tagName === "ellipse") { const cx = at("cx"), cy = at("cy"), rx = at("rx"), ry = at("ry"); d = `M${cx - rx} ${cy}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0Z`; }
            if (p.tagName === "rect") { const x = at("x"), y = at("y"), w = at("width"), hh = at("height"); d = `M${x} ${y}h${w}v${hh}h${-w}Z`; }
            if (p.tagName === "line") d = `M${at("x1")} ${at("y1")}L${at("x2")} ${at("y2")}`;
            if (p.tagName === "polyline" || p.tagName === "polygon") d = `M${(p.getAttribute("points") ?? "").trim().replace(/\s+/g, " L")}${p.tagName === "polygon" ? "Z" : ""}`;
            void g;
            paths.push({ d, fill: pc.fill, stroke: pc.stroke, sw: pc.strokeWidth, rule: pc.fillRule });
          });
          node.svg = { view_box: vb, paths };
          return node;
        }
        if (textLeaf(el)) {
          const t = textOf(el);
          const pl = parseFloat(cs.paddingLeft), pr = parseFloat(cs.paddingRight), pt = parseFloat(cs.paddingTop), pb = parseFloat(cs.paddingBottom);
          const bw = parseFloat(cs.borderTopWidth) || 0;
          const b = el.getBoundingClientRect();
          node.text = { ...t, box: { x: b.left - R.left + pl + bw, y: b.top - R.top + pt + bw, w: b.width - pl - pr - 2 * bw, h: b.height - pt - pb - 2 * bw } };
          return node;
        }
        for (const c of el.children) { const k = walk(c); if (k) (node.kids as unknown[]).push(k); }
        // stray text next to block children → treat as its own leaf
        return node;
      }
      return [...root.children].map(walk).filter(Boolean);
    }, [js, a.props ?? {}, { W, H }] as const) as CNode[];
    // ─── nodes → ops
    const ops: Record<string, unknown>[] = [];
    const ids: string[] = [];
    const ox = a.x ?? 0, oy = a.y ?? 0;
    const pre = (a.prefix ?? "c2l").replace(/[^A-Za-z0-9_]/g, "_");
    let n = 0;
    const warnings: string[] = [];
    const col = (c: string): string | null => {
      if (!c || c === "transparent" || /rgba\(0, 0, 0, 0\)/.test(c) || c === "none") return null;
      try { const p = cssToRgba(c); return p[3] < 0.004 ? null : toHex(p); } catch { warnings.push(`unsupported color ${c}`); return null; }
    };
    const fam = (f: string) => {
      const first = f.split(",")[0].trim().replace(/^["']|["']$/g, "");
      return /^(ui-sans-serif|system-ui|sans-serif|-apple-system|Segoe UI|Helvetica|Arial)$/i.test(first) ? "Inter" : /^(ui-serif|serif|Georgia|Times)/i.test(first) ? "Fraunces" : /^(ui-monospace|monospace|SFMono|Menlo|Consolas)/i.test(first) ? "JetBrains Mono" : first;
    };
    const linGrad = (bg: string) => {
      const m = /^linear-gradient\((.*)\)$/.exec(bg.trim());
      if (!m) return null;
      const parts = m[1].split(/,(?![^(]*\))/).map((s) => s.trim());
      let angle = 180;
      const dir = parts[0];
      const sides: Record<string, number> = { "to top": 0, "to right": 90, "to bottom": 180, "to left": 270, "to top right": 45, "to right top": 45, "to bottom right": 135, "to right bottom": 135, "to bottom left": 225, "to left bottom": 225, "to top left": 315, "to left top": 315 };
      let stopsP = parts;
      const dd = dir.replace(/\s+in\s+\w+.*$/, "").trim();
      if (/deg$/.test(dd)) { angle = parseFloat(dd); stopsP = parts.slice(1); } else if (dd in sides) { angle = sides[dd]; stopsP = parts.slice(1); } else if (/^in\s/.test(dir)) stopsP = parts.slice(1);
      const stops = stopsP.map((s, i) => { const mm = /^(.*?)(?:\s+(-?[\d.]+)%)?$/.exec(s)!; const c = col(mm[1].trim()); return c ? { color: c, position: Math.min(1, Math.max(0, mm[2] !== undefined ? parseFloat(mm[2]) / 100 : i / Math.max(1, stopsP.length - 1))) } : null; }).filter(Boolean);
      return stops.length >= 2 ? { type: "linear", angle, stops } : null;
    };
    const shadows = (bs: string) => {
      if (!bs || bs === "none") return [];
      return bs.split(/,(?![^(]*\))/).map((s) => {
        const inset = /\binset\b/.test(s);
        const cm = /(rgba?\([^)]*\)|oklch\([^)]*\)|#[0-9a-f]+|color\([^)]*\))/i.exec(s);
        const nums = s.replace(cm?.[0] ?? "", "").replace("inset", "").trim().split(/\s+/).map(parseFloat).filter((v) => !Number.isNaN(v));
        const c = cm ? col(cm[0]) : null;
        if (!c) return null;
        return { type: inset ? "inner" : "drop", x: nums[0] ?? 0, y: nums[1] ?? 0, blur: Math.max(0, nums[2] ?? 0), spread: nums[3] ?? 0, color: c };
      }).filter((x): x is NonNullable<typeof x> => !!x && !(x.blur === 0 && x.spread === 0 && x.x === 0 && x.y === 0));
    };
    const fresh = (kind: string) => `${pre}_${kind}_${++n}`;
    const textCase = (t: string) => (t === "uppercase" ? "upper" : t === "lowercase" ? "lower" : t === "capitalize" ? "title" : undefined);
    const toAsset = async (src: string): Promise<string> => {
      if (!/^(https?:|data:)/.test(src)) return src;
      const dir = ensureDir(path.join(root, "assets", "code"));
      if (src.startsWith("data:")) { const m = /^data:image\/(\w+)[^,]*;base64,(.*)$/.exec(src); if (!m) throw new Error("unsupported data: url"); const f = path.join(dir, `${crypto.createHash("sha1").update(src).digest("hex").slice(0, 12)}.${m[1].replace("svg+xml", "svg")}`); fs.writeFileSync(f, Buffer.from(m[2], "base64")); return path.relative(root, f).replace(/\\/g, "/"); }
      const res = await fetch(src);
      if (!res.ok) throw new Error(`could not download ${src}: ${res.status}`);
      const ext = (/\.(png|jpe?g|webp|gif|svg|avif)(\?|$)/i.exec(src)?.[1] ?? (res.headers.get("content-type")?.split("/")[1] ?? "png")).replace("svg+xml", "svg");
      const f = path.join(dir, `${crypto.createHash("sha1").update(src).digest("hex").slice(0, 12)}.${ext}`);
      fs.writeFileSync(f, Buffer.from(await res.arrayBuffer()));
      return path.relative(root, f).replace(/\\/g, "/");
    };
    const common = (nd: CNode, px: number, py: number, parentId?: string) => {
      const o: Record<string, unknown> = { shot_id: a.shot_id };
      if (parentId) o.parent_id = parentId;
      if (a.start_ms) o.start_ms = a.start_ms;
      void nd; void px; void py;
      return o;
    };
    async function emit(nd: CNode, base: { x: number; y: number }, parentId?: string): Promise<void> {
      const st = nd.st;
      const op = Number(st.opacity || 1);
      const rx = nd.rect.x - base.x, ry = nd.rect.y - base.y;
      const at = parentId ? { x: rx, y: ry } : { x: ox + nd.rect.x, y: oy + nd.rect.y };
      if (nd.icon) {
        const id = fresh("icon"); ids.push(id);
        ops.push({ op: "add_icon", ...common(nd, 0, 0, parentId), id, icon: nd.icon, ...at, w: Math.max(1, nd.rect.w), h: Math.max(1, nd.rect.h), color: col(st.color) ?? "#ffffff", ...(op < 1 ? { opacity: op } : {}) });
        return;
      }
      if (nd.svg) {
        const vb = nd.svg.view_box.split(/[\s,]+/).map(Number) as [number, number, number, number];
        for (const p of nd.svg.paths) {
          if (!p.d) continue;
          const id = fresh("path"); ids.push(id);
          const fill = col(p.fill), stroke = col(p.stroke);
          ops.push({ op: "add_path", ...common(nd, 0, 0, parentId), id, d: p.d, view_box: vb, ...at, w: Math.max(1, nd.rect.w), h: Math.max(1, nd.rect.h), ...(fill ? { fill } : { fill: "transparent" }), ...(stroke ? { stroke_color: stroke, stroke_width: parseFloat(p.sw) || 1 } : {}), ...(p.rule === "evenodd" ? { fill_rule: "evenodd" } : {}) });
        }
        return;
      }
      if (nd.tag === "img" && nd.src) {
        const id = fresh("img"); ids.push(id);
        const fitMap: Record<string, string> = { cover: "cover", contain: "contain", fill: "fill" };
        ops.push({ op: "add_image", ...common(nd, 0, 0, parentId), id, src: await toAsset(nd.src), ...at, w: Math.max(1, nd.rect.w), h: Math.max(1, nd.rect.h), ...(fitMap[st["object-fit"]] ? { fit: fitMap[st["object-fit"]] } : {}), ...(op < 1 ? { opacity: op } : {}) });
        const rad = parseFloat(st["border-top-left-radius"]);
        if (rad > 0) warnings.push(`image ${id}: rounded corners need a frame mask (wrap it in a rounded element)`);
        return;
      }
      const bg = col(st["background-color"]);
      const grad = st["background-image"] && st["background-image"] !== "none" ? linGrad(st["background-image"]) : null;
      if (st["background-image"] && st["background-image"] !== "none" && !grad) warnings.push(`${nd.tag}: background-image "${st["background-image"].slice(0, 60)}" not converted`);
      const bw = parseFloat(st["border-top-width"]) || 0;
      const bc = bw > 0 && st["border-top-style"] !== "none" ? col(st["border-top-color"]) : null;
      const sh = shadows(st["box-shadow"]);
      const clip = st.overflow === "hidden" || st.overflow === "clip";
      const blur = /blur\(([\d.]+)px\)/.exec(st["backdrop-filter"] ?? "");
      const painted = !!(bg || grad || bc || sh.length || clip || blur);
      let myId = parentId, myBase = base;
      if (painted && nd.rect.w > 0 && nd.rect.h > 0) {
        const id = fresh("frame"); ids.push(id);
        const radii = ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"].map((k) => Math.min(parseFloat(st[k]) || 0, Math.min(nd.rect.w, nd.rect.h) / 2));
        const same = radii.every((r) => r === radii[0]);
        ops.push({
          op: "add_frame", ...common(nd, 0, 0, parentId), id, ...at, w: nd.rect.w, h: nd.rect.h,
          ...(bg && !grad ? { fill: bg } : {}), ...(same ? (radii[0] ? { radius: radii[0] } : {}) : { corner_radii: radii }),
          ...(bc ? { border_width: bw, border_color: bc } : {}), ...(clip ? { clip_content: true } : {}), ...(op < 1 ? { opacity: op } : {}),
        });
        if (grad) ops.push({ op: "set_layer_fills", item_id: id, fills: [...(bg ? [{ type: "solid", color: bg }] : []), { type: "gradient", gradient: grad }] });
        for (const s of sh) ops.push({ op: "add_shadow", item_id: id, ...s });
        if (blur) ops.push({ op: "set_layer_effects", item_id: id, backdrop_blur: { radius: parseFloat(blur[1]) } });
        myId = id; myBase = { x: nd.rect.x, y: nd.rect.y };
      }
      if (nd.text) {
        const t = nd.text;
        if (t.content.trim()) {
          const id = fresh("text"); ids.push(id);
          const size = parseFloat(st["font-size"]);
          const lh = st["line-height"] === "normal" ? 1.2 : parseFloat(st["line-height"]) / size;
          const ls = parseFloat(st["letter-spacing"]) || 0;
          const align = ({ start: "left", left: "left", center: "center", right: "right", end: "right", justify: "justify" } as Record<string, string>)[st["text-align"]] ?? "left";
          const tb = t.box;
          const tAt = myId ? { x: tb.x - myBase.x, y: tb.y - myBase.y } : { x: ox + tb.x, y: oy + tb.y };
          const styles = t.runs.map((r) => {
            const s: Record<string, unknown> = {};
            const c = col(r.st.color); if (c && c !== col(st.color)) s.color = c;
            const w = Number(r.st["font-weight"]); if (w !== Number(st["font-weight"])) s.weight = w;
            if (r.st["font-style"] !== st["font-style"]) s.italic = r.st["font-style"] === "italic";
            const f = fam(r.st["font-family"]); if (f !== fam(st["font-family"])) s.family = f;
            const sz = parseFloat(r.st["font-size"]); if (Math.abs(sz - size) > 0.1) s.size = sz;
            const bgc = col(r.st["background-color"]); if (bgc) s.bg = bgc;
            if (/underline/.test(r.st["text-decoration-line"])) s.decoration = "underline";
            if (/line-through/.test(r.st["text-decoration-line"])) s.decoration = "strikethrough";
            const tc = textCase(r.st["text-transform"]); if (tc && tc !== textCase(st["text-transform"])) s.text_case = tc;
            return Object.keys(s).length ? { start: r.start, end: r.end, style: s } : null;
          }).filter(Boolean);
          const tc = textCase(st["text-transform"]);
          ops.push({
            op: "add_text", ...common(nd, 0, 0, myId), id, content: t.content, ...tAt, w: Math.ceil(tb.w + 2), font: fam(st["font-family"]), size, weight: Number(st["font-weight"]),
            ...(st["font-style"] === "italic" ? { italic: true } : {}), line_height: +lh.toFixed(3), ...(ls ? { letter_spacing: ls } : {}), align, color: col(st.color) ?? "#000000",
            ...(tc ? { text_case: tc } : {}), ...(styles.length ? { styles } : {}), ...(op < 1 && !painted ? { opacity: op } : {}),
          });
        }
        return;
      }
      for (const k of nd.kids) await emit(k, myBase, myId);
    }
    for (const nd of tree) await emit(nd, { x: 0, y: 0 }, a.parent_id);
    if (!ops.length) throw new Error("code_to_layers: the component rendered nothing visible");
    if (ops.length > 200) throw new Error(`code_to_layers produced ${ops.length} ops (max 200 per batch): split the component`);
    return { ops, ids, warnings, oracle };
  } finally {
    await page.context().close().catch(() => undefined);
  }
}

// ───────────────────────────── extract_brand ─────────────────────────────

/** Open a URL (or local .html) in Chromium and extract name, color roles (area/text/interactive weighted), font roles,
 *  logo (saved into assets/brand/) and a motion rulebook from the site's own transitions/animations. */
export async function extractBrand(root: string, a: { url: string; save_logo?: boolean }) {
  const r = await Renderer.get();
  const page = await r.rawPage(1440, 900);
  try {
    const url = /^https?:|^file:/.test(a.url) ? a.url : r.files.url(assetPath(root, a.url));
    await page.goto(url, { waitUntil: "load", timeout: 45_000 });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    await page.evaluate(() => document.fonts.ready);
    const data = await page.evaluate(() => {
      const meta = (sel: string) => document.querySelector(sel)?.getAttribute("content") ?? null;
      const bgArea = new Map<string, number>(), textLen = new Map<string, number>(), interactive = new Map<string, number>(), fonts = new Map<string, number>();
      const heading = new Map<string, number>();
      const durations: number[] = [], easings = new Map<string, number>();
      const vw = innerWidth, vh = Math.max(innerHeight, 1);
      const els = [...document.querySelectorAll("body *")].slice(0, 6000) as HTMLElement[];
      const bump = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const htmlBg = getComputedStyle(document.documentElement).backgroundColor;
      bump(bgArea, bodyBg !== "rgba(0, 0, 0, 0)" ? bodyBg : htmlBg !== "rgba(0, 0, 0, 0)" ? htmlBg : "rgb(255, 255, 255)", vw * vh * 0.5);
      for (const el of els) {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
        const b = el.getBoundingClientRect();
        const area = Math.max(0, Math.min(b.right, vw) - Math.max(b.left, 0)) * Math.max(0, Math.min(b.bottom, vh * 3) - Math.max(b.top, 0));
        if (cs.backgroundColor !== "rgba(0, 0, 0, 0)" && area > 0) bump(bgArea, cs.backgroundColor, area);
        const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent!.trim()).join("").length;
        if (own) { bump(textLen, cs.color, own); bump(fonts, cs.fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, ""), own); }
        if (/^H[1-3]$/.test(el.tagName) && own) bump(heading, cs.fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, ""), own * 4);
        if (el.tagName === "A" || el.tagName === "BUTTON" || el.getAttribute("role") === "button") {
          if (cs.backgroundColor !== "rgba(0, 0, 0, 0)") bump(interactive, cs.backgroundColor, 3 + area / 5000);
          bump(interactive, cs.color, 1);
          if (cs.borderTopWidth !== "0px" && cs.borderTopStyle !== "none") bump(interactive, cs.borderTopColor, 1);
        }
        const td = cs.transitionDuration.split(",").map((d) => parseFloat(d) * (d.trim().endsWith("ms") ? 1 : 1000)).filter((d) => d > 0);
        durations.push(...td);
        const ad = cs.animationDuration.split(",").map((d) => parseFloat(d) * (d.trim().endsWith("ms") ? 1 : 1000)).filter((d) => d > 0);
        durations.push(...ad);
        if (td.length || ad.length) for (const e of [...cs.transitionTimingFunction.split(/,(?![^(]*\))/), ...cs.animationTimingFunction.split(/,(?![^(]*\))/)]) bump(easings, e.trim(), 1);
      }
      // root custom properties that hold colors
      const vars: Record<string, string> = {};
      const rs = getComputedStyle(document.documentElement);
      for (const sh of [...document.styleSheets]) { let rules: CSSRuleList | null = null; try { rules = sh.cssRules; } catch { continue; } for (const r of [...rules]) { if (r instanceof CSSStyleRule && /^(:root|html)$/.test(r.selectorText)) for (const p of [...r.style]) if (p.startsWith("--")) { const v = rs.getPropertyValue(p).trim(); if (/^(#|rgb|hsl|oklch|oklab|color\()/.test(v)) vars[p] = v; } } }
      // logo candidates
      const cands = [...document.querySelectorAll("header img, header svg, nav img, nav svg, a[href='/'] img, a[href='/'] svg, [class*=logo] img, [class*=logo] svg, img[alt*=logo i], svg[aria-label*=logo i], [id*=logo] svg, [id*=logo] img")] as Element[];
      const logo = cands.map((e) => ({ e, b: e.getBoundingClientRect() })).filter(({ b }) => b.width >= 16 && b.height >= 12 && b.top < 300).sort((x, y) => x.b.top - y.b.top || x.b.left - y.b.left)[0];
      let logoSel: string | null = null;
      if (logo) { logo.e.setAttribute("data-cue-logo", "1"); logoSel = "[data-cue-logo]"; }
      const svgLogo = logo && logo.e.tagName.toLowerCase() === "svg" ? (() => { const c = logo.e.cloneNode(true) as SVGElement; c.setAttribute("xmlns", "http://www.w3.org/2000/svg"); const fill = getComputedStyle(logo.e).color; c.innerHTML = c.innerHTML.replace(/currentColor/g, fill); if (!c.getAttribute("fill") && !c.innerHTML.includes("fill=")) c.setAttribute("fill", fill); return c.outerHTML; })() : null;
      const ent = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]);
      return {
        title: document.title, site_name: meta('meta[property="og:site_name"]'), theme_color: meta('meta[name="theme-color"]'), og_image: meta('meta[property="og:image"]'),
        bg: ent(bgArea).slice(0, 12), text: ent(textLen).slice(0, 12), interactive: ent(interactive).slice(0, 12), fonts: ent(fonts).slice(0, 8), heading: ent(heading).slice(0, 4),
        durations: durations.sort((x, y) => x - y), easings: ent(easings).slice(0, 5), vars, logoSel, svgLogo, logoImg: logo && logo.e.tagName === "IMG" ? (logo.e as HTMLImageElement).currentSrc : null,
      };
    });
    const shot = await page.screenshot({ type: "png" });
    const { data: px, info } = await sharp(shot).resize(180).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const pix: Array<[number, number, number]> = [];
    for (let i = 0; i < px.length; i += 3 * 3) pix.push([px[i], px[i + 1], px[i + 2]]);
    void info;
    const palette = kmeansPalette(pix, 6);
    const hex = (c: string) => { try { const p = cssToRgba(c); return p[3] < 0.05 ? null : toHex([p[0], p[1], p[2], 1]); } catch { return null; } };
    const chroma = (h: string) => { const [, a2, b2] = srgbToOklab(parseColor(h)); return Math.hypot(a2, b2); };
    const distinct = (a1: string, b1: string) => { const p = srgbToOklab(parseColor(a1)), q = srgbToOklab(parseColor(b1)); return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) > 0.08; };
    const background = hex(data.bg[0]?.[0] ?? "#ffffff") ?? "#ffffff";
    const text = data.text.map(([c]) => hex(c)).find((c) => c && distinct(c, background)) ?? (luminance(background) > 0.4 ? "#111111" : "#ffffff");
    const colorful = [...data.interactive.map(([c]) => hex(c)), ...(data.theme_color ? [hex(data.theme_color)] : []), ...Object.values(data.vars).map(hex), ...data.bg.map(([c]) => hex(c)), ...palette.map((p) => p.hex)]
      .filter((c): c is string => !!c && chroma(c) > 0.05 && distinct(c, background) && distinct(c, text));
    const primary = colorful[0] ?? text;
    const accent = colorful.find((c) => distinct(c, primary)) ?? primary;
    const surface = data.bg.map(([c]) => hex(c)).find((c) => c && c !== background && chroma(c) < 0.05 && distinct(c, background) && distinct(c, text)) ?? undefined;
    const muted = data.text.map(([c]) => hex(c)).find((c) => c && c !== text && distinct(c, background) && chroma(c) < 0.06) ?? undefined;
    const bodyFont = data.fonts[0]?.[0] ?? "Inter";
    const headingFont = data.heading[0]?.[0] ?? bodyFont;
    const ds = data.durations;
    const med = ds.length ? ds[Math.floor(ds.length / 2)] : 300;
    const easing = cssEasing(data.easings[0]?.[0] ?? "ease");
    let logo: string | undefined;
    if (a.save_logo !== false && (data.svgLogo || data.logoSel)) {
      const dir = ensureDir(path.join(root, "assets", "brand"));
      if (data.svgLogo) { fs.writeFileSync(path.join(dir, "logo.svg"), data.svgLogo); logo = "assets/brand/logo.svg"; }
      else { const el = await page.$(data.logoSel!); if (el) { await el.screenshot({ path: path.join(dir, "logo.png"), omitBackground: true }); logo = "assets/brand/logo.png"; } }
    }
    const name = (data.site_name ?? data.title.split(/[|\-–—:·]/)[0]).trim() || new URL(page.url()).hostname;
    const colors: Record<string, string> = { background, text, primary, accent, ...(surface ? { surface } : {}), ...(muted ? { muted } : {}) };
    const motion = { easing, duration_ms: Math.round(Math.max(120, Math.min(1200, med))), stagger_ms: Math.round(Math.max(30, Math.min(160, med / 5))), energy: med < 220 ? "snappy" : med < 450 ? "balanced" : "calm" };
    return {
      brand: { name, colors, fonts: { heading: headingFont, body: bodyFont }, ...(logo ? { logo } : {}), source_url: /^https?:/.test(a.url) ? page.url() : a.url, motion },
      evidence: { palette, css_vars: data.vars, top_backgrounds: data.bg.slice(0, 5), top_text: data.text.slice(0, 5), interactive: data.interactive.slice(0, 5), fonts: data.fonts, transitions_ms: { count: ds.length, median: med }, easings: data.easings },
    };
  } finally {
    await page.context().close().catch(() => undefined);
  }
}

// ───────────────────────────── render_stills / render_ab ─────────────────────────────

export interface StillsArgs { shot_id: string; times_ms: number[]; region?: { x: number; y: number; w: number; h: number }; layers?: string[]; output_path?: string }

/** Render one or more full-res PNGs of a shot; optional region crop; returns every (or the requested) layer's measured
 *  pixel box in OUTPUT-image pixels (layers[].px, clipped to the region) plus the layout lint at each time. */
export async function renderStills(root: string, project: Project, a: StillsArgs) {
  const shot = findShot(project, a.shot_id);
  const r = await Renderer.get();
  const out: Array<Record<string, unknown>> = [];
  for (const [k, t0] of a.times_ms.entries()) {
    const t = Math.max(0, Math.min(t0, shot.duration_ms - 1));
    const scene = await stillScene(r, root, project, (sc) => sceneAtShot(sc, shot, t));
    const png = await r.renderPng(scene);
    const nodes: MeasuredNode[] = await (await r.stage(scene.w, scene.h)).measure();
    const reg = a.region ?? { x: 0, y: 0, w: project.stage.width, h: project.stage.height };
    const left = Math.max(0, Math.round(reg.x)), top = Math.max(0, Math.round(reg.y));
    const w = Math.min(project.stage.width - left, Math.round(reg.w)), h = Math.min(project.stage.height - top, Math.round(reg.h));
    if (w <= 0 || h <= 0) throw new Error(`region ${JSON.stringify(reg)} is outside the frame`);
    const multi = a.times_ms.length > 1;
    const file = a.output_path ? path.resolve(root, multi ? a.output_path.replace(/(\.png)?$/i, `_${t}ms.png`) : a.output_path) : path.join(ensureDir(cueDir(root, "renders")), `${a.shot_id}_${t}ms${a.region ? "_region" : ""}.png`);
    ensureDir(path.dirname(file));
    await sharp(png).extract({ left, top, width: w, height: h }).png().toFile(file);
    const want = a.layers?.length ? new Set(a.layers) : null;
    const layers = nodes.filter((n) => !want || want.has(n.id)).map((n) => {
      const x0 = Math.max(n.rect.x, left), y0 = Math.max(n.rect.y, top), x1 = Math.min(n.rect.x + n.rect.w, left + w), y1 = Math.min(n.rect.y + n.rect.h, top + h);
      const vis = x1 > x0 && y1 > y0;
      return { id: n.id, type: n.type, stage_rect: { x: Math.round(n.rect.x), y: Math.round(n.rect.y), w: Math.round(n.rect.w), h: Math.round(n.rect.h) }, px: vis ? { x: Math.round(x0 - left), y: Math.round(y0 - top), w: Math.round(x1 - x0), h: Math.round(y1 - y0) } : null, visible_fraction: vis ? +(((x1 - x0) * (y1 - y0)) / Math.max(1, n.rect.w * n.rect.h)).toFixed(3) : 0 };
    });
    if (want) for (const id of want) if (!layers.some((l) => l.id === id)) layers.push({ id, type: "missing", stage_rect: { x: 0, y: 0, w: 0, h: 0 }, px: null, visible_fraction: 0 });
    out.push({ path: file, time_ms: t, width: w, height: h, region: a.region ? { x: left, y: top, w, h } : null, layers, warnings: lint(nodes, project.stage, a.shot_id, t) });
    void k;
  }
  return out.length === 1 ? { ...out[0], shot_id: a.shot_id } : { shot_id: a.shot_id, stills: out };
}

/** Before/after comparison: render A (a history snapshot — default the one before the last edit — or another time) and B
 *  (the current project) side by side with a difference heat map; returns changed-pixel stats and the changed bbox. */
export async function renderAb(root: string, project: Project, a: { shot_id: string; time_ms: number; checkpoint_a?:string; checkpoint_b?:string; before?: string; before_time_ms?: number; steps_back?: number; output_path?: string }) {
  if(a.checkpoint_b)project=readCheckpoint(root,a.checkpoint_b);
  let before: Project = project;
  let beforeLabel = "current";
  if(a.checkpoint_a){
    if(a.before||a.steps_back)throw new Error("select one source for A");
    before=readCheckpoint(root,a.checkpoint_a);
    beforeLabel=a.checkpoint_a;
  } else if (a.before || a.before_time_ms === undefined) {
    let file = a.before ? path.resolve(root, a.before) : null;
    if (!file) { const h = listHistory(root); const k = a.steps_back ?? 1; if (h.length < k) throw new Error(`render_ab: only ${h.length} snapshot(s) in .cue/history/ (pass before or before_time_ms)`); file = h[h.length - k]; }
    before = parseProject(JSON.parse(fs.readFileSync(file, "utf8")));
    beforeLabel = path.basename(file).replace(/\.json$/, "");
  }
  const r = await Renderer.get();
  const render = async (p: Project, t: number) => {
    const s = p.shots.find((x) => x.id === a.shot_id);
    if (!s) throw new Error(`shot "${a.shot_id}" not in ${p === project ? "current project" : "the before snapshot"}`);
    const tt = Math.max(0, Math.min(t, s.duration_ms - 1));
    return r.renderPng(await stillScene(r, root, p, (sc) => sceneAtShot(sc, s, tt)));
  };
  if(before.stage.width!==project.stage.width||before.stage.height!==project.stage.height)throw new Error("render_ab requires checkpoints with equal dimensions");
  const A = await render(before, a.before_time_ms ?? a.time_ms), B = await render(project, a.time_ms);
  const W = project.stage.width, H = project.stage.height;
  const ra = await sharp(A).removeAlpha().raw().toBuffer(), rb = await sharp(B).removeAlpha().raw().toBuffer();
  const heat = Buffer.alloc(W * H * 3);
  let changed = 0, sum = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let i = 0, p = 0; i < ra.length; i += 3, p++) {
    const d = (Math.abs(ra[i] - rb[i]) + Math.abs(ra[i + 1] - rb[i + 1]) + Math.abs(ra[i + 2] - rb[i + 2])) / 3;
    sum += d;
    const g = Math.round((rb[i] * 0.2126 + rb[i + 1] * 0.7152 + rb[i + 2] * 0.0722) * 0.25);
    if (d > 6) { changed++; const x = p % W, y = (p / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; heat[i] = Math.min(255, 80 + d * 3); heat[i + 1] = Math.min(255, d); heat[i + 2] = g; }
    else { heat[i] = g; heat[i + 1] = g; heat[i + 2] = g; }
  }
  const tw = Math.round(W / 2), th = Math.round(H / 2);
  const tile = async (b: Buffer, raw = false) => (raw ? sharp(b, { raw: { width: W, height: H, channels: 3 } }) : sharp(b)).resize(tw, th).png().toBuffer();
  const label = (s: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${tw}" height="56"><rect width="${tw}" height="56" fill="#101218"/><text x="16" y="38" font-family="Inter, DejaVu Sans, sans-serif" font-size="26" font-weight="700" fill="#fff">${s.replace(/[&<>]/g, "")}</text></svg>`);
  const out = a.output_path ? path.resolve(root, a.output_path) : path.join(ensureDir(cueDir(root, "renders")), `ab_${a.shot_id}_${a.time_ms}ms.png`);
  ensureDir(path.dirname(out));
  await sharp({ create: { width: tw * 3 + 32, height: th + 56, channels: 3, background: "#101218" } }).composite([
    { input: label(`A · ${beforeLabel.slice(0, 40)}`), left: 0, top: 0 }, { input: await tile(A), left: 0, top: 56 },
    { input: label("B · "+(a.checkpoint_b??"current")), left: tw + 16, top: 0 }, { input: await tile(B), left: tw + 16, top: 56 },
    { input: label(`diff · ${((changed / (W * H)) * 100).toFixed(2)}% changed`), left: 2 * tw + 32, top: 0 }, { input: await tile(heat, true), left: 2 * tw + 32, top: 56 },
  ]).png().toFile(out);
  return { path: out, shot_id: a.shot_id, time_ms: a.time_ms, before: beforeLabel, after:a.checkpoint_b??"current", changed_fraction: +(changed / (W * H)).toFixed(5), mean_abs_diff: +(sum / (W * H)).toFixed(3), changed_bbox: x1 >= 0 ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null, identical: changed === 0 };
}

