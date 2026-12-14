// cue v0.2 — §3.10 the 34 GPU effects, adjustment layers, effect animation, looks, tracked grade windows, custom GLSL (cx_*).
import { z } from "zod";
import { CustomEffectSchema, EffectSchema, MoveSchema, EasingSchema, allShots, walkItems, type Effect, type Item, type Shot, type VideoItem } from "../schema.js";
import { EFFECTS, LOOKS, validateEffect, type ColorGrade } from "../effects.js";
import { videoSourceMs } from "../math.js";
import { defOp, findShot, mustItem, mustType, idArg, msInt, refName, obj, insertItem, merge, type OpCtx } from "../ops-core.js";
import { strip } from "./layers.js";

type Owner = { effects: Effect[]; moves: () => NonNullable<Item["moves"]>; shot: Shot; label: string };
function fxOwner(ctx: OpCtx, a: { item_id?: string; shot_id?: string }): Owner {
  if (!!a.item_id === !!a.shot_id) throw new Error("give exactly one of item_id or shot_id");
  if (a.item_id) {
    const l = mustItem(ctx.p, a.item_id);
    const it = l.item;
    return { effects: (it.effects ??= []), moves: () => (it.moves ??= []), shot: l.shot, label: `layer "${it.id}"` };
  }
  const s = findShot(ctx.p, a.shot_id!);
  return { effects: (s.effects ??= []), moves: () => (s.moves ??= []), shot: s, label: `shot "${s.id}"` };
}
function findEffect(ctx: OpCtx, id: string): { e: Effect; list: Effect[]; shot: Shot; owner: Item | Shot; isShot: boolean } {
  for (const { shot } of allShots(ctx.p)) {
    const i = shot.effects?.findIndex((e) => e.id === id) ?? -1;
    if (i >= 0) return { e: shot.effects![i], list: shot.effects!, shot, owner: shot, isShot: true };
    let hit: { e: Effect; list: Effect[]; shot: Shot; owner: Item | Shot; isShot: boolean } | null = null;
    walkItems(shot.items, (it) => { const j = it.effects?.findIndex((e) => e.id === id) ?? -1; if (!hit && j >= 0) hit = { e: it.effects![j], list: it.effects!, shot, owner: it, isShot: false }; });
    if (hit) return hit;
  }
  throw new Error(`effect "${id}" not found`);
}
function parseEffect(ctx: OpCtx, raw: Record<string, unknown>): Effect {
  const r = EffectSchema.safeParse({ id: raw.id ?? ctx.fresh(String(raw.type ?? "fx")), ...raw });
  if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  validateEffect(r.data, ctx.p.custom_effects);
  for (const [, m] of Object.entries(r.data.maps ?? {})) if (m.source === "item" && m.item_id) mustItem(ctx.p, m.item_id);
  return r.data;
}

