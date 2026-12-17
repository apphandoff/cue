// cue v0.2 — §3.3 universal layer ops, §3.5 shapes/paths/icons, §3.6 images, paints, shadows, layer FX, crop, masks, mattes.
import { z } from "zod";
import { numLane } from "../math.js";
import { parseColor, toHex } from "../color.js";
import { flattenPath, pathBounds, transformPath } from "../path.js";
import { ColorGradeSchema } from "../effects.js";
import {
  BLEND_MODES, LayerFxSchema, MaskSchema, PaintSchema, ShadowSchema, StrokeSchema, childrenOf, walkItems,
  type BoxItem, type Item, type Paint, type Shadow, type Shot, type VideoItem,
} from "../schema.js";
import {
  defOp, findShot, mustItem, mustType, idArg, msInt, refName, obj, insertItem, cloneWithFreshIds, boundsOf, patch, type ItemLoc, type OpCtx,
} from "../ops-core.js";
import { sliceItem } from "./time.js";
import { parseStyled, palette } from "../tokens.js";

const pivotPreset = z.enum(["center", "top-left", "top-right", "bottom-left", "bottom-right", "top", "bottom", "left", "right"]);
const anchorArg = pivotPreset;
const ids = z.array(idArg).min(1);
const timing = { start_ms: msInt.optional(), end_ms: msInt.optional(), in_ms: msInt.optional(), duration_ms: z.number().int().positive().optional() };
const placement = { x: z.number().optional(), y: z.number().optional(), z: z.number().optional(), w: z.number().positive().optional(), h: z.number().positive().optional(), position: z.strictObject({ x: z.number(), y: z.number(), z: z.number().optional() }).optional() };

/** Resolve start/end from start_ms/end_ms | in_ms/duration_ms (defaults: whole shot). */
export function timeOf(shot: Shot, a: { start_ms?: number; end_ms?: number; in_ms?: number; duration_ms?: number }): { start_ms: number; end_ms: number } {
  const start = a.start_ms ?? a.in_ms ?? 0;
  const end = a.end_ms ?? (a.duration_ms !== undefined ? start + a.duration_ms : shot.duration_ms);
  if (end <= start) throw new Error(`layer timing: end (${end}) must be > start (${start})`);
  return { start_ms: start, end_ms: end };
}
export function placeOf(a: { x?: number; y?: number; z?: number; w?: number; h?: number; position?: { x: number; y: number; z?: number } }): Record<string, number> {
  const o: Record<string, number> = {};
  const x = a.position?.x ?? a.x, y = a.position?.y ?? a.y, zz = a.position?.z ?? a.z;
  o.x = x ?? 0; o.y = y ?? 0;
  if (zz !== undefined) o.z = zz;
  if (a.w !== undefined) o.w = a.w;
  if (a.h !== undefined) o.h = a.h;
  return o;
}
const strip = (o: Record<string, unknown>) => { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; return o; };

function anchorPoint(b: { x: number; y: number; w: number; h: number }, anchor: string): [number, number] {
  const fx = anchor.includes("left") ? 0 : anchor.includes("right") ? 1 : 0.5;
  const fy = anchor.includes("top") ? 0 : anchor.includes("bottom") ? 1 : 0.5;
  return [b.x + b.w * fx, b.y + b.h * fy];
}

// ───────────── generic ─────────────

defOp({
  name: "add_item", group: "layers", doc: "Add any raw item (power op; prefer the typed add_* ops). Times default to the whole shot.",
  schema: z.strictObject({ ref: refName, shot_id: idArg, parent_id: z.string().optional(), index: z.number().int().nonnegative().optional(), item: obj }),
  run(ctx, a) { return insertItem(ctx, a.shot_id, structuredClone(a.item), a.parent_id, a.index); },
});
defOp({
  name: "update_item", group: "layers", doc: "Patch raw item fields (null deletes). id/type/children are protected.",
  schema: z.strictObject({ item_id: idArg, set: obj }),
  run(ctx, a) { const l = mustItem(ctx.p, a.item_id); patch(l.item, a.set, ["id", "type", "children"]); ctx.modified.add(l.shot.id); },
});

// ───────────── §3.3 ─────────────

defOp({
  name: "update_asset", group: "layers", doc: "Transform & state of any layer: position{x,y,z}, rotation_deg (number or {x,y,z}), scale (number or {x,y}), opacity, hidden, locked, pinned, name, flip_x/y, pivot (preset or {x,y} in -1..1), stacking flat|3d, blend_mode (18), size w/h, skew.",
  schema: z.strictObject({
    item_id: idArg, ...placement,
    rotation_deg: z.union([z.number(), z.strictObject({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() })]).optional(),
    scale: z.union([z.number(), z.strictObject({ x: z.number(), y: z.number() })]).optional(),
    skew_x_deg: z.number().optional(), skew_y_deg: z.number().optional(),
    opacity: z.number().min(0).max(1).optional(), hidden: z.boolean().optional(), locked: z.boolean().optional(), pinned: z.boolean().optional(),
    name: z.string().optional(), flip_x: z.boolean().optional(), flip_y: z.boolean().optional(),
    pivot: z.union([pivotPreset, z.strictObject({ x: z.number().min(-1).max(1), y: z.number().min(-1).max(1) })]).optional(),
    stacking: z.enum(["flat", "3d"]).optional(), blend_mode: z.enum(BLEND_MODES).optional(),
  }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    const it = l.item;
    if (it.locked && a.locked !== false) throw new Error(`layer "${it.id}" is locked (pass locked: false to unlock)`);
    const x = a.position?.x ?? a.x, y = a.position?.y ?? a.y, zz = a.position?.z ?? a.z;
    if (x !== undefined) it.x = x;
    if (y !== undefined) it.y = y;
    if (zz !== undefined) it.z = zz;
    if (a.w !== undefined) it.w = a.w;
    if (a.h !== undefined) it.h = a.h;
    if (typeof a.rotation_deg === "number") it.rotation_deg = a.rotation_deg;
    else if (a.rotation_deg) { if (a.rotation_deg.x !== undefined) it.rotation_x_deg = a.rotation_deg.x; if (a.rotation_deg.y !== undefined) it.rotation_y_deg = a.rotation_deg.y; if (a.rotation_deg.z !== undefined) it.rotation_deg = a.rotation_deg.z; }
    if (typeof a.scale === "number") { it.scale_x = a.scale; it.scale_y = a.scale; } else if (a.scale) { it.scale_x = a.scale.x; it.scale_y = a.scale.y; }
    for (const k of ["skew_x_deg", "skew_y_deg", "opacity", "hidden", "locked", "pinned", "name", "flip_x", "flip_y", "stacking", "blend_mode"] as const) if (a[k] !== undefined) (it as Record<string, unknown>)[k] = a[k];
    if (a.pivot !== undefined) it.pivot = typeof a.pivot === "string" ? a.pivot : [(a.pivot.x + 1) / 2, (a.pivot.y + 1) / 2];
    ctx.modified.add(l.shot.id);
  },
});

