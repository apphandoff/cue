// cue v0.2 — op registry, lookup helpers, $ref binding, key aliasing (camelCase → snake_case), project validation.
import fs from "node:fs";
import { z } from "zod";
import { cameraChannelBlocks, collectIds, findCameraOverlaps, findLaneOverlaps } from "./math.js";
import { itemLane, shotLane } from "./lanes.js";
import { validateEffect } from "./effects.js";
import { flattenPath } from "./path.js";
import {
  ProjectSchema, allShots, childrenOf, formatZodError, walkItems,
  type BoxItem, type Comp, type Easing, type GroupItem, type Item, type Move, type Project, type Shot, type Sound,
} from "./schema.js";
import { assetPath } from "./store.js";
import { parseStyled, palette, checkTokens, type Tokens } from "./tokens.js";

// ───────────────────────────── media oracle (async capabilities ops may need) ─────────────────────────────

export interface Oracle {
  probe(src: string): Promise<{ duration_ms: number; width?: number; height?: number; has_audio: boolean; kind: string }>;
  peak(src: string, trimStartMs?: number, trimEndMs?: number): Promise<{ peak_ms: number; peak_db: number }>;
  track(src: string, region: { x: number; y: number; w: number; h: number }, times: number[], srcSize: { w: number; h: number }): Promise<Array<{ t: number; x: number; y: number; scale: number }>>;
  validateGlsl(glsl: string, controls: Array<{ name: string; type: string }>, maps: string[]): Promise<string | null>;
  icon(name: string): Promise<{ body: string; view_box: [number, number, number, number] }>;
  searchIcons(query: string, sets?: string[], limit?: number): Promise<Array<{ icon: string; set: string; name: string }>>;
  searchSounds(query: string, category?: string, limit?: number): Promise<Array<{ src: string; name: string; category: string; duration_ms: number; tags: string[] }>>;
  renderComp(project: Project, compId: string): Promise<string>;
}

export const nullOracle: Oracle = {
  async probe() { throw new Error("this op needs ffprobe, which is unavailable here"); },
  async peak() { throw new Error("this op needs peak analysis, which is unavailable here"); },
  async track() { throw new Error("this op needs the frame tracker, which is unavailable here"); },
  async validateGlsl() { return null; },
  async icon() { throw new Error("icons are unavailable here"); },
  async searchIcons() { throw new Error("icon search is unavailable here"); },
  async searchSounds() { throw new Error("the sound library is unavailable here"); },
  async renderComp() { throw new Error("comp rendering is unavailable here"); },
};

// ───────────────────────────── registry ─────────────────────────────

export interface OpCtx {
  p: Project;
  modified: Set<string>;
  oracle: Oracle;
  root?: string;
  fresh(prefix: string): string;
  expand?: (ops: unknown[]) => Promise<void>;
  /** extra structured output for this op (returned in results[]) */
  info: Record<string, unknown>;
}
export interface OpDef<S extends z.ZodType = z.ZodType> {
  name: string;
  group: string;
  doc: string;
  schema: S;
  run(ctx: OpCtx, a: z.infer<S>): string | void | Promise<string | void>;
}
export const OPS = new Map<string, OpDef>();
export function defOp<S extends z.ZodType>(d: OpDef<S>): void {
  if (OPS.has(d.name)) throw new Error(`duplicate op ${d.name}`);
  OPS.set(d.name, d as unknown as OpDef);
}

export const refName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "ref names must be identifiers").optional();
export const obj = z.record(z.string(), z.unknown());

export class EditError extends Error {
  constructor(public op_index: number, public op_name: string | undefined, message: string) {
    super(`op[${op_index}]${op_name ? ` (${op_name})` : ""}: ${message}`);
  }
}

// ───────────────────────────── key aliasing ─────────────────────────────

