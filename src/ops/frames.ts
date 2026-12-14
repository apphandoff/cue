// cue v0.2 — §3.7 groups, frames, auto-layout, sizing, MoGraph cloners + effectors, components.
import { z } from "zod";
import { parseColor } from "../color.js";
import { validateEffect } from "../effects.js";
import {
  ArrangeEffectSchema, ArrangeLayoutSchema, ArrangeSchema, BLEND_MODES, ComponentPropSchema, EffectSchema, EasingSchema, LayoutSchema, LayerFxSchema, SizingSchema, walkItems,
  type BoxItem, type ComponentDef, type ComponentItem, type GroupItem, type Item,
} from "../schema.js";
import { defOp, findShot, findItem, mustItem, mustType, idArg, msInt, refName, obj, insertItem, cloneWithFreshIds, boundsOf, type ItemLoc, type OpCtx } from "../ops-core.js";
import type { Project } from "../schema.js";
import { scaleGeom, strip, timeOf, placeOf } from "./layers.js";

const ids = z.array(idArg).min(1);

/** Absolute (shot-space) origin of a layer's parent chain. */
export function parentOrigin(p: Project, loc: ItemLoc): { x: number; y: number } {
  let x = 0, y = 0;
  let par = loc.parent;
  while (par) { x += par.x; y += par.y; const pl = findItem(p, par.id); par = pl?.parent ?? null; }
  return { x, y };
}

function sameParent(locs: ItemLoc[]): void {
  if (locs.some((l) => l.siblings !== locs[0].siblings)) throw new Error("all layers must share the same parent (same shot level or the same frame/group)");
}

// ───────────── groups ─────────────

defOp({
  name: "group_assets", group: "groups", doc: "Group layers (children keep their on-screen place; coordinates become group-relative). The group spans their combined bounds and time.",
  schema: z.strictObject({ ref: refName, item_ids: ids, name: z.string().optional(), id: z.string().optional() }),
  run(ctx, a) {
    const locs = a.item_ids.map((id) => mustItem(ctx.p, id));
    sameParent(locs);
    const items = locs.map((l) => l.item);
    const bb = boundsOf(items);
    const order = [...locs].sort((p, q) => p.index - q.index);
    const at = order[order.length - 1].index - (order.length - 1);
    for (const l of [...order].reverse()) l.siblings.splice(l.index, 1);
    const children = order.map((l) => { l.item.x -= bb.x; l.item.y -= bb.y; return l.item; });
    const g: GroupItem = { id: a.id ?? ctx.fresh("group"), name: a.name, type: "group", x: bb.x, y: bb.y, w: Math.max(1, bb.w), h: Math.max(1, bb.h), start_ms: Math.min(...items.map((i) => i.start_ms)), end_ms: Math.max(...items.map((i) => i.end_ms)), children };
    if (!g.name) delete g.name;
    locs[0].siblings.splice(at, 0, g);
    ctx.modified.add(locs[0].shot.id);
    return g.id;
  },
});

function bakeParentInto(child: Item, par: Item): void {
  const sx = (par.scale_x ?? 1), sy = (par.scale_y ?? 1);
  const pw = par.w ?? 0, ph = par.h ?? 0;
  const piv = Array.isArray(par.pivot) ? par.pivot : [0.5, 0.5];
  const px = pw * piv[0], py = ph * piv[1];
  if (sx !== 1 || sy !== 1) scaleGeom(child, sx, sy, px, py);
  const rot = par.rotation_deg ?? 0;
  if (rot) {
    const cx = child.x + (child.w ?? 0) / 2 - px, cy = child.y + (child.h ?? 0) / 2 - py;
    const r = (rot * Math.PI) / 180;
    const nx = cx * Math.cos(r) - cy * Math.sin(r), ny = cx * Math.sin(r) + cy * Math.cos(r);
    child.x = px + nx - (child.w ?? 0) / 2; child.y = py + ny - (child.h ?? 0) / 2;
    child.rotation_deg = (child.rotation_deg ?? 0) + rot;
  }
  if (par.opacity !== undefined) child.opacity = (child.opacity ?? 1) * par.opacity;
  child.x += par.x; child.y += par.y;
  child.start_ms = Math.max(child.start_ms, par.start_ms);
  child.end_ms = Math.min(child.end_ms, par.end_ms);
}