function stretchTimes(it: Item, s0: number, e0: number, s1: number, e1: number): void {
  const k = (e1 - s1) / (e0 - s0);
  const f = (t: number) => Math.round(s1 + (t - s0) * k);
  for (const m of it.moves ?? []) { m.start_ms = f(m.start_ms); m.end_ms = Math.max(m.start_ms + (m.ease === "hold" ? 0 : 1), f(m.end_ms)); if (m.keys) { m.keys = m.keys.map((kk) => ({ ...kk, t: f(kk.t) })); m.keys[0].t = m.start_ms; m.keys[m.keys.length - 1].t = m.end_ms; } }
  if (it.type === "captions") for (const w of it.words) { w.start_ms = f(w.start_ms); w.end_ms = Math.max(w.start_ms + 1, f(w.end_ms)); }
  for (const c of childrenOf(it) ?? []) { const cs = f(c.start_ms), ce = Math.max(cs + 1, f(c.end_ms)); stretchTimes(c, c.start_ms, c.end_ms, cs, ce); c.start_ms = cs; c.end_ms = ce; }
}

defOp({
  name: "set_asset_timing", group: "layers", doc: "Set a layer's in/out (ms, shot-local). stretch: true rescales its animations (and group children) to the new span; otherwise animations keep absolute times (shift: true moves them with the in point).",
  schema: z.strictObject({ item_id: idArg, in_ms: msInt.optional(), out_ms: msInt.optional(), start_ms: msInt.optional(), end_ms: msInt.optional(), stretch: z.boolean().optional(), shift: z.boolean().optional() }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    const it = l.item;
    const s1 = a.in_ms ?? a.start_ms ?? it.start_ms, e1 = a.out_ms ?? a.end_ms ?? it.end_ms;
    if (e1 <= s1) throw new Error(`out (${e1}) must be > in (${s1})`);
    if (a.stretch) stretchTimes(it, it.start_ms, it.end_ms, s1, e1);
    else if (a.shift) { const d = s1 - it.start_ms; stretchTimes(it, it.start_ms, it.end_ms, it.start_ms + d, it.end_ms + d); }
    it.start_ms = s1; it.end_ms = e1;
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "restack_layer", group: "layers", doc: "Move a layer forward|backward|front|back in its stack. at_ms restacks only from that time on (the layer is split there).",
  schema: z.strictObject({ ref: refName, item_id: idArg, direction: z.enum(["forward", "backward", "front", "back"]), at_ms: msInt.optional() }),
  run(ctx, a) {
    let l = mustItem(ctx.p, a.item_id);
    if (a.at_ms !== undefined && a.at_ms > l.item.start_ms && a.at_ms < l.item.end_ms) {
      const [h, t] = sliceItem(l.item, a.at_ms, 0, ctx.fresh);
      l.siblings.splice(l.index, 1, h!, t!);
      l = mustItem(ctx.p, t!.id);
    }
    const list = l.siblings;
    list.splice(l.index, 1);
    const to = a.direction === "front" ? list.length : a.direction === "back" ? 0 : a.direction === "forward" ? Math.min(list.length, l.index + 1) : Math.max(0, l.index - 1);
    list.splice(to, 0, l.item);
    ctx.modified.add(l.shot.id);
    return l.item.id;
  },
});

defOp({
  name: "set_layer_order", group: "layers", doc: "Set the full back-to-front order of a shot's top-level layers (or a frame/group's children with parent_id).",
  schema: z.strictObject({ shot_id: z.string().optional(), parent_id: z.string().optional(), item_ids: ids }),
  run(ctx, a) {
    let list: Item[];
    let shotId: string;
    if (a.parent_id) { const p = mustItem(ctx.p, a.parent_id); list = childrenOf(p.item) ?? []; shotId = p.shot.id; }
    else { const s = findShot(ctx.p, a.shot_id ?? mustItem(ctx.p, a.item_ids[0]).shot.id); list = s.items; shotId = s.id; }
    const have = list.map((i) => i.id);
    if ([...a.item_ids].sort().join(",") !== [...have].sort().join(",")) throw new Error(`item_ids must be a permutation of: ${have.join(", ")}`);
    const by = new Map(list.map((i) => [i.id, i]));
    list.splice(0, list.length, ...a.item_ids.map((id) => by.get(id)!));
    ctx.modified.add(shotId);
  },
});

defOp({
  name: "align_to_plane", group: "layers", doc: "Put layers on the same 3D plane as an anchor layer at a time (matches z, rotation_x_deg, rotation_y_deg, incl. animation).",
  schema: z.strictObject({ anchor_item_id: idArg, item_ids: ids, at_ms: msInt.optional() }),
  run(ctx, a) {
    const anc = mustItem(ctx.p, a.anchor_item_id);
    const t = a.at_ms ?? anc.item.start_ms;
    for (const id of a.item_ids) {
      const l = mustItem(ctx.p, id);
      for (const lane of ["z", "rotation_x_deg", "rotation_y_deg"] as const) {
        const target = numLane(anc.item, lane, t);
        const cur = numLane(l.item, lane, t);
        (l.item as Record<string, unknown>)[lane] = ((l.item as unknown as Record<string, number | undefined>)[lane] ?? 0) + (target - cur);
      }
      if (anc.item.stacking === "3d" || anc.item.rotation_x_deg || anc.item.rotation_y_deg) l.item.stacking = "3d";
      ctx.modified.add(l.shot.id);
    }
  },
});

/** Remove references to deleted ids (mattes, bindings, follow paths, camera aligns) and report them. */
function cleanRefs(ctx: OpCtx, gone: Set<string>): string[] {
  const notes: string[] = [];
  for (const shot of [...ctx.p.shots, ...ctx.p.comps.flatMap((c) => c.shots)]) {
    walkItems(shot.items, (it) => {
      if (it.matte && gone.has(it.matte.source_id)) { delete it.matte; notes.push(`removed matte on "${it.id}"`); }
      if (it.mask?.from_asset_id && gone.has(it.mask.from_asset_id)) { delete it.mask; notes.push(`removed asset mask on "${it.id}"`); }
      if (it.bindings) { const n = it.bindings.length; it.bindings = it.bindings.filter((b) => !(b.source_item_id && gone.has(b.source_item_id))); if (it.bindings.length !== n) notes.push(`removed bindings on "${it.id}"`); }
      if (it.moves) { const n = it.moves.length; it.moves = it.moves.filter((m) => !(m.path?.follow_item_id && gone.has(m.path.follow_item_id))); if (it.moves.length !== n) notes.push(`removed follow-path animation on "${it.id}"`); }
      if (it.type === "captions" && it.source_item_id && gone.has(it.source_item_id)) delete it.source_item_id;
      const b = it as BoxItem;
      if (b.repeat?.layout.path_item_id && gone.has(b.repeat.layout.path_item_id)) { delete b.repeat.layout.path_item_id; b.repeat.layout.mode = "grid"; notes.push(`arrange on "${it.id}" fell back to grid`); }
      if (b.arrange_effects) b.arrange_effects = b.arrange_effects.filter((ae) => !(ae.target_item_id && gone.has(ae.target_item_id)));
    });
    for (const m of shot.camera.moves) { if (m.align && gone.has(m.align)) delete m.align; if (m.align_from && gone.has(m.align_from)) delete m.align_from; }
    for (const c of shot.camera.cuts) if (c.align && gone.has(c.align)) delete c.align;
    if (shot.bindings) shot.bindings = shot.bindings.filter((b) => !(b.source_item_id && gone.has(b.source_item_id)));
  }
  for (const s of ctx.p.sounds) if (s.effects?.compressor?.sidechain_asset_id && gone.has(s.effects.compressor.sidechain_asset_id)) { delete s.effects.compressor.sidechain_asset_id; notes.push(`sound "${s.id}" lost its sidechain`); }
  return notes;
}

defOp({
  name: "remove_asset", group: "layers", doc: "Delete layers (and their children). Dangling mattes/bindings/follow-paths pointing at them are removed.",
  schema: z.strictObject({ item_id: z.string().optional(), item_ids: z.array(idArg).optional() }),
  run(ctx, a) {
    const list = a.item_ids ?? (a.item_id ? [a.item_id] : []);
    if (!list.length) throw new Error("give item_id or item_ids");
    const gone = new Set<string>();
    for (const id of list) {
      const l = mustItem(ctx.p, id);
      walkItems([l.item], (x) => gone.add(x.id));
      l.siblings.splice(l.index, 1);
      ctx.modified.add(l.shot.id);
    }
    const notes = cleanRefs(ctx, gone);
    if (notes.length) ctx.info.cleaned = notes;
  },
});
defOp({ name: "delete_item", group: "layers", doc: "Alias of remove_asset for one layer.", schema: z.strictObject({ item_id: idArg }), run(ctx, a) { const l = mustItem(ctx.p, a.item_id); const gone = new Set<string>(); walkItems([l.item], (x) => gone.add(x.id)); l.siblings.splice(l.index, 1); ctx.modified.add(l.shot.id); cleanRefs(ctx, gone); } });

defOp({
  name: "duplicate_asset", group: "layers", doc: "Duplicate a layer (deep, fresh ids) right above it, optionally offset; count makes several.",
  schema: z.strictObject({ ref: refName, item_id: idArg, offset_x: z.number().optional(), offset_y: z.number().optional(), offset_ms: z.number().int().optional(), count: z.number().int().min(1).max(100).optional() }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    const made: string[] = [];
    for (let i = 1; i <= (a.count ?? 1); i++) {
      const c = cloneWithFreshIds(l.item, ctx.fresh);
      c.x += (a.offset_x ?? 0) * i; c.y += (a.offset_y ?? 0) * i;
      if (a.offset_ms) { const d = a.offset_ms * i; stretchTimes(c, c.start_ms, c.end_ms, c.start_ms + d, c.end_ms + d); c.start_ms = Math.max(0, c.start_ms + d); c.end_ms = Math.min(l.shot.duration_ms, c.end_ms + d); }
      l.siblings.splice(l.index + i, 0, c);
      made.push(c.id);
    }
    ctx.info.ids = made;
    ctx.modified.add(l.shot.id);
    return made[0];
  },
});

defOp({
  name: "copy_asset_to_shot", group: "layers", doc: "Copy a layer (deep, fresh ids) into another shot, optionally at a new in time.",
  schema: z.strictObject({ ref: refName, item_id: idArg, shot_id: idArg, at_ms: msInt.optional(), parent_id: z.string().optional() }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    const c = cloneWithFreshIds(l.item, ctx.fresh);
    const target = findShot(ctx.p, a.shot_id);
    if (a.at_ms !== undefined) { const d = a.at_ms - c.start_ms; stretchTimes(c, c.start_ms, c.end_ms, c.start_ms + d, c.end_ms + d); c.start_ms += d; c.end_ms += d; }
    c.end_ms = Math.min(c.end_ms, target.duration_ms);
    if (c.start_ms >= c.end_ms) throw new Error(`layer would start after shot "${target.id}" ends`);
    // drop cross-shot references
    if (c.matte) delete c.matte;
    c.bindings = c.bindings?.filter((b) => !b.source_item_id);
    c.moves = c.moves?.filter((m) => !m.path?.follow_item_id);
    return insertItem(ctx, target.id, c as unknown as Record<string, unknown>, a.parent_id);
  },
});

const PROP_GROUPS: Record<string, string[]> = {
  transform: ["w", "h", "scale_x", "scale_y", "rotation_deg", "rotation_x_deg", "rotation_y_deg", "skew_x_deg", "skew_y_deg", "opacity", "pivot", "flip_x", "flip_y", "stacking", "z"],
  position: ["x", "y"],
  blend: ["blend_mode"], filters: ["filters"], fills: ["fills"], shadows: ["shadows"], layer_fx: ["layer_fx"], effects: ["effects"],
  mask: ["mask"], crop: ["crop"], sizing: ["sizing"], entrance: ["entrance"], exit: ["exit"],
  text_style: ["font", "font_url", "size", "weight", "italic", "line_height", "letter_spacing", "word_spacing", "align", "color", "fill_gradient", "stroke", "open_type_features", "font_axes", "text_case", "pill_bg"],
  stroke: ["stroke"], fill: ["fill", "color"], corners: ["radius", "corner_radius", "corner_radii", "corner_smoothing"],
  motion: ["moves"],
};
defOp({
  name: "copy_properties", group: "layers", doc: `Copy property groups from one layer to others: ${Object.keys(PROP_GROUPS).join("|")}.`,
  schema: z.strictObject({ from_item_id: idArg, to_item_ids: ids, groups: z.array(z.enum(Object.keys(PROP_GROUPS) as [string, ...string[]])).min(1) }),
  run(ctx, a) {
    const src = mustItem(ctx.p, a.from_item_id).item as Record<string, unknown>;
    for (const id of a.to_item_ids) {
      const l = mustItem(ctx.p, id);
      const dst = l.item as Record<string, unknown>;
      for (const g of a.groups) for (const k of PROP_GROUPS[g]) {
        if (!(k in src)) continue;
        let v = structuredClone(src[k]);
        if (k === "effects" || k === "fills" || k === "shadows") v = (v as Array<{ id: string }>).map((x) => ({ ...x, id: ctx.fresh(x.id.replace(/_\d+$/, "")) }));
        if (k === "moves") v = (v as Array<{ id: string; prop: string }>).filter((m) => !/:/.test(m.prop)).map((m) => ({ ...m, id: ctx.fresh("anim") }));
        dst[k] = v;
      }
      ctx.modified.add(l.shot.id);
    }
  },
});

function sizeOf(it: Item): { w: number; h: number } { return { w: it.w ?? 0, h: it.h ?? 0 }; }

defOp({
  name: "arrange_layout", group: "layers", doc: "Lay layers out in a row or column with a gap, anchored at the first layer (start), the group's center, or its end.",
  schema: z.strictObject({ item_ids: ids, direction: z.enum(["row", "column"]), gap: z.number().default(24), anchor: z.enum(["start", "center", "end"]).default("start"), cross_align: z.enum(["start", "center", "end"]).optional() }),
  run(ctx, a) {
    const locs = a.item_ids.map((id) => mustItem(ctx.p, id));
    const items = locs.map((l) => l.item);
    const bb = boundsOf(items);
    const row = a.direction === "row";
    const total = items.reduce((s, it) => s + (row ? sizeOf(it).w : sizeOf(it).h), 0) + a.gap * (items.length - 1);
    let cur = a.anchor === "start" ? (row ? items[0].x : items[0].y) : a.anchor === "center" ? (row ? bb.x + bb.w / 2 : bb.y + bb.h / 2) - total / 2 : (row ? bb.x + bb.w : bb.y + bb.h) - total;
    const crossBase = row ? bb.y : bb.x, crossSize = row ? bb.h : bb.w;
    for (const it of items) {
      const s = sizeOf(it);
      if (row) { it.x = cur; cur += s.w + a.gap; if (a.cross_align) it.y = a.cross_align === "start" ? crossBase : a.cross_align === "center" ? crossBase + (crossSize - s.h) / 2 : crossBase + crossSize - s.h; }
      else { it.y = cur; cur += s.h + a.gap; if (a.cross_align) it.x = a.cross_align === "start" ? crossBase : a.cross_align === "center" ? crossBase + (crossSize - s.w) / 2 : crossBase + crossSize - s.w; }
    }
    for (const l of locs) ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "distribute_layers", group: "layers", doc: "Distribute layers evenly: horizontal | vertical (equal gaps between first and last), tidy (snap into a near-square grid with equal gaps).",
  schema: z.strictObject({ item_ids: z.array(idArg).min(2), mode: z.enum(["horizontal", "vertical", "tidy"]), gap: z.number().optional() }),
  run(ctx, a) {
    const locs = a.item_ids.map((id) => mustItem(ctx.p, id));
    const items = locs.map((l) => l.item);
    if (a.mode === "tidy") {
      const bb = boundsOf(items);
      const cols = Math.ceil(Math.sqrt(items.length));
      const cw = Math.max(...items.map((i) => i.w ?? 0)), ch = Math.max(...items.map((i) => i.h ?? 0));
      const gap = a.gap ?? 24;
      const sorted = [...items].sort((p, q) => Math.round((p.y - q.y) / Math.max(1, ch / 2)) || p.x - q.x);
      sorted.forEach((it, i) => { it.x = bb.x + (i % cols) * (cw + gap) + (cw - (it.w ?? 0)) / 2; it.y = bb.y + Math.floor(i / cols) * (ch + gap) + (ch - (it.h ?? 0)) / 2; });
    } else {
      const hz = a.mode === "horizontal";
      const sorted = [...items].sort((p, q) => (hz ? p.x - q.x : p.y - q.y));
      const first = sorted[0], last = sorted[sorted.length - 1];
      const span = hz ? last.x + (last.w ?? 0) - first.x : last.y + (last.h ?? 0) - first.y;
      const sizes = sorted.reduce((s, it) => s + (hz ? it.w ?? 0 : it.h ?? 0), 0);
      const gap = a.gap ?? (span - sizes) / (sorted.length - 1);
      let cur = hz ? first.x : first.y;
      for (const it of sorted) { if (hz) { it.x = cur; cur += (it.w ?? 0) + gap; } else { it.y = cur; cur += (it.h ?? 0) + gap; } }
    }
    for (const l of locs) ctx.modified.add(l.shot.id);
  },
});

/** Scale geometry of a layer (and its children) about an anchor point; scales size-like fields too. */
function scaleGeom(it: Item, sx: number, sy: number, ax: number, ay: number): void {
  it.x = ax + (it.x - ax) * sx; it.y = ay + (it.y - ay) * sy;
  if (it.w) it.w *= sx;
  if (it.h) it.h *= sy;
  const s = Math.sqrt(Math.abs(sx * sy));
  const r = it as Record<string, unknown>;
  for (const k of ["size", "radius", "corner_radius", "border_width"]) if (typeof r[k] === "number") r[k] = (r[k] as number) * s;
  if (it.type === "text" && it.styles) for (const run of it.styles) if (run.style.size) run.style.size *= s;
  const st = r.stroke as { width?: number } | undefined;
  if (st?.width) st.width *= s;
  if (Array.isArray(r.corner_radii)) r.corner_radii = (r.corner_radii as number[]).map((v) => v * s);
  if (it.type === "shape" && it.points) it.points = it.points.map(([px, py]) => [px * sx, py * sy]);
  if (it.type === "path" && !it.view_box) it.d = transformPath(it.d, sx, sy, 0, 0);
  for (const sh of it.shadows ?? []) { sh.x *= sx; sh.y *= sy; sh.blur *= s; sh.spread *= s; }
  for (const m of it.moves ?? []) {
    if (["x", "w"].includes(m.prop)) { if (m.from_delta !== undefined) m.from_delta *= sx; if (m.to_delta !== undefined) m.to_delta *= sx; }
    if (["y", "h"].includes(m.prop)) { if (m.from_delta !== undefined) m.from_delta *= sy; if (m.to_delta !== undefined) m.to_delta *= sy; }
    if (m.prop === "position" && m.path?.points) m.path.points = m.path.points.map(([px, py]) => [ax + (px - ax) * sx, ay + (py - ay) * sy]);
  }
  for (const c of childrenOf(it) ?? []) scaleGeom(c, sx, sy, 0, 0);
}

defOp({
  name: "scale_layers", group: "layers", doc: "Scale layers' real geometry (size, font sizes, radii, strokes, shadows, child layout) by 0.01–100 around an anchor of their combined bounds.",
  schema: z.strictObject({ item_ids: ids, factor: z.number().min(0.01).max(100), anchor: anchorArg.default("center") }),
  run(ctx, a) {
    const locs = a.item_ids.map((id) => mustItem(ctx.p, id));
    const [ax, ay] = anchorPoint(boundsOf(locs.map((l) => l.item)), a.anchor);
    for (const l of locs) { scaleGeom(l.item, a.factor, a.factor, ax, ay); ctx.modified.add(l.shot.id); }
  },
});
defOp({
  name: "resize_layers", group: "layers", doc: "Resize layers non-uniformly (width_factor, height_factor) around an anchor of their combined bounds.",
  schema: z.strictObject({ item_ids: ids, width_factor: z.number().min(0.01).max(100).default(1), height_factor: z.number().min(0.01).max(100).default(1), anchor: anchorArg.default("center") }),
  run(ctx, a) {
    const locs = a.item_ids.map((id) => mustItem(ctx.p, id));
    const [ax, ay] = anchorPoint(boundsOf(locs.map((l) => l.item)), a.anchor);
    for (const l of locs) { scaleGeom(l.item, a.width_factor, a.height_factor, ax, ay); ctx.modified.add(l.shot.id); }
  },
});

function sameColor(a: string, b: string): boolean {
  try { return toHex(parseColor(a)).slice(0, 7).toLowerCase() === toHex(parseColor(b)).slice(0, 7).toLowerCase(); } catch { return false; }
}
function swapColorsDeep(v: unknown, from: string, to: string, fromOp: number | undefined, toOp: number | undefined, count: { n: number }): unknown {
  if (typeof v === "string") {
    if (sameColor(v, from)) {
      if (fromOp !== undefined) { const a = parseColor(v)[3]; if (Math.abs(a - fromOp) > 0.02) return v; }
      count.n++;
      const c = parseColor(to);
      if (toOp !== undefined) c[3] = toOp; else c[3] = parseColor(v)[3] * parseColor(to)[3];
      return toHex(c);
    }
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => swapColorsDeep(x, from, to, fromOp, toOp, count));
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      if (["id", "src", "content", "d", "body", "icon", "font", "family", "prop", "type", "name", "glsl", "font_url"].includes(k)) continue;
      o[k] = swapColorsDeep(o[k], from, to, fromOp, toOp, count);
    }
    return o;
  }
  return v;
}
defOp({
  name: "replace_color", group: "layers", doc: "Swap one color for another everywhere (fills, strokes, text runs, gradients, shadows, backgrounds, animation targets) — whole project, one shot, or listed layers. Opacity-aware.",
  schema: z.strictObject({ from: z.string(), to: z.string(), from_opacity: z.number().min(0).max(1).optional(), to_opacity: z.number().min(0).max(1).optional(), shot_id: z.string().optional(), item_ids: z.array(idArg).optional() }),
  run(ctx, a) {
    parseColor(a.from); parseColor(a.to);
    const count = { n: 0 };
    if (a.item_ids) for (const id of a.item_ids) { const l = mustItem(ctx.p, id); swapColorsDeep(l.item, a.from, a.to, a.from_opacity, a.to_opacity, count); ctx.modified.add(l.shot.id); }
    else {
      const shots = a.shot_id ? [findShot(ctx.p, a.shot_id)] : [...ctx.p.shots, ...ctx.p.comps.flatMap((c) => c.shots)];
      for (const s of shots) { s.items = swapColorsDeep(s.items, a.from, a.to, a.from_opacity, a.to_opacity, count) as Item[]; if (s.background) s.background = swapColorsDeep(s.background, a.from, a.to, a.from_opacity, a.to_opacity, count) as Shot["background"]; if (s.moves) swapColorsDeep(s.moves, a.from, a.to, a.from_opacity, a.to_opacity, count); ctx.modified.add(s.id); }
      if (!a.shot_id && ctx.p.brand) swapColorsDeep(ctx.p.brand.colors, a.from, a.to, a.from_opacity, a.to_opacity, count);
    }
    ctx.info.replaced = count.n;
  },
});