/** Maps whose keys are user data (never re-cased). */
const FREE_KEYS = new Set(["props", "slots", "values", "font_axes", "variation_axes", "open_type_features", "params", "colors", "fonts", "presets", "channels_values", "automation", "tokens", "template", "exposed_dials", "dials"]);
export const snake = (k: string) => (/^[a-z]+[A-Z]/.test(k) && !k.includes(":") ? k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()) : k);
/** Accept camelCase op args (plan spelling: insertAtMs, durationMs, …) as aliases of snake_case. */
export function normalizeKeys(v: unknown, parentKey = ""): unknown {
  if (Array.isArray(v)) return v.map((x) => normalizeKeys(x, parentKey));
  if (!v || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) {
    const nk = FREE_KEYS.has(parentKey) ? k : snake(k);
    out[nk] = FREE_KEYS.has(nk) && val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val).map(([kk, vv]) => [kk, nk === "params" ? normalizeKeys(vv, kk) : vv]))
      : normalizeKeys(val, nk);
  }
  return out;
}

// ───────────────────────────── $ref binding ─────────────────────────────

const isIdKey = (k: string) => k === "id" || k.endsWith("_id") || k.endsWith("_ids") || k === "target" || k === "source" || k === "matte_source" || k === "anchor_lock" || k === "pin_to_range";
export function resolveRefs(value: unknown, refs: Record<string, string>, key = ""): unknown {
  if (typeof value === "string") {
    if (value.startsWith("$") && /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value) && isIdKey(key)) {
      const name = value.slice(1);
      if (!(name in refs)) throw new Error(`unknown ref "${value}" (defined so far: ${Object.keys(refs).map((r) => "$" + r).join(", ") || "none"})`);
      return refs[name];
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, refs, key));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveRefs(v, refs, k);
    return out;
  }
  return value;
}

// ───────────────────────────── lookup ─────────────────────────────

export interface ItemLoc { item: Item; siblings: Item[]; index: number; shot: Shot; parent: Item | null; comp: Comp | null }

export function findItem(project: Project, itemId: string): ItemLoc | null {
  for (const { shot, comp } of allShots(project)) {
    const hit = findIn(shot.items, itemId, shot, null, comp);
    if (hit) return hit;
  }
  return null;
}
function findIn(items: Item[], id: string, shot: Shot, parent: Item | null, comp: Comp | null): ItemLoc | null {
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.id === id) return { item: it, siblings: items, index: i, shot, parent, comp };
    const kids = childrenOf(it);
    if (kids) { const hit = findIn(kids, id, shot, it, comp); if (hit) return hit; }
  }
  return null;
}
export function mustItem(p: Project, id: string): ItemLoc {
  const loc = findItem(p, id);
  if (!loc) throw new Error(`item "${id}" not found`);
  return loc;
}
export function mustType<T extends Item["type"]>(p: Project, id: string, ...types: T[]): ItemLoc & { item: Extract<Item, { type: T }> } {
  const loc = mustItem(p, id);
  if (!types.includes(loc.item.type as T)) throw new Error(`item "${id}" is a ${loc.item.type}, expected ${types.join(" | ")}`);
  return loc as ItemLoc & { item: Extract<Item, { type: T }> };
}
export function findShot(project: Project, shotId: string): Shot {
  for (const { shot } of allShots(project)) if (shot.id === shotId) return shot;
  throw new Error(`shot "${shotId}" not found (have: ${allShots(project).map((x) => x.shot.id).join(", ") || "none"})`);
}
export function shotList(p: Project, shotId: string): Shot[] {
  if (p.shots.some((s) => s.id === shotId)) return p.shots;
  for (const c of p.comps) if (c.shots.some((s) => s.id === shotId)) return c.shots;
  throw new Error(`shot "${shotId}" not found`);
}
export function mustSound(p: Project, id: string): Sound {
  const s = p.sounds.find((x) => x.id === id);
  if (!s) throw new Error(`sound "${id}" not found (have: ${p.sounds.map((x) => x.id).join(", ") || "none"})`);
  return s;
}
export function mustComp(p: Project, id: string): Comp {
  const c = p.comps.find((x) => x.id === id);
  if (!c) throw new Error(`comp "${id}" not found (have: ${p.comps.map((x) => x.id).join(", ") || "none"})`);
  return c;
}