defOp({
  name: "set_effects", group: "effects", doc: "Effect stack of a layer (item_id) or a shot's post stack (shot_id): replace with effects[], or add / update{id,…params merge} / remove[ids] / move{id,index}. Any of the 34 types or cx_* with params, maps, mask, wiggle, start_ms/end_ms, enabled.",
  schema: z.strictObject({ item_id: z.string().optional(), shot_id: z.string().optional(), effects: z.array(obj).max(32).nullable().optional(), add: z.union([obj, z.array(obj)]).optional(), update: z.union([obj, z.array(obj)]).optional(), remove: z.array(idArg).optional(), move: z.strictObject({ id: idArg, index: z.number().int().nonnegative() }).optional() }),
  run(ctx, a) {
    const o = fxOwner(ctx, a);
    let list = [...o.effects];
    if (a.effects === null) list = [];
    else if (a.effects) list = a.effects.map((e) => parseEffect(ctx, e));
    const added: string[] = [];
    for (const e of a.add ? (Array.isArray(a.add) ? a.add : [a.add]) : []) { const p = parseEffect(ctx, e); list.push(p); added.push(p.id); }
    for (const u of a.update ? (Array.isArray(a.update) ? a.update : [a.update]) : []) {
      const i = list.findIndex((e) => e.id === u.id);
      if (i < 0) throw new Error(`effect "${u.id}" not on ${o.label} (have: ${list.map((e) => e.id).join(", ") || "none"})`);
      const cur = structuredClone(list[i]) as unknown as Record<string, unknown>;
      const { params, ...rest } = u as Record<string, unknown>;
      merge(cur, rest);
      if (params) cur.params = merge((cur.params as Record<string, unknown>) ?? {}, params as Record<string, unknown>);
      list[i] = parseEffect(ctx, cur);
    }
    for (const id of a.remove ?? []) {
      const i = list.findIndex((e) => e.id === id);
      if (i < 0) throw new Error(`effect "${id}" not found on ${o.label}`);
      list.splice(i, 1);
      const mv = o.moves();
      for (let k = mv.length - 1; k >= 0; k--) if (mv[k].prop.endsWith(`:${id}`)) mv.splice(k, 1);
    }
    if (a.move) { const i = list.findIndex((e) => e.id === a.move!.id); if (i < 0) throw new Error(`effect "${a.move.id}" not found`); const [e] = list.splice(i, 1); list.splice(Math.min(a.move.index, list.length), 0, e); }
    if (list.length > 32) throw new Error("at most 32 effects per stack");
    o.effects.splice(0, o.effects.length, ...list);
    if (a.item_id) { const it = mustItem(ctx.p, a.item_id).item; if (!it.effects?.length) delete it.effects; if (it.moves && !it.moves.length) delete it.moves; }
    else { const s = o.shot; if (!s.effects?.length) delete s.effects; if (s.moves && !s.moves.length) delete s.moves; }
    ctx.modified.add(o.shot.id);
    ctx.info.effect_ids = list.map((e) => e.id);
    return added[0];
  },
});

const adjSchema = z.strictObject({ ref: refName, shot_id: idArg, id: z.string().optional(), name: z.string().optional(), effects: z.array(obj).max(32).default([]), start_ms: msInt.optional(), end_ms: msInt.optional(), in_ms: msInt.optional(), duration_ms: z.number().int().positive().optional(), x: z.number().optional(), y: z.number().optional(), w: z.number().positive().optional(), h: z.number().positive().optional(), opacity: z.number().min(0).max(1).optional(), index: z.number().int().nonnegative().optional(), mask: obj.optional() });
function addAdjustment(ctx: OpCtx, a: z.infer<typeof adjSchema>): string {
  const shot = findShot(ctx.p, a.shot_id);
  const start = a.start_ms ?? a.in_ms ?? 0;
  const end = a.end_ms ?? (a.duration_ms !== undefined ? start + a.duration_ms : shot.duration_ms);
  const it: Record<string, unknown> = strip({ id: a.id, name: a.name, type: "adjustment", start_ms: start, end_ms: end, x: a.x ?? 0, y: a.y ?? 0, w: a.w ?? ctx.p.stage.width, h: a.h ?? ctx.p.stage.height, opacity: a.opacity, mask: a.mask });
  it.effects = a.effects.map((e) => parseEffect(ctx, e));
  return insertItem(ctx, a.shot_id, it, undefined, a.index);
}
defOp({ name: "add_adjustment_layer", group: "effects", doc: "Adjustment layer: its effects apply to everything beneath it, inside its rect/mask and time span (opacity = mix).", schema: adjSchema, run: addAdjustment });
defOp({ name: "add_effects_layer", group: "effects", doc: "Alias of add_adjustment_layer.", schema: adjSchema, run: addAdjustment });

const setAdj = z.strictObject({ item_id: idArg, effects: z.array(obj).max(32) });
function setAdjustment(ctx: OpCtx, a: z.infer<typeof setAdj>): void {
  const l = mustType(ctx.p, a.item_id, "adjustment");
  l.item.effects = a.effects.map((e) => parseEffect(ctx, e));
  ctx.modified.add(l.shot.id);
}
defOp({ name: "set_adjustment_effects", group: "effects", doc: "Replace an adjustment layer's effect stack.", schema: setAdj, run: setAdjustment });
defOp({ name: "set_effects_layer", group: "effects", doc: "Alias of set_adjustment_effects.", schema: setAdj, run: setAdjustment });