// ───────────── §3.5 shapes, paths, icons ─────────────

const strokeArgs = {
  stroke_color: z.string().optional(), stroke_width: z.number().nonnegative().optional(), stroke_opacity: z.number().min(0).max(1).optional(),
  stroke_align: z.enum(["inside", "center", "outside"]).optional(), stroke_style: z.enum(["solid", "dashed", "custom"]).optional(),
  stroke_dash: z.number().positive().optional(), stroke_gap: z.number().nonnegative().optional(), stroke_dashes: z.array(z.number().nonnegative()).max(16).optional(),
  stroke_dash_cap: z.enum(["butt", "round", "square"]).optional(), stroke_flow: z.number().optional(),
  stroke_sides: z.strictObject({ top: z.boolean().optional(), right: z.boolean().optional(), bottom: z.boolean().optional(), left: z.boolean().optional() }).optional(),
  stroke_join: z.enum(["miter", "round", "bevel"]).optional(), stroke_miter_angle: z.number().min(1).max(180).optional(), stroke_cap: z.enum(["butt", "round", "square"]).optional(),
  stroke: StrokeSchema.nullable().optional(),
};
type StrokeArgs = { [K in keyof typeof strokeArgs]?: z.infer<(typeof strokeArgs)[K]> };
function applyStroke(target: { stroke?: z.infer<typeof StrokeSchema> }, a: StrokeArgs): void {
  if (a.stroke === null) { delete target.stroke; return; }
  const st: Record<string, unknown> = { ...(target.stroke ?? {}), ...(a.stroke ?? {}) };
  const map: Record<string, string> = { stroke_color: "color", stroke_width: "width", stroke_opacity: "opacity", stroke_align: "align", stroke_style: "style", stroke_dash: "dash", stroke_gap: "gap", stroke_dashes: "dashes", stroke_dash_cap: "dash_cap", stroke_flow: "flow", stroke_sides: "sides", stroke_join: "join", stroke_miter_angle: "miter_angle", stroke_cap: "cap" };
  let any = a.stroke !== undefined;
  for (const [k, f] of Object.entries(map)) { const v = (a as Record<string, unknown>)[k]; if (v !== undefined) { st[f] = v; any = true; } }
  if (st.dashes && st.style === undefined) st.style = "custom";
  if ((st.dash !== undefined || st.gap !== undefined) && st.style === undefined) st.style = "dashed";
  if (any) target.stroke = st as z.infer<typeof StrokeSchema>;
}