/** Owner of a move/animation id: item, shot or sound. */
export function findMove(p: Project, moveId: string): { moves: Move[]; shot?: Shot; item?: Item; sound?: Sound } {
  for (const { shot } of allShots(p)) {
    if (shot.moves?.some((m) => m.id === moveId)) return { moves: shot.moves, shot };
    let hit: { moves: Move[]; shot?: Shot; item?: Item } | null = null;
    walkItems(shot.items, (it) => { if (!hit && it.moves?.some((m) => m.id === moveId)) hit = { moves: it.moves!, shot, item: it }; });
    if (hit) return hit;
  }
  for (const s of p.sounds) if (s.moves?.some((m) => m.id === moveId)) return { moves: s.moves!, sound: s };
  throw new Error(`animation "${moveId}" not found (camera moves use update_camera_move/remove_camera_move)`);
}

export function freshIdFactory(p: Project): (prefix: string) => string {
  let ids: Set<string> | null = null;
  return (prefix: string) => {
    ids ??= collectIds(p);
    const clean = prefix.replace(/[^A-Za-z0-9_\-.:]/g, "_");
    let n = 1;
    while (ids.has(`${clean}_${n}`)) n++;
    const id = `${clean}_${n}`;
    ids.add(id);
    return id;
  };
}

/** Apply a shallow `set` patch: null deletes a key; forbidden keys throw. */
export function patch<T extends object>(target: T, set: Record<string, unknown>, forbidden: string[]): void {
  const t = target as Record<string, unknown>;
  for (const [k, v] of Object.entries(set)) {
    if (forbidden.includes(k)) throw new Error(`field "${k}" cannot be changed with this op`);
    if (v === null) delete t[k];
    else t[k] = v;
  }
}

/** Deep-merge plain objects (null deletes). */
export function merge(target: Record<string, unknown>, src: Record<string, unknown>): Record<string, unknown> {
  for (const [k, v] of Object.entries(src)) {
    if (v === null) delete target[k];
    else if (v && typeof v === "object" && !Array.isArray(v) && target[k] && typeof target[k] === "object" && !Array.isArray(target[k])) merge(target[k] as Record<string, unknown>, v as Record<string, unknown>);
    else target[k] = v;
  }
  return target;
}

/** Deep clone an item subtree, giving every nested id (items, moves, bindings, effects, fills, shadows) a fresh id. */
export function cloneWithFreshIds(it: Item, fresh: (prefix: string) => string, map: Map<string, string> = new Map()): Item {
  const c = structuredClone(it) as Item;
  const re = (o: { id: string }, prefix: string) => { const n = fresh(prefix); map.set(o.id, n); o.id = n; };
  walkItems([c], (x) => {
    re(x, x.id.replace(/_\d+$/, "") || x.type);
    for (const m of x.moves ?? []) re(m, "anim");
    for (const b of x.bindings ?? []) re(b, "bind");
    for (const e of x.effects ?? []) re(e, "fx");
    for (const f of x.fills ?? []) re(f, "paint");
    for (const s of x.shadows ?? []) re(s, "shadow");
  });
  // rewrite internal references (fx lanes, mattes, follow paths) to the new ids
  walkItems([c], (x) => {
    for (const m of x.moves ?? []) {
      m.prop = m.prop.replace(/:([^:]+)$/, (all, idPart: string) => (map.has(idPart) ? `:${map.get(idPart)}` : all)).replace(/(fill\w+:)([^.]+)(\.\d+)$/, (all, a: string, idPart: string, b: string) => (map.has(idPart) ? a + map.get(idPart) + b : all));
      if (m.path?.follow_item_id && map.has(m.path.follow_item_id)) m.path.follow_item_id = map.get(m.path.follow_item_id);
    }
    for (const b of x.bindings ?? []) { if (b.source_item_id && map.has(b.source_item_id)) b.source_item_id = map.get(b.source_item_id); b.prop = b.prop.replace(/:([^:]+)$/, (all, idPart: string) => (map.has(idPart) ? `:${map.get(idPart)}` : all)); }
    if (x.matte && map.has(x.matte.source_id)) x.matte.source_id = map.get(x.matte.source_id)!;
    if (x.mask?.from_asset_id && map.has(x.mask.from_asset_id)) x.mask.from_asset_id = map.get(x.mask.from_asset_id);
  });
  return c;
}