defOp({
  name: "ungroup_assets", group: "groups", doc: "Dissolve a group or frame: children return to the parent level with the group's position, scale, rotation and opacity baked in. Fails if the group itself is animated/has effects unless force: true.",
  schema: z.strictObject({ group_id: idArg, force: z.boolean().optional() }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.group_id);
    if (l.item.type !== "group" && l.item.type !== "box") throw new Error(`"${a.group_id}" is a ${l.item.type}, not a group/frame`);
    const g = l.item as GroupItem;
    if (!a.force && (g.moves?.length || g.effects?.length || g.bindings?.length || g.group_anims?.length || g.layer_fx)) throw new Error(`group "${g.id}" has its own animation/effects that would be lost; pass force: true to drop them`);
    const kids = (g.children ?? []).map((c) => { bakeParentInto(c, g); return c; }).filter((c) => c.end_ms > c.start_ms);
    l.siblings.splice(l.index, 1, ...kids);
    ctx.modified.add(l.shot.id);
    ctx.info.item_ids = kids.map((k) => k.id);
  },
});

defOp({
  name: "set_group_pivot", group: "groups", doc: "Set a group's (or any layer's) pivot: preset or {x,y} in -1..1 (0,0 = center).",
  schema: z.strictObject({ group_id: idArg, pivot: z.union([z.enum(["center", "top-left", "top-right", "bottom-left", "bottom-right", "top", "bottom", "left", "right"]), z.strictObject({ x: z.number().min(-1).max(1), y: z.number().min(-1).max(1) })]) }),
  run(ctx, a) { const l = mustItem(ctx.p, a.group_id); l.item.pivot = typeof a.pivot === "string" ? a.pivot : [(a.pivot.x + 1) / 2, (a.pivot.y + 1) / 2]; ctx.modified.add(l.shot.id); },
});

defOp({
  name: "resize_group", group: "groups", doc: "Resize a group/frame to w×h: mode scale rescales every child's geometry; mode frame only changes the container box.",
  schema: z.strictObject({ group_id: idArg, w: z.number().positive().optional(), h: z.number().positive().optional(), mode: z.enum(["scale", "frame"]).default("scale") }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.group_id);
    if (l.item.type !== "group" && l.item.type !== "box") throw new Error(`"${a.group_id}" is not a group/frame`);
    const ow = l.item.w ?? boundsOf((l.item as GroupItem).children).w, oh = l.item.h ?? boundsOf((l.item as GroupItem).children).h;
    const nw = a.w ?? (a.h ? ow * (a.h / oh) : ow), nh = a.h ?? (a.w ? oh * (a.w / ow) : oh);
    if (a.mode === "scale") for (const c of (l.item as GroupItem).children ?? []) scaleGeom(c, nw / ow, nh / oh, 0, 0);
    l.item.w = nw; l.item.h = nh;
    ctx.modified.add(l.shot.id);
  },
});