const common = { ref: refName, shot_id: idArg, parent_id: z.string().optional(), index: z.number().int().nonnegative().optional(), id: z.string().optional(), name: z.string().optional(), opacity: z.number().min(0).max(1).optional(), rotation_deg: z.number().optional(), blend_mode: z.enum(BLEND_MODES).optional(), ...timing, ...placement };
function base(ctx: OpCtx, a: Record<string, unknown> & { shot_id: string }, type: string): Record<string, unknown> {
  const shot = findShot(ctx.p, a.shot_id);
  return strip({ id: a.id, name: a.name, type, ...timeOf(shot, a as Parameters<typeof timeOf>[1]), ...placeOf(a as Parameters<typeof placeOf>[0]), opacity: a.opacity, rotation_deg: a.rotation_deg, blend_mode: a.blend_mode });
}

defOp({
  name: "add_shape", group: "shapes", doc: "Add a vector shape: rectangle|ellipse|polygon|line|arrow with corner_radius / corner_radii[tl,tr,br,bl] / corner_smoothing (squircle 0–1) / sides 3–60, fill + full stroke dials.",
  schema: z.strictObject({ ...common, kind: z.enum(["rectangle", "ellipse", "polygon", "line", "arrow"]), points: z.array(z.tuple([z.number(), z.number()])).optional(), corner_radius: z.number().nonnegative().optional(), corner_radii: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), corner_smoothing: z.number().min(0).max(1).optional(), sides: z.number().int().min(3).max(60).optional(), fill: z.string().optional(), draw_progress: z.number().min(0).max(1).optional(), ...strokeArgs }),
  run(ctx, a) {
    const it: Record<string, unknown> = { ...base(ctx, a, "shape"), ...strip({ kind: a.kind, points: a.points, corner_radius: a.corner_radius, corner_radii: a.corner_radii, corner_smoothing: a.corner_smoothing, sides: a.sides ?? (a.kind === "polygon" ? 6 : undefined), fill: a.fill, draw_progress: a.draw_progress }) };
    if ((a.kind === "line" || a.kind === "arrow") && !a.stroke_width && !a.stroke) { a.stroke_width = 6; a.stroke_color ??= "#ffffff"; a.stroke_cap ??= "round"; }
    if (a.kind !== "line" && a.kind !== "arrow") { it.w ??= 200; it.h ??= 200; }
    applyStroke(it as { stroke?: never }, a);
    if (!it.fill && !it.stroke && a.kind !== "line" && a.kind !== "arrow") it.fill = "#ffffff";
    return insertItem(ctx, a.shot_id, it, a.parent_id, a.index);
  },
});