/** Axis-aligned bounds of items (x,y,w,h; w/h default 0). */
export function boundsOf(items: Item[]): { x: number; y: number; w: number; h: number } {
  const xs = items.map((i) => i.x), ys = items.map((i) => i.y);
  const x2 = items.map((i) => i.x + (i.w ?? 0)), y2 = items.map((i) => i.y + (i.h ?? 0));
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...x2) - x, h: Math.max(...y2) - y };
}

// ───────────────────────────── validation ─────────────────────────────

export function assetRefs(it: Item): string[] {
  const out: string[] = [];
  if (it.type === "video" || it.type === "image") {
    out.push(it.src);
    const f=it.cutout?.interior_fill;
    if(f&&typeof f==="object"&&"src" in f)out.push(f.src);
  }
  if ((it.type === "text" || it.type === "captions") && it.font_url) out.push(it.font_url);
  if (it.type === "text") for (const r of it.styles ?? []) if (r.style.font_url) out.push(r.style.font_url);
  for (const f of it.fills ?? []) if (f.image) out.push(f.image.src);
  return out;
}

import { worldErrors } from './world.js';
export function validateProject(project: Project, root?: string): string[] {
  const errs = worldErrors(project);
  const seen = new Map<string, string>();
  const claim = (id: string, what: string) => { if (seen.has(id)) errs.push(`duplicate id "${id}" (${seen.get(id)} and ${what})`); else seen.set(id, what); };
  const exists = (src: string) => !root || /^https?:\/\//.test(src) || src.startsWith("data:") || fs.existsSync(assetPath(root, src));
  const shotIds = new Set(project.shots.map((s) => s.id));
  const compIds = new Set(project.comps.map((c) => c.id));
  const components = new Map(project.components.map((c) => [c.id, c]));
  for (const c of project.comps) claim(c.id, "comp");
  // comp DAG (no cycles)
  const compDeps = new Map<string, Set<string>>();
  for (const c of project.comps) {
    const deps = new Set<string>();
    for (const s of c.shots) walkItems(s.items, (it) => { if (it.type === "comp") deps.add(it.comp_id); });
    compDeps.set(c.id, deps);
  }
  const visit = (id: string, stack: string[]): void => {
    if (stack.includes(id)) { errs.push(`comp cycle: ${[...stack, id].join(" → ")}`); return; }
    for (const d of compDeps.get(id) ?? []) visit(d, [...stack, id]);
  };
  for (const c of project.comps) visit(c.id, []);
  let instances = 0;
  for (const { shot: s, comp } of allShots(project)) {
    claim(s.id, comp ? `shot in comp "${comp.id}"` : "shot");
    for (const m of s.camera?.moves ?? []) claim(m.id, `camera move in shot "${s.id}"`);
    for (const c of s.camera?.cuts ?? []) claim(c.id, `camera cut in shot "${s.id}"`);
    for (const sc of s.speed_cuts ?? []) claim(sc.id, `speed cut in shot "${s.id}"`);
    errs.push(...findCameraOverlaps(s.camera?.moves ?? [], s.id));
    const itemIdsInShot = new Set<string>();
    walkItems(s.items, (it) => itemIdsInShot.add(it.id));
    for (const m of s.camera?.moves ?? []) for (const al of [m.align, m.align_from]) if (al && !itemIdsInShot.has(al)) errs.push(`camera move "${m.id}": align target "${al}" is not in shot "${s.id}"`);
    void cameraChannelBlocks;
    for (const e of s.effects ?? []) {
      claim(e.id, `effect in shot "${s.id}"`);
      try { validateEffect(e, project.custom_effects); } catch (er) { errs.push((er as Error).message); }
    }
    for (const m of s.moves ?? []) {
      claim(m.id, `animation on shot "${s.id}"`);
      try { if (m.prop.startsWith("camera:")) throw new Error(`shot animation "${m.id}": animate the camera with camera moves (camera:* lanes are for bind_signal)`); shotLane(s, m.prop); } catch (er) { errs.push(`shot "${s.id}": ${(er as Error).message}`); }
    }
    errs.push(...findLaneOverlaps(s.moves, `shot "${s.id}"`));
    for (const b of s.bindings ?? []) {
      claim(b.id, `binding on shot "${s.id}"`);
      try { const r = shotLane(s, b.prop); if (r.kind !== "number") throw new Error(`binding "${b.id}": lane "${b.prop}" is not numeric`); } catch (er) { errs.push(`shot "${s.id}": ${(er as Error).message}`); }
      if (b.source_item_id && !itemIdsInShot.has(b.source_item_id)) errs.push(`binding "${b.id}": source item "${b.source_item_id}" is not in shot "${s.id}"`);
    }
    const inputs=new Map<string,string[]>();
    walkItems(s.items,it=>{
      for(const b of it.bindings??[]){
        const key=it.id+"."+b.prop;
        const links=inputs.get(key)??[];
        links.push(b.source_item_id+"."+b.source_prop);
        inputs.set(key,links);
      }
    });
    const open=new Set<string>();
    function visitLane(key:string){
      if(open.has(key)){errs.push("cyclic property binding "+key);return;}
      const next=inputs.get(key);
      if(!next)return;
      open.add(key);
      next.forEach(visitLane);
      open.delete(key);
      inputs.delete(key);
    }
    for(const key of inputs.keys())visitLane(key);
    walkItems(s.items, (it, parent) => {
      claim(it.id, `${it.type} item in shot "${s.id}"`);
      for (const m of it.moves ?? []) {
        claim(m.id, `animation on "${it.id}"`);
        if (m.prop === "position") { if (m.path?.follow_item_id && !itemIdsInShot.has(m.path.follow_item_id)) errs.push(`animation "${m.id}": follow path "${m.path.follow_item_id}" is not in shot "${s.id}"`); continue; }
        try {
          const lane = itemLane(it, m.prop);
          if (lane.kind === "color" && (m.from_delta !== undefined || m.to_delta !== undefined)) throw new Error(`animation "${m.id}": color lane "${m.prop}" takes absolute from/to colors, not deltas`);
          if (lane.kind === "color" && !m.keys && typeof m.to !== "string") throw new Error(`animation "${m.id}": color lane "${m.prop}" needs "to" as a color`);
          if (lane.kind === "number" && m.keys?.some((k) => typeof k.v !== "number")) throw new Error(`animation "${m.id}": keys on numeric lane "${m.prop}" must be numbers`);
        } catch (er) { errs.push((er as Error).message); }
      }
      errs.push(...findLaneOverlaps(it.moves, `item "${it.id}"`));
      for (const b of it.bindings ?? []) {
        claim(b.id, `binding on "${it.id}"`);
        try { const r = itemLane(it, b.prop); if (r.kind !== "number") throw new Error(`binding "${b.id}": lane "${b.prop}" is not numeric`); } catch (er) { errs.push((er as Error).message); }
        if (b.source_item_id && !itemIdsInShot.has(b.source_item_id)) errs.push(`binding "${b.id}": source item "${b.source_item_id}" is not in shot "${s.id}"`);
      }
      for (const e of it.effects ?? []) { claim(e.id, `effect on "${it.id}"`); try { validateEffect(e, project.custom_effects); } catch (er) { errs.push((er as Error).message); } }
      for (const f of it.fills ?? []) claim(f.id, `fill on "${it.id}"`);
      for (const sh of it.shadows ?? []) claim(sh.id, `shadow on "${it.id}"`);
      if ((it.fills ?? []).filter((f) => f.type === "image").length > 3) errs.push(`item "${it.id}": at most 3 image paints`);
      if (it.matte) { if (!itemIdsInShot.has(it.matte.source_id)) errs.push(`item "${it.id}": matte source "${it.matte.source_id}" is not in shot "${s.id}"`); if (it.matte.source_id === it.id) errs.push(`item "${it.id}": cannot matte itself`); }
      if (it.mask?.from_asset_id && !itemIdsInShot.has(it.mask.from_asset_id)) errs.push(`item "${it.id}": mask asset "${it.mask.from_asset_id}" is not in shot "${s.id}"`);
      if (it.mask?.d) { try { flattenPath(it.mask.d); } catch (er) { errs.push(`item "${it.id}": mask ${(er as Error).message}`); } }
      if (it.type === "path") { try { flattenPath(it.d); } catch (er) { errs.push(`path "${it.id}": ${(er as Error).message}`); } }
      if (it.type === "comp" && !compIds.has(it.comp_id)) errs.push(`comp item "${it.id}": comp "${it.comp_id}" not found`);
      if (it.type === "component" && !components.has(it.component_id)) errs.push(`component item "${it.id}": component "${it.component_id}" not found`);
      if (it.type === "video") {
        it.pieces.forEach((pc, i) => {
          if (pc.src_out_ms !== undefined && pc.src_out_ms <= pc.src_in_ms) errs.push(`video "${it.id}": piece ${i} src_out_ms must be > src_in_ms`);
          if (pc.reversed && pc.src_out_ms === undefined) errs.push(`video "${it.id}": reversed piece ${i} needs src_out_ms`);
          if (pc.src_out_ms === undefined && pc.hold_ms === undefined && i !== it.pieces.length - 1) errs.push(`video "${it.id}": only the last piece may be open-ended (piece ${i} has no src_out_ms)`);
        });
      }
      if (it.type === "text") {
        for (const r of it.styles ?? []) if (r.end > it.content.length || r.start >= r.end) errs.push(`text "${it.id}": style run ${r.start}-${r.end} outside content (length ${it.content.length})`);
      }
      if (it.type === "box" && it.repeat) instances += it.repeat.count * Math.max(1, (it.children ?? []).length) * (1);
      if (it.type === "box" && it.repeat?.layout.path_item_id && !itemIdsInShot.has(it.repeat.layout.path_item_id)) errs.push(`frame "${it.id}": arrange path "${it.repeat.layout.path_item_id}" not found in shot`);
      for (const ae of (it as BoxItem).arrange_effects ?? []) {
        claim(ae.id, `arrange effect on "${it.id}"`);
        if (ae.type === "follow" && ae.target_item_id && !itemIdsInShot.has(ae.target_item_id)) errs.push(`arrange effect "${ae.id}": follow target "${ae.target_item_id}" not in shot`);
      }
      for (const ga of (it as GroupItem).group_anims ?? []) claim(ga.id, `group animation on "${it.id}"`);
      if (parent && parent.type === "box" && (parent as BoxItem).repeat && it.type === "box" && (it as BoxItem).repeat) errs.push(`frame "${it.id}": nested cloners are not allowed`);
      for (const src of assetRefs(it)) if (!exists(src)) errs.push(`item "${it.id}": asset not found: ${src}`);
    });
    if (instances > 5000) errs.push(`shot "${s.id}": ${instances} cloned instances exceed the 5000-per-shot limit`);
    instances = 0;
  }
  for (const s of project.sounds) {
    claim(s.id, "sound");
    for (const m of s.moves ?? []) claim(m.id, `animation on sound "${s.id}"`);
    errs.push(...findLaneOverlaps(s.moves, `sound "${s.id}"`));
    if (s.anchor_shot_id && !shotIds.has(s.anchor_shot_id)) errs.push(`sound "${s.id}": anchor shot "${s.anchor_shot_id}" not on the main timeline`);
    if (s.effects?.compressor?.sidechain_asset_id) {
      const sc = s.effects.compressor.sidechain_asset_id;
      let ok = project.sounds.some((x) => x.id === sc && x.id !== s.id);
      if (!ok) for (const { shot } of allShots(project)) walkItems(shot.items, (it) => { if (it.id === sc && it.type === "video") ok = true; });
      if (!ok) errs.push(`sound "${s.id}": sidechain source "${sc}" must be another sound or a video item`);
    }
    if (!exists(s.src)) errs.push(`sound "${s.id}": asset not found: ${s.src}`);
  }
  for (const m of project.markers) claim(m.id, "marker");
  for (const c of project.components) {
    claim(c.id, "component");
    const ids = new Set<string>();
    walkItems([c.root], (it) => ids.add(it.id));
    for (const pr of c.props) for (const b of pr.bind) if (!ids.has(b.item_id)) errs.push(`component "${c.id}": prop "${pr.name}" binds unknown item "${b.item_id}"`);
  }
  for (const [name, e] of Object.entries(project.easing_presets)) if (typeof e === "object" && !Array.isArray(e) && "preset" in e) errs.push(`easing preset "${name}" cannot reference another preset`);
  return errs;
}