const ganimFields = { kind: z.enum(["fade", "slide", "scale", "blur", "rise", "pop", "spin", "cascade"]), start_ms: msInt, duration_ms: z.number().int().positive(), stagger_ms: msInt.optional(), order: z.enum(["forward", "reverse", "center", "random"]).optional(), direction: z.enum(["left", "right", "up", "down"]).optional(), distance: z.number().optional(), easing: EasingSchema.optional(), out: z.boolean().optional() };
function findGroupAnim(ctx: OpCtx, id: string): { g: GroupItem; i: number; loc: ItemLoc } {
  for (const s of [...ctx.p.shots, ...ctx.p.comps.flatMap((c) => c.shots)]) {
    let hit: { g: GroupItem; i: number; loc: ItemLoc } | null = null;
    walkItems(s.items, (it) => { const i = (it as GroupItem).group_anims?.findIndex((x) => x.id === id) ?? -1; if (!hit && i >= 0) hit = { g: it as GroupItem, i, loc: mustItem(ctx.p, it.id) }; });
    if (hit) return hit;
  }
  throw new Error(`group animation "${id}" not found`);
}
defOp({
  name: "add_group_animation", group: "groups", doc: "Animate a group's children together with a stagger: fade|slide|scale|blur|rise|pop|spin|cascade, order forward|reverse|center|random, out: true for exits.",
  schema: z.strictObject({ ref: refName, group_id: idArg, id: z.string().optional(), ...ganimFields, kind: ganimFields.kind, start_ms: ganimFields.start_ms, duration_ms: ganimFields.duration_ms }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.group_id, "group");
    const { group_id, ref, ...rest } = a; void group_id; void ref;
    const ga = { ...strip(rest as Record<string, unknown>), id: a.id ?? ctx.fresh("ganim") } as NonNullable<GroupItem["group_anims"]>[number];
    l.item.group_anims = [...(l.item.group_anims ?? []), ga];
    ctx.modified.add(l.shot.id);
    return ga.id;
  },
});
defOp({
  name: "update_group_animation", group: "groups", doc: "Change any dial of a group animation by id.",
  schema: z.strictObject({ animation_id: idArg, kind: ganimFields.kind.optional(), start_ms: msInt.optional(), duration_ms: z.number().int().positive().optional(), stagger_ms: msInt.optional(), order: ganimFields.order, direction: ganimFields.direction, distance: z.number().optional(), easing: EasingSchema.optional(), out: z.boolean().optional() }),
  run(ctx, a) {
    const { g, i, loc } = findGroupAnim(ctx, a.animation_id);
    const { animation_id, ...rest } = a; void animation_id;
    g.group_anims![i] = { ...g.group_anims![i], ...strip(rest as Record<string, unknown>) };
    ctx.modified.add(loc.shot.id);
  },
});
defOp({
  name: "remove_group_animation", group: "groups", doc: "Delete a group animation by id.",
  schema: z.strictObject({ animation_id: idArg }),
  run(ctx, a) { const { g, i, loc } = findGroupAnim(ctx, a.animation_id); g.group_anims!.splice(i, 1); ctx.modified.add(loc.shot.id); },
});

defOp({
  name: "set_group_effects", group: "groups", doc: "Effects on a group/frame as one flattened plate: effects[] (any of the 34 + cx_*), layer_fx, blend_mode, opacity.",
  schema: z.strictObject({ group_id: idArg, effects: z.array(obj).max(32).nullable().optional(), layer_fx: obj.nullable().optional(), blend_mode: z.enum(BLEND_MODES).optional(), opacity: z.number().min(0).max(1).optional() }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.group_id);
    if (l.item.type !== "group" && l.item.type !== "box" && l.item.type !== "comp") throw new Error(`"${a.group_id}" is not a group/frame/comp`);
    if (a.effects === null) delete l.item.effects;
    else if (a.effects) l.item.effects = a.effects.map((e) => { const p = EffectSchema.parse({ id: e.id ?? ctx.fresh("fx"), ...e }); validateEffect(p, ctx.p.custom_effects); return p; });
    if (a.layer_fx === null) delete l.item.layer_fx; else if (a.layer_fx) l.item.layer_fx = LayerFxSchema.parse(a.layer_fx);
    if (a.blend_mode) l.item.blend_mode = a.blend_mode;
    if (a.opacity !== undefined) l.item.opacity = a.opacity;
    ctx.modified.add(l.shot.id);
  },
});

// ───────────── frames ─────────────

const frameStyle = { fill: z.string().optional(), radius: z.number().nonnegative().optional(), corner_radii: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), corner_smoothing: z.number().min(0).max(1).optional(), border_width: z.number().nonnegative().optional(), border_color: z.string().optional(), clip_content: z.boolean().optional() };