defOp({
  name: "set_shape_style", group: "shapes", doc: "Fill + every stroke dial (align, style, dash/gap/dashes, dash cap, flow, per-side, join, miter angle, cap), corner radii, smoothing, sides, size — for shapes, paths and frames.",
  schema: z.strictObject({ item_id: idArg, fill: z.string().nullable().optional(), kind: z.enum(["rectangle", "ellipse", "polygon", "line", "arrow"]).optional(), corner_radius: z.number().nonnegative().optional(), corner_radii: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable().optional(), corner_smoothing: z.number().min(0).max(1).optional(), sides: z.number().int().min(3).max(60).optional(), size: z.strictObject({ w: z.number().positive().optional(), h: z.number().positive().optional() }).optional(), border_width: z.number().nonnegative().optional(), border_color: z.string().optional(), ...strokeArgs }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    const it = l.item as Record<string, unknown>;
    if (!["shape", "path", "box"].includes(l.item.type)) throw new Error(`set_shape_style applies to shape/path/box, not ${l.item.type}`);
    if (a.fill === null) delete it.fill; else if (a.fill !== undefined) it.fill = a.fill;
    if (a.kind) { if (l.item.type !== "shape") throw new Error("kind applies to shapes only"); it.kind = a.kind; }
    if (a.corner_radius !== undefined) it[l.item.type === "box" ? "radius" : "corner_radius"] = a.corner_radius;
    if (a.corner_radii === null) delete it.corner_radii; else if (a.corner_radii) it.corner_radii = a.corner_radii;
    if (a.corner_smoothing !== undefined) it.corner_smoothing = a.corner_smoothing;
    if (a.sides !== undefined) it.sides = a.sides;
    if (a.size?.w) it.w = a.size.w;
    if (a.size?.h) it.h = a.size.h;
    if (l.item.type === "box") {
      if (a.border_width !== undefined) it.border_width = a.border_width;
      if (a.border_color !== undefined) it.border_color = a.border_color;
      if (a.stroke_width !== undefined) it.border_width = a.stroke_width;
      if (a.stroke_color !== undefined) it.border_color = a.stroke_color;
      if (a.stroke_style || a.stroke_dashes || a.stroke_dash || a.stroke_align || a.stroke_sides || a.stroke_flow !== undefined || a.stroke) applyStroke(it as { stroke?: never }, a);
    } else applyStroke(it as { stroke?: never }, a);
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "add_path", group: "shapes", doc: "Add a vector path from SVG d (multiple subpaths, arcs, curves) with fill, fill_rule, full stroke and path_reveal draw-on.",
  schema: z.strictObject({ ...common, d: z.string().min(1), fill: z.string().optional(), fill_rule: z.enum(["nonzero", "evenodd"]).optional(), path_reveal: z.number().min(0).max(1).optional(), view_box: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), ...strokeArgs }),
  run(ctx, a) {
    flattenPath(a.d);
    const it: Record<string, unknown> = { ...base(ctx, a, "path"), ...strip({ d: a.d, fill: a.fill, fill_rule: a.fill_rule, path_reveal: a.path_reveal, view_box: a.view_box }) };
    const bb = pathBounds(a.d);
    it.w ??= a.view_box ? a.view_box[2] : Math.max(1, bb.x + bb.w);
    it.h ??= a.view_box ? a.view_box[3] : Math.max(1, bb.y + bb.h);
    applyStroke(it as { stroke?: never }, a);
    if (!it.fill && !it.stroke) it.stroke = { color: "#ffffff", width: 6, cap: "round", join: "round" };
    return insertItem(ctx, a.shot_id, it, a.parent_id, a.index);
  },
});