defOp({
  name: "add_effect_animation", group: "effects", doc: "Animate an effect param (fx:<type>.<param>:<effectId>; dotted paths reach into colorGrade, e.g. grade.nodes.0.primaries.exposure): from/to (absolute), keys, easing.",
  schema: z.strictObject({ ref: refName, id: z.string().optional(), effect_id: idArg, param: z.string().min(1), start_ms: msInt, end_ms: msInt.optional(), duration_ms: z.number().int().positive().optional(), from: z.union([z.number(), z.string()]).optional(), to: z.union([z.number(), z.string()]).optional(), to_delta: z.number().optional(), from_delta: z.number().optional(), ease: EasingSchema.optional(), easing: EasingSchema.optional(), keys: z.array(z.strictObject({ t: msInt, v: z.union([z.number(), z.string()]), ease: EasingSchema.optional() })).min(2).max(2000).optional(), direction: z.enum(["forward", "reverse"]).optional() }),
  run(ctx, a) {
    const f = findEffect(ctx, a.effect_id);
    const end = a.end_ms ?? (a.duration_ms !== undefined ? a.start_ms + a.duration_ms : undefined);
    if (end === undefined && !a.keys) throw new Error("give end_ms or duration_ms");
    const m: Record<string, unknown> = strip({ id: a.id ?? ctx.fresh("fxanim"), prop: `fx:${f.e.type}.${a.param}:${f.e.id}`, start_ms: a.keys ? a.keys[0].t : a.start_ms, end_ms: a.keys ? a.keys[a.keys.length - 1].t : end, from: a.from, to: a.to, from_delta: a.from_delta, to_delta: a.to_delta, ease: a.ease ?? a.easing, keys: a.keys, direction: a.direction });
    if (typeof m.to === "number" && !m.keys) m.pin = true;
    const r = MoveSchema.safeParse(m);
    if (!r.success) throw new Error(r.error.issues.map((i) => i.message).join("; "));
    const moves = f.isShot ? ((f.owner as Shot).moves ??= []) : ((f.owner as Item).moves ??= []);
    moves.push(r.data);
    ctx.modified.add(f.shot.id);
    return r.data.id;
  },
});
function findFxAnim(ctx: OpCtx, id: string): { moves: NonNullable<Item["moves"]>; i: number; shot: Shot } {
  for (const { shot } of allShots(ctx.p)) {
    const i = shot.moves?.findIndex((m) => m.id === id) ?? -1;
    if (i >= 0) return { moves: shot.moves!, i, shot };
    let hit: { moves: NonNullable<Item["moves"]>; i: number; shot: Shot } | null = null;
    walkItems(shot.items, (it) => { const j = it.moves?.findIndex((m) => m.id === id) ?? -1; if (!hit && j >= 0) hit = { moves: it.moves!, i: j, shot }; });
    if (hit) return hit;
  }
  throw new Error(`effect animation "${id}" not found`);
}
defOp({
  name: "update_effect_animation", group: "effects", doc: "Change an effect animation (or any shot lane animation: bg:*, fx:*, time_scale) by id.",
  schema: z.strictObject({ animation_id: idArg, set: z.record(z.string(), z.unknown()) }),
  run(ctx, a) {
    const h = findFxAnim(ctx, a.animation_id);
    const cur = { ...h.moves[h.i] } as Record<string, unknown>;
    for (const [k, v] of Object.entries(a.set)) { const kk = k === "easing" ? "ease" : k; if (v === null) delete cur[kk]; else cur[kk] = v; }
    if (typeof cur.to === "number" && !cur.keys) cur.pin = true;
    const r = MoveSchema.safeParse(cur);
    if (!r.success) throw new Error(r.error.issues.map((i) => i.message).join("; "));
    h.moves[h.i] = r.data;
    ctx.modified.add(h.shot.id);
  },
});
defOp({ name: "remove_effect_animation", group: "effects", doc: "Delete an effect / shot-lane animation by id.", schema: z.strictObject({ animation_id: idArg }), run(ctx, a) { const h = findFxAnim(ctx, a.animation_id); h.moves.splice(h.i, 1); ctx.modified.add(h.shot.id); } });