defOp({
  name: "add_frame", group: "frames", doc: "Add a frame (container box): fill, radius/corner_radii/corner_smoothing, border, clip_content, optional auto-layout.",
  schema: z.strictObject({ ref: refName, shot_id: idArg, parent_id: z.string().optional(), index: z.number().int().nonnegative().optional(), id: z.string().optional(), name: z.string().optional(), x: z.number().optional(), y: z.number().optional(), w: z.number().positive(), h: z.number().positive(), start_ms: msInt.optional(), end_ms: msInt.optional(), in_ms: msInt.optional(), duration_ms: z.number().int().positive().optional(), opacity: z.number().min(0).max(1).optional(), layout: obj.optional(), ...frameStyle }),
  run(ctx, a) {
    const shot = findShot(ctx.p, a.shot_id);
    const it: Record<string, unknown> = strip({ id: a.id, name: a.name, type: "box", ...timeOf(shot, a), x: a.x ?? 0, y: a.y ?? 0, w: a.w, h: a.h, opacity: a.opacity, fill: a.fill, radius: a.radius, corner_radii: a.corner_radii, corner_smoothing: a.corner_smoothing, border_width: a.border_width, border_color: a.border_color, clip_content: a.clip_content, children: [] });
    if (a.layout) it.layout = LayoutSchema.parse(a.layout);
    return insertItem(ctx, a.shot_id, it, a.parent_id, a.index);
  },
});

defOp({
  name: "frame_assets", group: "frames", doc: "Wrap layers in a new frame sized to their bounds + padding (children become frame-relative).",
  schema: z.strictObject({ ref: refName, item_ids: ids, padding: z.number().nonnegative().optional(), name: z.string().optional(), ...frameStyle }),
  run(ctx, a) {
    const locs = a.item_ids.map((id) => mustItem(ctx.p, id));
    sameParent(locs);
    const pad = a.padding ?? 0;
    const bb = boundsOf(locs.map((l) => l.item));
    const order = [...locs].sort((p, q) => p.index - q.index);
    const at = order[order.length - 1].index - (order.length - 1);
    for (const l of [...order].reverse()) l.siblings.splice(l.index, 1);
    const fx = bb.x - pad, fy = bb.y - pad;
    const children = order.map((l) => { l.item.x -= fx; l.item.y -= fy; return l.item; });
    const box = strip({ id: ctx.fresh("frame"), name: a.name, type: "box", x: fx, y: fy, w: Math.max(1, bb.w + pad * 2), h: Math.max(1, bb.h + pad * 2), start_ms: Math.min(...children.map((c) => c.start_ms)), end_ms: Math.max(...children.map((c) => c.end_ms)), fill: a.fill, radius: a.radius, corner_radii: a.corner_radii, corner_smoothing: a.corner_smoothing, border_width: a.border_width, border_color: a.border_color, clip_content: a.clip_content, children }) as unknown as BoxItem;
    locs[0].siblings.splice(at, 0, box);
    ctx.modified.add(locs[0].shot.id);
    return box.id;
  },
});

defOp({
  name: "set_frame_options", group: "frames", doc: "clip_content, members_follow (children inherit the frame's motion), layout_guides {columns, rows, gutter, margin} (null clears).",
  schema: z.strictObject({ frame_id: idArg, members_follow: z.boolean().optional(), layout_guides: z.strictObject({ columns: z.number().int().positive().optional(), rows: z.number().int().positive().optional(), gutter: z.number().nonnegative().optional(), margin: z.number().nonnegative().optional() }).nullable().optional(), ...frameStyle }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.frame_id, "box");
    const b = l.item as BoxItem;
    for (const k of ["clip_content", "members_follow", "fill", "radius", "corner_radii", "corner_smoothing", "border_width", "border_color"] as const) if (a[k] !== undefined) (b as Record<string, unknown>)[k] = a[k];
    if (a.layout_guides === null) delete b.layout_guides; else if (a.layout_guides) b.layout_guides = a.layout_guides;
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "set_frame_membership", group: "frames", doc: "Move layers into a frame (add_ids) or out of it to the frame's parent level (remove_ids), keeping their on-screen position.",
  schema: z.strictObject({ frame_id: idArg, add_ids: z.array(idArg).optional(), remove_ids: z.array(idArg).optional(), index: z.number().int().nonnegative().optional() }),
  run(ctx, a) {
    const fl = mustType(ctx.p, a.frame_id, "box");
    const frame = fl.item as BoxItem;
    const fo = parentOrigin(ctx.p, fl);
    const fabs = { x: fo.x + frame.x, y: fo.y + frame.y };
    frame.children ??= [];
    for (const id of a.add_ids ?? []) {
      if (id === frame.id) throw new Error("a frame cannot contain itself");
      const l = mustItem(ctx.p, id);
      let anc: Item | null = frame; let al: ItemLoc | null = fl;
      while (al) { if (al.item.id === id) throw new Error(`"${id}" contains the frame`); al = al.parent ? findItem(ctx.p, al.parent.id) : null; anc = al?.item ?? null; }
      void anc;
      if (l.shot !== fl.shot) throw new Error(`"${id}" is in another shot`);
      const o = parentOrigin(ctx.p, l);
      l.siblings.splice(l.index, 1);
      l.item.x = o.x + l.item.x - fabs.x; l.item.y = o.y + l.item.y - fabs.y;
      frame.children.splice(a.index ?? frame.children.length, 0, l.item);
    }
    for (const id of a.remove_ids ?? []) {
      const i = frame.children.findIndex((c) => c.id === id);
      if (i < 0) throw new Error(`"${id}" is not a direct child of frame "${frame.id}"`);
      const [c] = frame.children.splice(i, 1);
      c.x += frame.x; c.y += frame.y;
      fl.siblings.splice(fl.siblings.indexOf(frame) + 1, 0, c);
    }
    ctx.modified.add(fl.shot.id);
  },
});