defOp({
  name: "get_path_data", group: "shapes", doc: "Read a path's d (or a layer's mask path with mask: true) with bounds and subpath count (returned in results).",
  schema: z.strictObject({ item_id: idArg, mask: z.boolean().optional() }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    let d: string | undefined;
    if (a.mask) d = l.item.mask?.d ?? (l.item.mask?.anchors ? "M" + l.item.mask.anchors.map((p) => p.join(" ")).join(" L") + " Z" : undefined);
    else if (l.item.type === "path") d = l.item.d;
    else if (l.item.type === "shape" && l.item.points) d = "M" + l.item.points.map((p) => p.join(" ")).join(" L");
    if (!d) throw new Error(a.mask ? `layer "${a.item_id}" has no path mask` : `layer "${a.item_id}" is a ${l.item.type} without path data`);
    ctx.info.d = d;
    ctx.info.bounds = pathBounds(d);
    ctx.info.subpaths = flattenPath(d).length;
  },
});
defOp({
  name: "set_path_data", group: "shapes", doc: "Replace a path's d (or a layer's mask path with mask: true).",
  schema: z.strictObject({ item_id: idArg, d: z.string().min(1), mask: z.boolean().optional() }),
  run(ctx, a) {
    flattenPath(a.d);
    const l = mustItem(ctx.p, a.item_id);
    if (a.mask) l.item.mask = { ...(l.item.mask ?? {}), shape: "path", d: a.d, anchors: undefined, contours: undefined } as z.infer<typeof MaskSchema>;
    else { if (l.item.type !== "path") throw new Error(`layer "${a.item_id}" is a ${l.item.type}, not a path`); l.item.d = a.d; }
    ctx.modified.add(l.shot.id);
  },
});
defOp({
  name: "set_path_fill_rule", group: "shapes", doc: "nonzero | evenodd (holes) for a path.",
  schema: z.strictObject({ item_id: idArg, fill_rule: z.enum(["nonzero", "evenodd"]) }),
  run(ctx, a) { const l = mustType(ctx.p, a.item_id, "path"); l.item.fill_rule = a.fill_rule; ctx.modified.add(l.shot.id); },
});

export const ICON_SETS = ["lucide", "tabler", "hugeicons", "mdi", "ph", "heroicons", "bxs", "bi", "ri", "simple-icons"] as const;
defOp({
  name: "search_icons", group: "icons", doc: `Search Iconify icons (${ICON_SETS.join("|")}); results in the op result.`,
  schema: z.strictObject({ query: z.string().min(1), sets: z.array(z.enum(ICON_SETS)).optional(), limit: z.number().int().min(1).max(200).optional() }),
  async run(ctx, a) { ctx.info.icons = await ctx.oracle.searchIcons(a.query, a.sets, a.limit ?? 24); },
});
defOp({
  name: "add_icon", group: "icons", doc: "Add an Iconify icon '<set>:<name>' as a crisp vector layer (color, stroke_width).",
  schema: z.strictObject({ ...common, icon: z.string().regex(/^[a-z0-9-]+:[a-z0-9-]+$/), color: z.string().optional(), stroke_width: z.number().positive().optional() }),
  async run(ctx, a) {
    const ic = await ctx.oracle.icon(a.icon);
    const it: Record<string, unknown> = { ...base(ctx, a, "icon"), icon: a.icon, body: ic.body, view_box: ic.view_box, ...strip({ color: a.color ?? "#ffffff", stroke_width: a.stroke_width }) };
    it.w ??= 96; it.h ??= 96;
    return insertItem(ctx, a.shot_id, it, a.parent_id, a.index);
  },
});
defOp({
  name: "swap_icon", group: "icons", doc: "Replace an icon layer's glyph, keeping its placement, color and animation.",
  schema: z.strictObject({ item_id: idArg, icon: z.string().regex(/^[a-z0-9-]+:[a-z0-9-]+$/) }),
  async run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "icon");
    const ic = await ctx.oracle.icon(a.icon);
    l.item.icon = a.icon; l.item.body = ic.body; l.item.view_box = ic.view_box;
    ctx.modified.add(l.shot.id);
  },
});