function scaleGrade(g: ColorGrade, k: number): ColorGrade {
  const out = structuredClone(g);
  out.mix = Math.max(0, Math.min(1, (g.mix ?? 1) * k));
  return out;
}
defOp({
  name: "apply_look", group: "effects", doc: `Apply one of 24 graded looks (colorGrade + companion effects) to a layer or shot at intensity 0–1: ${Object.keys(LOOKS).join(", ")}. replace: true swaps an existing look.`,
  schema: z.strictObject({ look: z.enum(Object.keys(LOOKS) as [string, ...string[]]), item_id: z.string().optional(), shot_id: z.string().optional(), intensity: z.number().min(0).max(1).default(1), replace: z.boolean().default(true), input: z.string().optional() }),
  run(ctx, a) {
    const o = fxOwner(ctx, a);
    const look = LOOKS[a.look];
    if (a.replace) for (let i = o.effects.length - 1; i >= 0; i--) if (o.effects[i].id.startsWith("look_")) o.effects.splice(i, 1);
    const grade = scaleGrade(look.grade, a.intensity);
    if (a.input) (grade as Record<string, unknown>).input = a.input;
    const made: string[] = [];
    const g = parseEffect(ctx, { id: ctx.fresh(`look_${a.look.replace(/-/g, "_")}`), type: "colorGrade", params: { grade } });
    o.effects.push(g); made.push(g.id);
    for (const ex of look.extra ?? []) {
      const params = structuredClone(ex.params) as Record<string, unknown>;
      for (const k of ["intensity", "amount"]) if (typeof params[k] === "number") params[k] = (params[k] as number) * a.intensity;
      const e = parseEffect(ctx, { id: ctx.fresh(`look_${ex.type}`), type: ex.type, params });
      o.effects.push(e); made.push(e.id);
    }
    ctx.info.effect_ids = made;
    ctx.modified.add(o.shot.id);
    return made[0];
  },
});

defOp({
  name: "track_grade_window", group: "effects", doc: "Track a colorGrade power window over a video (planar template tracker on real frames): effect_id + node/window index, source video layer, start_ms..end_ms (shot-local), step_ms. Writes window.track keys (x, y, scale) so the window follows the subject.",
  schema: z.strictObject({ effect_id: idArg, node: z.number().int().min(0).max(7).default(0), window: z.number().int().min(0).max(7).default(0), video_item_id: idArg, start_ms: msInt.optional(), end_ms: msInt.optional(), step_ms: z.number().int().min(20).max(1000).default(100) }),
  async run(ctx, a) {
    const f = findEffect(ctx, a.effect_id);
    if (f.e.type !== "colorGrade") throw new Error(`effect "${a.effect_id}" is a ${f.e.type}, not colorGrade`);
    const grade = (f.e.params.grade ?? {}) as ColorGrade;
    const win = grade.nodes?.[a.node]?.windows?.[a.window];
    if (!win) throw new Error(`colorGrade "${a.effect_id}" has no nodes[${a.node}].windows[${a.window}]`);
    const v = mustType(ctx.p, a.video_item_id, "video");
    if (v.shot !== f.shot) throw new Error("the video must be in the same shot as the grade");
    const vi = v.item as VideoItem;
    const t0 = Math.max(vi.start_ms, a.start_ms ?? vi.start_ms), t1 = Math.min(vi.end_ms, a.end_ms ?? vi.end_ms);
    if (t1 - t0 < a.step_ms) throw new Error("tracking span too short");
    const times: number[] = [];
    for (let t = t0; t <= t1 && times.length < 2000; t += a.step_ms) times.push(t);
    const srcTimes = times.map((t) => videoSourceMs(vi, t));
    // window is in stage-normalized coords (0..1); map to source pixels through the layer rect
    const probe = await ctx.oracle.probe(vi.src);
    const sw = probe.width ?? ctx.p.stage.width, sh = probe.height ?? ctx.p.stage.height;
    const W = ctx.p.stage.width, H = ctx.p.stage.height;
    const lw = vi.w ?? W, lh = vi.h ?? H;
    const fit = vi.fit ?? "cover";
    const k = fit === "fill" ? 1 : fit === "cover" ? Math.max(lw / sw, lh / sh) : Math.min(lw / sw, lh / sh);
    const ox = vi.x + (lw - sw * (fit === "fill" ? lw / sw : k)) / 2, oy = vi.y + (lh - sh * (fit === "fill" ? lh / sh : k)) / 2;
    const kx = fit === "fill" ? lw / sw : k, ky = fit === "fill" ? lh / sh : k;
    const toSrc = (px: number, py: number) => ({ x: (px - ox) / kx, y: (py - oy) / ky });
    const c = toSrc(win.x * W, win.y * H);
    const region = { x: c.x - (win.w * W) / kx / 2, y: c.y - (win.h * H) / ky / 2, w: (win.w * W) / kx, h: (win.h * H) / ky };
    const tr = await ctx.oracle.track(vi.src, region, srcTimes, { w: sw, h: sh });
    win.track = tr.map((p, i) => ({ t: times[i], x: Number(((ox + p.x * kx) / W).toFixed(5)), y: Number(((oy + p.y * ky) / H).toFixed(5)), scale: Number(p.scale.toFixed(4)) }));
    f.e.params.grade = grade;
    validateEffect(f.e, ctx.p.custom_effects);
    ctx.info.keys = win.track.length;
    ctx.modified.add(f.shot.id);
  },
});