export function checkedParse(draft: unknown, root?: string): Project {
  const t = palette((draft as { tokens?: Tokens }).tokens);
  checkTokens(t);
  try {
    return parseStyled(ProjectSchema, draft, t, resolved => {
      const errs = validateProject(resolved, root);
      if (errs.length) throw new Error(errs.slice(0, 8).join("; ") + (errs.length > 8 ? ` (+${errs.length - 8} more)` : ""));
    });
  } catch (e) { if (e instanceof z.ZodError) throw new Error(formatZodError(e)); throw e; }
}

// ───────────────────────────── shared small helpers for op modules ─────────────────────────────

export const msInt = z.number().int().nonnegative();
export const idArg = z.string().min(1);
export const easingArg = z.unknown().optional() as z.ZodType<Easing | undefined>;

export function itemDefaults(shot: Shot, it: Record<string, unknown>): void {
  it.start_ms ??= 0;
  it.end_ms ??= shot.duration_ms;
  it.x ??= 0;
  it.y ??= 0;
}

/** Percent lengths are relative to the local surface, before projection. */
export const percent=z.string().regex(/^\d*\.?\d+%$/);
export const pixels=(d:string|number,extent:number)=>typeof d==="number"?d:parseFloat(d)*extent/100;
export function surfaceSize(p:Project,parentId?:string){
  const parent=parentId?mustItem(p,parentId).item:undefined;
  return {width:parent?.w??p.stage.width,height:parent?.h??p.stage.height};
}

export function insertItem(ctx: OpCtx, shotId: string, item: Record<string, unknown>, parentId?: string, index?: number): string {
  const shot = findShot(ctx.p, shotId);
  if (typeof item.type !== "string") throw new Error(`item needs a "type"`);
  item.id ??= ctx.fresh(item.type);
  itemDefaults(shot, item);
  let list = shot.items;
  if (parentId) {
    const parent = mustItem(ctx.p, parentId);
    if (parent.shot.id !== shot.id) throw new Error(`parent "${parentId}" is not in shot "${shot.id}"`);
    if (parent.item.type !== "box" && parent.item.type !== "group") throw new Error(`parent "${parentId}" is a ${parent.item.type}; only frames (box) and groups take children`);
    const par = parent.item as BoxItem;
    par.children ??= [];
    list = par.children;
  }
  list.splice(Math.min(index ?? list.length, list.length), 0, item as unknown as Item);
  ctx.modified.add(shot.id);
  return item.id as string;
}

export function touch(ctx: OpCtx, loc: { shot: Shot }): void { ctx.modified.add(loc.shot.id); }