// ───────────── §3.6 images, video, paints, shadows, layer fx, crop, mask, matte ─────────────

defOp({
  name: "add_image", group: "media", doc: "Add an image layer (src, in_ms, duration_ms, position, scale, fit). Size defaults to the image's pixels × scale.",
  schema: z.strictObject({ ...common, src: z.string().min(1), scale: z.number().positive().optional(), fit: z.enum(["cover", "contain", "fill"]).optional() }),
  async run(ctx, a) {
    const it: Record<string, unknown> = { ...base(ctx, a, "image"), src: a.src, ...strip({ fit: a.fit }) };
    if (it.w === undefined || it.h === undefined) {
      let dims: { width?: number; height?: number } = {};
      try { dims = await ctx.oracle.probe(a.src); } catch { /* sizes default below */ }
      const k = a.scale ?? 1;
      const iw = (dims.width ?? 800) * k, ih = (dims.height ?? 800) * k;
      if (it.w === undefined && it.h === undefined) { it.w = iw; it.h = ih; }
      else if (it.w === undefined) it.w = (it.h as number) * (iw / ih);
      else it.h = (it.w as number) * (ih / iw);
    } else if (a.scale) { it.scale_x = a.scale; it.scale_y = a.scale; }
    return insertItem(ctx, a.shot_id, it, a.parent_id, a.index);
  },
});

defOp({
  name: "add_video", group: "media", doc: "Add a video layer: src, in_ms/duration_ms on the shot, src_in_ms/src_out_ms source range, speed, fit, audio volume/muted. Defaults to full-bleed cover.",
  schema: z.strictObject({ ...common, src: z.string().min(1), src_in_ms: msInt.optional(), src_out_ms: msInt.optional(), speed: z.number().min(0.1).max(16).optional(), fit: z.enum(["cover", "contain", "fill"]).optional(), volume: z.number().min(0).max(4).optional(), muted: z.boolean().optional() }),
  async run(ctx, a) {
    const shot = findShot(ctx.p, a.shot_id);
    let dur = Infinity;
    try { dur = (await ctx.oracle.probe(a.src)).duration_ms; } catch { /* unknown */ }
    const src_in = a.src_in_ms ?? 0;
    const src_out = a.src_out_ms ?? (Number.isFinite(dur) ? Math.floor(dur) : undefined);
    if (src_out !== undefined && src_out <= src_in) throw new Error(`src_out_ms (${src_out}) must be > src_in_ms (${src_in})`);
    const piece = strip({ src_in_ms: src_in, src_out_ms: src_out, speed: a.speed });
    const b = base(ctx, a, "video");
    if (a.duration_ms === undefined && a.end_ms === undefined && src_out !== undefined) b.end_ms = Math.min(shot.duration_ms, (b.start_ms as number) + Math.round((src_out - src_in) / (a.speed ?? 1)));
    const it: Record<string, unknown> = { ...b, src: a.src, pieces: [piece], fit: a.fit ?? "cover" };
    if (a.w === undefined && !a.position && a.x === undefined) { it.x = 0; it.y = 0; it.w = ctx.p.stage.width; it.h = ctx.p.stage.height; }
    if (a.volume !== undefined || a.muted !== undefined) it.audio = strip({ volume: a.volume, muted: a.muted });
    return insertItem(ctx, a.shot_id, it, a.parent_id, a.index);
  },
});

defOp({
  name: "set_layer_fills", group: "paint", doc: "Paint stack (≤8 paints, ≤3 images): replace with fills, or add / update{id,…} / remove[ids] / move{id,index}. solid | gradient (linear/radial/angular/diamond/mesh) | image (fill/fit/crop/tile, rotation, adjustments), 18 blend modes.",
  schema: z.strictObject({ item_id: idArg, fills: z.array(obj).max(8).nullable().optional(), add: z.union([obj, z.array(obj)]).optional(), update: z.union([obj, z.array(obj)]).optional(), remove: z.array(idArg).optional(), move: z.strictObject({ id: idArg, index: z.number().int().nonnegative() }).optional() }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    if (["video", "adjustment", "comp", "component"].includes(l.item.type)) throw new Error(`${l.item.type} layers have no paint stack`);
    let fills: Paint[] = l.item.fills ? [...l.item.fills] : [];
    const parse = (f: Record<string, unknown>): Paint => { const r = PaintSchema.safeParse({ id: f.id ?? ctx.fresh("paint"), ...f }); if (!r.success) throw new Error(r.error.issues.map((i) => i.message).join("; ")); return r.data; };
    if (a.fills === null) fills = [];
    else if (a.fills) fills = a.fills.map(parse);
    for (const f of a.add ? (Array.isArray(a.add) ? a.add : [a.add]) : []) fills.push(parse(f));
    for (const u of a.update ? (Array.isArray(a.update) ? a.update : [a.update]) : []) {
      const i = fills.findIndex((f) => f.id === u.id);
      if (i < 0) throw new Error(`paint "${u.id}" not found on "${l.item.id}" (have: ${fills.map((f) => f.id).join(", ") || "none"})`);
      fills[i] = parse({ ...fills[i], ...u });
    }
    for (const id of a.remove ?? []) { const i = fills.findIndex((f) => f.id === id); if (i < 0) throw new Error(`paint "${id}" not found`); fills.splice(i, 1); }
    if (a.move) { const i = fills.findIndex((f) => f.id === a.move!.id); if (i < 0) throw new Error(`paint "${a.move.id}" not found`); const [f] = fills.splice(i, 1); fills.splice(Math.min(a.move.index, fills.length), 0, f); }
    if (fills.length > 8) throw new Error("at most 8 paints per layer");
    if (fills.filter((f) => f.type === "image").length > 3) throw new Error("at most 3 image paints per layer");
    if (fills.length) l.item.fills = fills; else delete l.item.fills;
    ctx.modified.add(l.shot.id);
    ctx.info.fill_ids = fills.map((f) => f.id);
  },
});