const ctlSchema = z.array(z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9_]*$/), type: z.enum(["float", "color", "vec2", "bool"]), default: z.union([z.number(), z.string(), z.boolean(), z.tuple([z.number(), z.number()])]), min: z.number().optional(), max: z.number().optional() })).max(16);
defOp({
  name: "create_custom_effect", group: "effects", doc: "Live custom GPU effect: GLSL ES 3.00 body defining `vec4 effect(vec2 uv)` (sample the input with src(uv); u_time, u_resolution, u_<control>, map_<socket>(uv)); ≤16 controls (float|color|vec2|bool), ≤3 map sockets. Compiled & validated now; then use type cx_<name> in any effect stack.",
  schema: z.strictObject({ id: z.string().regex(/^cx_[a-z0-9_]+$/), name: z.string().optional(), glsl: z.string().min(10), controls: ctlSchema.default([]), maps: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)).max(3).default([]) }),
  async run(ctx, a) {
    if (ctx.p.custom_effects.some((c) => c.id === a.id)) throw new Error(`custom effect "${a.id}" exists (use update_custom_effect)`);
    if (a.id.slice(3) in EFFECTS) throw new Error("custom effect name collides with a built-in");
    const err = await ctx.oracle.validateGlsl(a.glsl, a.controls, a.maps);
    if (err) throw new Error(`GLSL compile error: ${err}`);
    ctx.p.custom_effects.push(CustomEffectSchema.parse(a));
    return a.id;
  },
});
defOp({
  name: "update_custom_effect", group: "effects", doc: "Change a custom effect's GLSL / controls / maps (recompiled and validated; existing uses are re-checked).",
  schema: z.strictObject({ id: z.string().regex(/^cx_[a-z0-9_]+$/), name: z.string().optional(), glsl: z.string().min(10).optional(), controls: ctlSchema.optional(), maps: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)).max(3).optional() }),
  async run(ctx, a) {
    const i = ctx.p.custom_effects.findIndex((c) => c.id === a.id);
    if (i < 0) throw new Error(`custom effect "${a.id}" not found`);
    const next = CustomEffectSchema.parse({ ...ctx.p.custom_effects[i], ...strip(a as Record<string, unknown>) });
    const err = await ctx.oracle.validateGlsl(next.glsl, next.controls, next.maps);
    if (err) throw new Error(`GLSL compile error: ${err}`);
    ctx.p.custom_effects[i] = next;
  },
});
defOp({
  name: "remove_custom_effect", group: "effects", doc: "Delete a custom effect (fails while any stack uses it unless remove_uses: true).",
  schema: z.strictObject({ id: z.string(), remove_uses: z.boolean().optional() }),
  run(ctx, a) {
    const i = ctx.p.custom_effects.findIndex((c) => c.id === a.id);
    if (i < 0) throw new Error(`custom effect "${a.id}" not found`);
    let uses = 0;
    for (const { shot } of allShots(ctx.p)) {
      const strip2 = (l?: Effect[]) => { if (!l) return l; const n = l.filter((e) => e.type !== a.id); uses += l.length - n.length; return n; };
      shot.effects = strip2(shot.effects);
      walkItems(shot.items, (it) => { it.effects = strip2(it.effects); });
    }
    if (uses && !a.remove_uses) throw new Error(`custom effect "${a.id}" is used ${uses}× (pass remove_uses: true)`);
    ctx.p.custom_effects.splice(i, 1);
  },
});