defOp({
  name: "set_frame_layout", group: "frames", doc: "Auto-layout: enabled, direction row|column, wrap, gap, row_gap, padding (n or [t,r,b,l]), align start|center|end|stretch|baseline, justify start|center|end|space-between|space-around|space-evenly, width_sizing/height_sizing fixed|hug|fill. null removes.",
  schema: z.strictObject({ frame_id: idArg, layout: obj.nullable().optional(), enabled: z.boolean().optional(), direction: z.enum(["row", "column"]).optional(), wrap: z.boolean().optional(), gap: z.number().nonnegative().optional(), row_gap: z.number().nonnegative().optional(), padding: z.union([z.number().nonnegative(), z.tuple([z.number(), z.number(), z.number(), z.number()])]).optional(), align: z.enum(["start", "center", "end", "stretch", "baseline"]).optional(), justify: z.enum(["start", "center", "end", "space-between", "space-around", "space-evenly"]).optional(), width_sizing: z.enum(["fixed", "hug", "fill"]).optional(), height_sizing: z.enum(["fixed", "hug", "fill"]).optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.frame_id, "box");
    const b = l.item as BoxItem;
    if (a.layout === null) { delete b.layout; ctx.modified.add(l.shot.id); return; }
    const { frame_id, layout, ...rest } = a; void frame_id;
    const merged = { direction: "row", ...(b.layout ?? {}), ...(layout ?? {}), ...strip(rest as Record<string, unknown>) };
    b.layout = LayoutSchema.parse(merged);
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "set_layer_sizing", group: "frames", doc: "Responsive sizing inside frames: width/height fixed|hug|fill|relative (rel_w/rel_h), min/max, constraints {h: left|right|center|stretch|scale, v: top|bottom|center|stretch|scale}, layout_positioning auto|absolute. null clears.",
  schema: z.strictObject({ item_id: idArg, sizing: obj.nullable().optional(), width: z.enum(["fixed", "hug", "fill", "relative"]).optional(), height: z.enum(["fixed", "hug", "fill", "relative"]).optional(), rel_w: z.number().positive().optional(), rel_h: z.number().positive().optional(), min_w: z.number().nonnegative().optional(), max_w: z.number().positive().optional(), min_h: z.number().nonnegative().optional(), max_h: z.number().positive().optional(), constraints: z.strictObject({ h: z.enum(["left", "right", "center", "stretch", "scale"]).optional(), v: z.enum(["top", "bottom", "center", "stretch", "scale"]).optional() }).optional(), layout_positioning: z.enum(["auto", "absolute"]).optional() }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    if (a.sizing === null) { delete l.item.sizing; ctx.modified.add(l.shot.id); return; }
    const { item_id, sizing, ...rest } = a; void item_id;
    l.item.sizing = SizingSchema.parse({ ...(l.item.sizing ?? {}), ...(sizing ?? {}), ...strip(rest as Record<string, unknown>) });
    if ((l.item.sizing.width === "relative" && !l.item.sizing.rel_w) || (l.item.sizing.height === "relative" && !l.item.sizing.rel_h)) throw new Error("relative sizing needs rel_w / rel_h (fraction of the parent)");
    ctx.modified.add(l.shot.id);
  },
});

// ───────────── MoGraph ─────────────

defOp({
  name: "arrange_frame", group: "mograph", doc: "Cloner: repeat a frame's children count 1–1000 (≤5000 instances/shot) in grid|circle|sphere|path, repeat_order alternate|random, repeat_seed, shuffle, face_camera, static fields {twist, depth, scale, fade, scatter}; morph adds a timed layout morph (at_ms, duration_ms, stagger 0–0.9, stagger_order, easing, spin). clear removes.",
  schema: z.strictObject({ frame_id: idArg, count: z.number().int().min(1).max(1000).optional(), layout: obj.optional(), repeat_order: z.enum(["alternate", "random"]).optional(), repeat_seed: z.number().int().optional(), shuffle: z.boolean().optional(), face_camera: z.boolean().optional(), fields: obj.optional(), morph: obj.optional(), remove_morph_id: z.string().optional(), clear: z.boolean().optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.frame_id, "box");
    const b = l.item as BoxItem;
    if (a.clear) { delete b.repeat; ctx.modified.add(l.shot.id); return; }
    if (!(b.children ?? []).length) throw new Error(`frame "${b.id}" has no children to clone`);
    const cur = b.repeat ?? { count: a.count ?? 6, layout: { mode: "grid" } };
    const next: Record<string, unknown> = { ...cur };
    if (a.count !== undefined) next.count = a.count;
    if (a.layout) next.layout = ArrangeLayoutSchema.parse({ ...(cur.layout ?? {}), ...a.layout });
    for (const k of ["repeat_order", "repeat_seed", "shuffle", "face_camera"] as const) if (a[k] !== undefined) next[k] = a[k];
    if (a.fields) next.fields = { ...(cur.fields ?? {}), ...a.fields };
    let morphs = [...(cur.morphs ?? [])];
    if (a.remove_morph_id) morphs = morphs.filter((m) => m.id !== a.remove_morph_id);
    if (a.morph) morphs.push({ id: (a.morph.id as string) ?? ctx.fresh("morph"), ...a.morph, layout: ArrangeLayoutSchema.parse(a.morph.layout) } as never);
    next.morphs = morphs.length ? morphs.sort((x, y) => x.at_ms - y.at_ms) : undefined;
    const r = ArrangeSchema.safeParse(strip(next));
    if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    const lay = r.data.layout;
    if (lay.mode === "path" && !lay.d && !lay.path_item_id) throw new Error("path layout needs d or path_item_id");
    b.repeat = r.data;
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "arrange_effect", group: "mograph", doc: "Animated effectors on a cloner: add/update/remove wave|depthWave|ripple|wander|sweepIn|push|follow with amplitude, frequency, speed, phase, axis, direction, origin, radius, falloff, stagger_ms, duration_ms, easing, target_item_id, strength, seed, start_ms/end_ms.",
  schema: z.strictObject({ ref: refName, frame_id: idArg, add: obj.optional(), update: obj.optional(), remove: z.string().optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.frame_id, "box");
    const b = l.item as BoxItem;
    const list = [...(b.arrange_effects ?? [])];
    let made: string | undefined;
    if (a.add) { const e = ArrangeEffectSchema.parse({ id: ctx.fresh(String(a.add.type ?? "effector")), ...a.add }); list.push(e); made = e.id; }
    if (a.update) { const i = list.findIndex((e) => e.id === a.update!.id); if (i < 0) throw new Error(`effector "${a.update.id}" not found`); list[i] = ArrangeEffectSchema.parse({ ...list[i], ...a.update }); }
    if (a.remove) { const i = list.findIndex((e) => e.id === a.remove); if (i < 0) throw new Error(`effector "${a.remove}" not found`); list.splice(i, 1); }
    if (list.some((e) => e.type === "follow" && !e.target_item_id)) throw new Error("follow effector needs target_item_id");
    if (list.length > 16) throw new Error("at most 16 effectors per cloner");
    b.arrange_effects = list.length ? list : undefined;
    ctx.modified.add(l.shot.id);
    return made;
  },
});

// ───────────── components ─────────────

function setPath(o: Record<string, unknown>, dotted: string, v: unknown): void {
  const ks = dotted.split(".");
  let cur: Record<string, unknown> = o;
  for (let i = 0; i < ks.length - 1; i++) { const k = ks[i]; if (cur[k] === undefined || cur[k] === null) cur[k] = /^\d+$/.test(ks[i + 1]) ? [] : {}; cur = cur[k] as Record<string, unknown>; }
  cur[ks[ks.length - 1]] = v;
}

export function checkPropValue(def: ComponentDef, name: string, v: unknown): void {
  const pd = def.props.find((p) => p.name === name);
  if (!pd) throw new Error(`component "${def.id}" has no prop "${name}" (props: ${def.props.map((p) => p.name).join(", ") || "none"})`);
  const bad = (t: string) => { throw new Error(`prop "${name}" (${pd.type}) expects ${t}`); };
  switch (pd.type) {
    case "text": case "image": case "font": if (typeof v !== "string") bad("a string"); break;
    case "color": if (typeof v !== "string") bad("a color"); parseColor(v as string); break;
    case "visible": if (typeof v !== "boolean") bad("a boolean"); break;
    case "number": if (typeof v !== "number") bad("a number"); break;
    case "choice": if (!pd.options?.includes(v as string)) bad(`one of ${pd.options?.join("|")}`); break;
  }
}

/** Instantiate a component root with props applied (fresh ids prefixed by the instance id). */
export function expandComponent(def: ComponentDef, inst: ComponentItem): Item {
  const root = structuredClone(def.root);
  const byId = new Map<string, Item>();
  walkItems([root], (it) => byId.set(it.id, it));
  for (const pd of def.props) {
    const v = inst.props[pd.name] ?? pd.default;
    if (v === undefined) continue;
    for (const b of pd.bind) {
      const tgt = byId.get(b.item_id);
      if (!tgt) continue;
      if (pd.type === "visible" && b.field === "hidden") (tgt as Record<string, unknown>).hidden = !v;
      else if (pd.type === "choice" && b.field.startsWith("variant:")) { (tgt as Record<string, unknown>).hidden = v !== b.field.slice(8); }
      else setPath(tgt as unknown as Record<string, unknown>, b.field, v);
    }
  }
  walkItems([root], (it) => { it.id = `${inst.id}~${it.id}`; });
  return root;
}

const propDef = z.strictObject({ name: z.string(), type: z.enum(["text", "image", "color", "visible", "number", "font", "choice"]), default: z.unknown().optional(), options: z.array(z.string()).optional(), bind: z.array(z.strictObject({ item_id: idArg, field: z.string() })).min(1) });

defOp({
  name: "create_component", group: "components", doc: "Turn a frame/group (or any layer) into a reusable component with typed props (text|image|color|visible|number|font|choice) bound to fields of its inner layers. replace: true swaps the original for an instance.",
  schema: z.strictObject({ ref: refName, item_id: idArg, id: z.string().optional(), name: z.string(), props: z.array(propDef).max(32).default([]), replace: z.boolean().default(true) }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    const root = structuredClone(l.item);
    const ids = new Set<string>();
    walkItems([root], (it) => ids.add(it.id));
    for (const p of a.props) for (const b of p.bind) if (!ids.has(b.item_id)) throw new Error(`prop "${p.name}" binds "${b.item_id}", which is not inside "${a.item_id}"`);
    const { x, y, start_ms, end_ms } = root;
    root.x = 0; root.y = 0;
    const shift = (it: Item) => { it.start_ms -= start_ms; it.end_ms -= start_ms; for (const m of it.moves ?? []) { m.start_ms -= start_ms; m.end_ms -= start_ms; if (m.keys) m.keys = m.keys.map((k) => ({ ...k, t: k.t - start_ms })); } };
    walkItems([root], shift);
    const props = a.props.map((p) => {
      const tgt = (() => { let f: Item | undefined; walkItems([root], (it) => { if (it.id === p.bind[0].item_id) f = it; }); return f!; })();
      const cur = p.default !== undefined ? p.default : p.type === "visible" ? !tgt.hidden : (tgt as unknown as Record<string, unknown>)[p.bind[0].field];
      return ComponentPropSchema.parse({ ...p, default: cur });
    });
    const def: ComponentDef = { id: a.id ?? ctx.fresh("component"), name: a.name, root, props };
    ctx.p.components.push(def);
    if (a.replace) {
      const inst: ComponentItem = { id: ctx.fresh(`${def.id}_inst`), type: "component", component_id: def.id, props: {}, x, y, w: l.item.w, h: l.item.h, start_ms, end_ms };
      if (inst.w === undefined) delete inst.w;
      if (inst.h === undefined) delete inst.h;
      l.siblings.splice(l.index, 1, inst);
      ctx.info.instance_id = inst.id;
      ctx.modified.add(l.shot.id);
    }
    return def.id;
  },
});

defOp({
  name: "insert_component", group: "components", doc: "Place an instance of a component with prop overrides.",
  schema: z.strictObject({ ref: refName, shot_id: idArg, component_id: idArg, parent_id: z.string().optional(), id: z.string().optional(), name: z.string().optional(), x: z.number().optional(), y: z.number().optional(), w: z.number().positive().optional(), h: z.number().positive().optional(), position: z.strictObject({ x: z.number(), y: z.number(), z: z.number().optional() }).optional(), start_ms: msInt.optional(), end_ms: msInt.optional(), in_ms: msInt.optional(), duration_ms: z.number().int().positive().optional(), props: z.record(z.string(), z.unknown()).default({}) }),
  run(ctx, a) {
    const def = ctx.p.components.find((c) => c.id === a.component_id);
    if (!def) throw new Error(`component "${a.component_id}" not found`);
    for (const [k, v] of Object.entries(a.props)) checkPropValue(def, k, v);
    const shot = findShot(ctx.p, a.shot_id);
    const it = strip({ id: a.id, name: a.name, type: "component", component_id: def.id, props: a.props, ...timeOf(shot, a), ...placeOf(a) });
    it.w ??= def.root.w; it.h ??= def.root.h;
    strip(it);
    return insertItem(ctx, a.shot_id, it, a.parent_id);
  },
});

defOp({
  name: "set_component_props", group: "components", doc: "Override props on a component instance (type-checked); null resets a prop to its default.",
  schema: z.strictObject({ item_id: idArg, props: z.record(z.string(), z.unknown()) }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "component");
    const def = ctx.p.components.find((c) => c.id === l.item.component_id)!;
    for (const [k, v] of Object.entries(a.props)) {
      if (v === null) { delete l.item.props[k]; continue; }
      checkPropValue(def, k, v);
      l.item.props[k] = v;
    }
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "detach_component", group: "components", doc: "Replace an instance with an editable copy of the component's layers (props applied, fresh ids).",
  schema: z.strictObject({ ref: refName, item_id: idArg }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "component");
    const def = ctx.p.components.find((c) => c.id === l.item.component_id)!;
    const expanded = expandComponent(def, l.item);
    const fresh = cloneWithFreshIds(expanded, (p) => ctx.fresh(p.replace(/^.*~/, "")));
    fresh.x = l.item.x; fresh.y = l.item.y;
    const off = l.item.start_ms;
    walkItems([fresh], (it) => { it.start_ms += off; it.end_ms = Math.min(it.end_ms + off, l.item.end_ms); for (const m of it.moves ?? []) { m.start_ms += off; m.end_ms += off; if (m.keys) m.keys = m.keys.map((k) => ({ ...k, t: k.t + off })); } });
    if (l.item.w && def.root.w && l.item.w !== def.root.w) scaleGeom(fresh, l.item.w / def.root.w, (l.item.h ?? def.root.h ?? 1) / (def.root.h ?? 1), fresh.x, fresh.y);
    l.siblings.splice(l.index, 1, fresh);
    ctx.modified.add(l.shot.id);
    return fresh.id;
  },
});

void EffectSchema;