defOp({
  name: "set_layer_effects", group: "layer_fx", doc: "Per-layer FX: shadows[≤16], glow, bloom, backdrop_blur, layer_blur, liquid_glass, warp(bulge|wave|bend|curl), fabric(silk|cotton|canvas; pin center|top|left), screen(lcd|oled|crt|led), agent_glow, color_grade, filters, backdrop_filters, spectrum (live FFT), trails(motion|exposure|streaks). null removes a key.",
  schema: z.strictObject({ item_id: idArg, shadows: z.array(obj).max(16).nullable().optional(), glow: obj.nullable().optional(), bloom: obj.nullable().optional(), backdrop_blur: z.number().nullable().optional(), layer_blur: z.number().nullable().optional(), liquid_glass: obj.nullable().optional(), warp: obj.nullable().optional(), fabric: obj.nullable().optional(), screen: obj.nullable().optional(), agent_glow: obj.nullable().optional(), color_grade: obj.nullable().optional(), filters: obj.nullable().optional(), backdrop_filters: obj.nullable().optional(), spectrum: obj.nullable().optional(), trails: obj.nullable().optional() }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    const fx: Record<string, unknown> = { ...(l.item.layer_fx ?? {}) };
    for (const [k, v] of Object.entries(a)) {
      if (k === "item_id" || k === "shadows" || v === undefined) continue;
      if (v === null) delete fx[k];
      else if (k === "color_grade") { const r = ColorGradeSchema.safeParse(v); if (!r.success) throw new Error(`color_grade: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`); fx[k] = r.data; }
      else fx[k] = v;
    }
    const r = LayerFxSchema.safeParse(fx);
    if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    if (Object.keys(r.data).length) l.item.layer_fx = r.data; else delete l.item.layer_fx;
    if (a.shadows === null) delete l.item.shadows;
    else if (a.shadows) l.item.shadows = a.shadows.map((s) => parseStyled(ShadowSchema, { id: s.id ?? ctx.fresh("shadow"), ...s }, palette(ctx.p.tokens)));
    ctx.modified.add(l.shot.id);
  },
});

const shadowFields = { type: z.enum(["drop", "inner"]).optional(), x: z.number().optional(), y: z.number().optional(), blur: z.number().nonnegative().optional(), spread: z.number().optional(), color: z.string().optional(), opacity: z.number().min(0).max(1).optional(), blend_mode: z.enum(BLEND_MODES).optional(), show_behind: z.boolean().optional(), offset_space: z.enum(["world", "layer"]).optional() };
defOp({
  name: "add_shadow", group: "layer_fx", doc: "Add a drop or inner shadow (x, y, blur, spread, color, opacity, blend_mode, show_behind, offset_space world|layer). ≤16 per layer; each animatable via shadow_*:<id> lanes.",
  schema: z.strictObject({ ref: refName, item_id: idArg, id: z.string().optional(), ...shadowFields }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    const { item_id, ref, ...rest } = a; void item_id; void ref;
    const s: Shadow = parseStyled(ShadowSchema, strip({ ...rest, id: a.id ?? ctx.fresh("shadow") }), palette(ctx.p.tokens));
    l.item.shadows = [...(l.item.shadows ?? []), s];
    if (l.item.shadows.length > 16) throw new Error("at most 16 shadows per layer");
    ctx.modified.add(l.shot.id);
    return s.id;
  },
});
function findShadow(ctx: OpCtx, sid: string): { loc: ItemLoc; i: number } {
  for (const { shot } of [...ctx.p.shots.map((s) => ({ shot: s })), ...ctx.p.comps.flatMap((c) => c.shots.map((s) => ({ shot: s })))]) {
    let hit: { loc: ItemLoc; i: number } | null = null;
    walkItems(shot.items, (it) => { const i = it.shadows?.findIndex((s) => s.id === sid) ?? -1; if (!hit && i >= 0) hit = { loc: mustItem(ctx.p, it.id), i }; });
    if (hit) return hit;
  }
  throw new Error(`shadow "${sid}" not found`);
}
defOp({
  name: "update_shadow", group: "layer_fx", doc: "Change any dial of a shadow by id.",
  schema: z.strictObject({ shadow_id: idArg, ...shadowFields }),
  run(ctx, a) {
    const { loc, i } = findShadow(ctx, a.shadow_id);
    const { shadow_id, ...rest } = a; void shadow_id;
    loc.item.shadows![i] = parseStyled(ShadowSchema, { ...loc.item.shadows![i], ...strip(rest) }, palette(ctx.p.tokens));
    ctx.modified.add(loc.shot.id);
  },
});
defOp({
  name: "remove_shadow", group: "layer_fx", doc: "Delete a shadow by id (and its shadow_* animations).",
  schema: z.strictObject({ shadow_id: idArg }),
  run(ctx, a) {
    const { loc, i } = findShadow(ctx, a.shadow_id);
    loc.item.shadows!.splice(i, 1);
    if (!loc.item.shadows!.length) delete loc.item.shadows;
    if (loc.item.moves) loc.item.moves = loc.item.moves.filter((m) => !m.prop.endsWith(`:${a.shadow_id}`));
    if (loc.item.bindings) loc.item.bindings = loc.item.bindings.filter((b) => !b.prop.endsWith(`:${a.shadow_id}`));
    ctx.modified.add(loc.shot.id);
  },
});

defOp({
  name: "set_crop", group: "media", doc: "Crop a video/image by fractions (top/right/bottom/left 0..1); null clears. Animatable via crop_* lanes.",
  schema: z.strictObject({ item_id: idArg, top: z.number().min(0).max(1).optional(), right: z.number().min(0).max(1).optional(), bottom: z.number().min(0).max(1).optional(), left: z.number().min(0).max(1).optional(), clear: z.boolean().optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "video", "image");
    if (a.clear) delete l.item.crop;
    else {
      const c = { ...(l.item.crop ?? {}), ...strip({ top: a.top, right: a.right, bottom: a.bottom, left: a.left }) };
      if ((c.left ?? 0) + (c.right ?? 0) >= 1 || (c.top ?? 0) + (c.bottom ?? 0) >= 1) throw new Error("crop would remove the whole frame");
      l.item.crop = c;
    }
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "set_layer_mask", group: "mask", doc: "Mask: rectangle|ellipse (+inset, corner_radius) | path (anchors | contours [x,y,inX,inY,outX,outY] | d) | asset (from_asset_id = another layer's alpha); feather, inverted, opacity, expansion. null clears.",
  schema: z.strictObject({ item_id: idArg, mask: obj.nullable() }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    if (a.mask === null) delete l.item.mask;
    else {
      const r = MaskSchema.safeParse(a.mask);
      if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      if (r.data.from_asset_id === l.item.id) throw new Error("a layer cannot mask itself");
      l.item.mask = r.data;
    }
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "set_layer_matte", group: "mask", doc: "Track matte: use another layer (source_id) as alpha | alphaInverted | luma | lumaInverted. The source is hidden as a matte. null/clear removes.",
  schema: z.strictObject({ item_id: idArg, source_id: z.string().optional(), mode: z.enum(["alpha", "alphaInverted", "luma", "lumaInverted"]).optional(), clear: z.boolean().optional() }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    if (a.clear || !a.source_id) { delete l.item.matte; ctx.modified.add(l.shot.id); return; }
    const src = mustItem(ctx.p, a.source_id);
    if (src.shot !== l.shot) throw new Error("matte source must be in the same shot");
    l.item.matte = { source_id: a.source_id, mode: a.mode ?? "alpha" };
    ctx.modified.add(l.shot.id);
  },
});

export { cleanRefs, scaleGeom, stretchTimes, applyStroke, strokeArgs, common, base, strip, swapColorsDeep };
export type { VideoItem };
