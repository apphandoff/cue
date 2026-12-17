// cue v0.2 — §3.8 animation, curves, springs, presets · §3.9 camera rig & speed cuts · bind_signal / unbind_signal.
import { z } from "zod";
import { fitKeyframes, numLane, laneAt } from "../math.js";
import { itemLane, shotLane } from "../lanes.js";
import { isColor } from "../color.js";
import {
  BindingSchema, CAMERA_CHANNELS, CameraCutSchema, CameraMoveSchema, CameraRestSchema, EasingSchema, FFT_BANDS, MoveSchema, SHAKE_VARIANTS, SIGNAL_SOURCES, SpeedCutSchema, allShots, walkItems,
  type Binding, type Easing, type Item, type Move, type Shot, type Sound,
} from "../schema.js";
import { defOp, findShot, findMove, mustItem, mustSound, idArg, msInt, refName, type OpCtx } from "../ops-core.js";
import { strip } from "./layers.js";

const easingArg = EasingSchema.optional();

/** Owner of a lane: item, shot or sound. */
type Owner = { kind: "item"; item: Item; shot: Shot } | { kind: "shot"; shot: Shot } | { kind: "sound"; sound: Sound };
function ownerOf(ctx: OpCtx, a: { item_id?: string; shot_id?: string; sound_id?: string }): Owner {
  const n = [a.item_id, a.shot_id, a.sound_id].filter(Boolean).length;
  if (n !== 1) throw new Error("give exactly one of item_id, shot_id, sound_id");
  if (a.item_id) { const l = mustItem(ctx.p, a.item_id); return { kind: "item", item: l.item, shot: l.shot }; }
  if (a.shot_id) return { kind: "shot", shot: findShot(ctx.p, a.shot_id) };
  return { kind: "sound", sound: mustSound(ctx.p, a.sound_id!) };
}
function movesOf(o: Owner): Move[] {
  if (o.kind === "item") return (o.item.moves ??= []);
  if (o.kind === "shot") return (o.shot.moves ??= []);
  return (o.sound.moves ??= []);
}
function touchOwner(ctx: OpCtx, o: Owner): void { if (o.kind !== "sound") ctx.modified.add(o.shot.id); }
function laneKind(o: Owner, prop: string): "number" | "color" {
  if (o.kind === "item") return prop === "position" ? "number" : itemLane(o.item, prop).kind;
  if (o.kind === "shot") return shotLane(o.shot, prop).kind;
  if (prop !== "volume" && prop !== "pan") throw new Error(`sounds animate only "volume" or "pan"`);
  return "number";
}

const pathArg = z.strictObject({
  points: z.array(z.tuple([z.number(), z.number()])).min(2).max(512).optional(), d: z.string().optional(), follow_item_id: z.string().optional(),
  orient: z.boolean().optional(), orient_offset_deg: z.number().optional(), closed: z.boolean().optional(),
  control: z.tuple([z.number(), z.number()]).optional(), to: z.tuple([z.number(), z.number()]).optional(),
});
const animFields = {
  prop: z.string().min(1), start_ms: msInt.optional(), end_ms: msInt.optional(), duration_ms: z.number().int().nonnegative().optional(),
  from_delta: z.number().optional(), to_delta: z.number().optional(), from: z.union([z.number(), z.string()]).optional(), to: z.union([z.number(), z.string()]).optional(),
  pin: z.boolean().optional(), ease: easingArg, easing: easingArg, direction: z.enum(["forward", "reverse"]).optional(),
  keys: z.array(z.strictObject({ t: msInt, v: z.union([z.number(), z.string()]), ease: easingArg })).min(2).max(2000).optional(),
  path: pathArg.optional(),
};

function buildMove(ctx: OpCtx, o: Owner, a: z.infer<z.ZodObject<typeof animFields>> & { id?: string }, existing?: Move): Move {
  const start = a.start_ms ?? existing?.start_ms ?? (o.kind === "item" ? o.item.start_ms : 0);
  const end = a.end_ms ?? (a.duration_ms !== undefined ? start + a.duration_ms : existing?.end_ms);
  if (end === undefined) throw new Error("give end_ms or duration_ms");
  const kind = laneKind(o, a.prop);
  const m: Record<string, unknown> = { ...(existing ?? {}), id: a.id ?? existing?.id ?? ctx.fresh("anim"), prop: a.prop, start_ms: start, end_ms: end };
  for (const k of ["from_delta", "to_delta", "from", "to", "pin", "direction", "keys"] as const) if (a[k] !== undefined) m[k] = a[k];
  const e = a.ease ?? a.easing;
  if (e !== undefined) m.ease = e;
  // color lanes: absolute colors; numeric "to" without pin is promoted to pin
  if (kind === "color") {
    if (typeof m.to !== "string" && !m.keys) throw new Error(`color lane "${a.prop}" needs "to" as a color`);
    if (typeof m.to === "string" && !m.to.startsWith("$") && !isColor(m.to)) throw new Error(`"${m.to}" is not a color`);
    delete m.pin;
  } else if (typeof m.to === "number" && !m.keys) m.pin = true;
  if (a.path) {
    const p = { ...a.path } as Record<string, unknown>;
    if (a.path.control || a.path.to) {
      if (!(a.path.control && a.path.to)) throw new Error("path.control needs path.to (and vice versa)");
      if (o.kind !== "item") throw new Error("paths animate layers");
      const x0 = numLane(o.item, "x", start), y0 = numLane(o.item, "y", start);
      p.d = `M ${x0} ${y0} Q ${a.path.control[0]} ${a.path.control[1]} ${a.path.to[0]} ${a.path.to[1]}`;
      delete p.control; delete p.to;
    }
    m.path = strip(p);
    m.prop = "position";
  }
  if (m.keys) { const ks = m.keys as Array<{ t: number }>; m.start_ms = ks[0].t; m.end_ms = ks[ks.length - 1].t; }
  const r = MoveSchema.safeParse(m);
  if (!r.success) throw new Error(r.error.issues.map((i) => i.message).join("; "));
  if (o.kind === "shot" && r.data.prop.startsWith("camera:")) throw new Error("animate the camera with add_camera_move (camera:* lanes are bindable with bind_signal)");
  if (r.data.ease && typeof r.data.ease === "object" && "preset" in r.data.ease && !(r.data.ease.preset in ctx.p.easing_presets)) throw new Error(`easing preset "${r.data.ease.preset}" not found (have: ${Object.keys(ctx.p.easing_presets).join(", ") || "none"})`);
  return r.data;
}

defOp({
  name: "add_animation", group: "animation", doc: "Animate any of the 75+ lanes of a layer / shot (bg:*, fx:*, time_scale) / sound (volume, pan): from/to deltas, absolute pin, colors (OkLab), keys, spatial path (points | d | follow_item_id | control+to), easing (19 names, bezier, multi-knot with jump_y, physics or designer spring, preset), direction forward|reverse.",
  schema: z.strictObject({ ref: refName, id: z.string().optional(), item_id: z.string().optional(), shot_id: z.string().optional(), sound_id: z.string().optional(), ...animFields }),
  run(ctx, a) {
    const o = ownerOf(ctx, a);
    const m = buildMove(ctx, o, a);
    movesOf(o).push(m);
    touchOwner(ctx, o);
    return m.id;
  },
});
defOp({ name: "add_move", group: "animation", doc: "Alias of add_animation (v0.1 name).", schema: z.strictObject({ ref: refName, id: z.string().optional(), item_id: z.string().optional(), shot_id: z.string().optional(), sound_id: z.string().optional(), ...animFields }), run(ctx, a) { const o = ownerOf(ctx, a); const m = buildMove(ctx, o, a); movesOf(o).push(m); touchOwner(ctx, o); return m.id; } });

defOp({
  name: "update_animation", group: "animation", doc: "Change any field of an animation by id (null deletes optional fields).",
  schema: z.strictObject({ animation_id: idArg, set: z.record(z.string(), z.unknown()).optional(), ...Object.fromEntries(Object.entries(animFields).map(([k, v]) => [k, (v as z.ZodType).nullable().optional()])) as Record<string, z.ZodType> }),
  run(ctx, a) {
    const hit = findMove(ctx.p, a.animation_id as string);
    const i = hit.moves.findIndex((m) => m.id === a.animation_id);
    const cur = { ...hit.moves[i] } as Record<string, unknown>;
    const patchIn = { ...((a.set as Record<string, unknown>) ?? {}), ...Object.fromEntries(Object.entries(a).filter(([k]) => k !== "animation_id" && k !== "set")) };
    for (const [k, v] of Object.entries(patchIn)) { if (v === undefined) continue; const kk = k === "easing" ? "ease" : k; if (v === null) delete cur[kk]; else cur[kk] = v; }
    if (patchIn.duration_ms !== undefined && patchIn.duration_ms !== null && patchIn.end_ms === undefined) cur.end_ms = (cur.start_ms as number) + (patchIn.duration_ms as number);
    delete cur.duration_ms;
    if (patchIn.start_ms !== undefined && patchIn.end_ms === undefined && patchIn.duration_ms === undefined) cur.end_ms = (cur.start_ms as number) + (hit.moves[i].end_ms - hit.moves[i].start_ms);
    if (typeof cur.to === "number" && !cur.keys && cur.prop !== "position") cur.pin = true;
    const r = MoveSchema.safeParse(cur);
    if (!r.success) throw new Error(r.error.issues.map((x) => x.message).join("; "));
    hit.moves[i] = r.data;
    if (hit.shot) ctx.modified.add(hit.shot.id);
  },
});
defOp({
  name: "remove_animation", group: "animation", doc: "Delete an animation by id.",
  schema: z.strictObject({ animation_id: idArg }),
  run(ctx, a) { const hit = findMove(ctx.p, a.animation_id); hit.moves.splice(hit.moves.findIndex((m) => m.id === a.animation_id), 1); if (hit.shot) ctx.modified.add(hit.shot.id); },
});
defOp({ name: "delete_move", group: "animation", doc: "Alias of remove_animation (v0.1 name).", schema: z.strictObject({ move_id: idArg }), run(ctx, a) { const hit = findMove(ctx.p, a.move_id); hit.moves.splice(hit.moves.findIndex((m) => m.id === a.move_id), 1); if (hit.shot) ctx.modified.add(hit.shot.id); } });

const STATIC_FIELD: Record<string, string> = { x: "x", y: "y", z: "z", w: "w", h: "h", opacity: "opacity", rotation_deg: "rotation_deg", rotation_x_deg: "rotation_x_deg", rotation_y_deg: "rotation_y_deg", scale_x: "scale_x", scale_y: "scale_y", skew_x_deg: "skew_x_deg", skew_y_deg: "skew_y_deg", size: "size", letter_spacing: "letter_spacing", line_height: "line_height", word_spacing: "word_spacing", weight: "weight", radius: "radius", color: "color", fill_color: "fill" };

defOp({
  name: "set_keyframes", group: "animation", doc: "Fit 2–2000 absolute samples [{t,v}] (e.g. tracked or hand-drawn data) into a compact monotone-cubic keyframe animation within tolerance; returns max_error. replace drops other animations on the lane in that span (or all); bake_rest sets the layer's static value to the first sample.",
  schema: z.strictObject({ ref: refName, item_id: z.string().optional(), shot_id: z.string().optional(), sound_id: z.string().optional(), prop: z.string().min(1), samples: z.array(z.strictObject({ t: msInt, v: z.union([z.number(), z.string()]) })).min(2).max(2000), replace: z.union([z.boolean(), z.literal("all")]).optional(), bake_rest: z.boolean().optional(), tolerance: z.number().nonnegative().optional() }),
  run(ctx, a) {
    const o = ownerOf(ctx, a);
    const kind = laneKind(o, a.prop);
    const s = [...a.samples].sort((p, q) => p.t - q.t).filter((p, i, arr) => i === 0 || p.t > arr[i - 1].t);
    if (s.length < 2) throw new Error("need ≥2 samples with distinct t");
    if (s.some((p) => (kind === "number") !== (typeof p.v === "number"))) throw new Error(`samples for ${kind} lane "${a.prop}" must all be ${kind === "number" ? "numbers" : "colors"}`);
    let keys: Array<{ t: number; v: number | string }>;
    let maxError = 0;
    if (kind === "number") {
      const span = Math.max(...s.map((p) => p.v as number)) - Math.min(...s.map((p) => p.v as number));
      const fit = fitKeyframes(s as Array<{ t: number; v: number }>, a.tolerance ?? Math.max(1e-4, span * 0.002));
      keys = fit.keys; maxError = fit.maxError;
    } else keys = s;
    const moves = movesOf(o);
    const t0 = keys[0].t, t1 = keys[keys.length - 1].t;
    if (a.replace) {
      for (let i = moves.length - 1; i >= 0; i--) if (moves[i].prop === a.prop && (a.replace === "all" || (moves[i].start_ms < t1 && moves[i].end_ms > t0))) moves.splice(i, 1);
    }
    if (a.bake_rest && o.kind === "item") {
      const f = STATIC_FIELD[a.prop];
      if (!f) throw new Error(`bake_rest: lane "${a.prop}" has no static field`);
      (o.item as Record<string, unknown>)[f] = keys[0].v;
    }
    const m = MoveSchema.parse({ id: ctx.fresh("keys"), prop: a.prop, start_ms: t0, end_ms: t1, ease: "linear", keys: kind === "color" ? keys.map((k) => ({ ...k, ease: "linear" })) : keys });
    moves.push(m);
    ctx.info.max_error = Number(maxError.toFixed(6));
    ctx.info.keys = keys.length;
    touchOwner(ctx, o);
    return m.id;
  },
});

defOp({
  name: "copy_motion_style", group: "animation", doc: "Copy a layer's animations (+ entrance/exit, group anims) onto other layers, re-timed to each target's in point (+ offset_ms, stagger_ms per target). mode replace|append.",
  schema: z.strictObject({ from_item_id: idArg, to_item_ids: z.array(idArg).min(1), offset_ms: z.number().int().optional(), stagger_ms: z.number().int().nonnegative().optional(), props: z.array(z.string()).optional(), include_kinetic: z.boolean().default(true), mode: z.enum(["replace", "append"]).default("replace") }),
  run(ctx, a) {
    const src = mustItem(ctx.p, a.from_item_id).item;
    const srcMoves = (src.moves ?? []).filter((m) => !/:/.test(m.prop) && (!a.props || a.props.includes(m.prop)) && !m.path?.follow_item_id);
    a.to_item_ids.forEach((id, i) => {
      const l = mustItem(ctx.p, id);
      const d = l.item.start_ms - src.start_ms + (a.offset_ms ?? 0) + (a.stagger_ms ?? 0) * i;
      const props = new Set(srcMoves.map((m) => m.prop));
      if (a.mode === "replace") l.item.moves = (l.item.moves ?? []).filter((m) => !props.has(m.prop));
      const shifted = srcMoves.map((m) => ({ ...structuredClone(m), id: ctx.fresh("anim"), start_ms: Math.max(0, m.start_ms + d), end_ms: Math.max(m.ease === "hold" ? 0 : 1, m.end_ms + d), keys: m.keys?.map((k) => ({ ...k, t: Math.max(0, k.t + d) })) }));
      for (const m of shifted) if (m.prop !== "position") itemLane(l.item, m.prop);
      l.item.moves = [...(l.item.moves ?? []), ...shifted];
      if (!l.item.moves.length) delete l.item.moves;
      if (a.include_kinetic) { if (src.entrance) l.item.entrance = structuredClone(src.entrance); if (src.exit) l.item.exit = structuredClone(src.exit); }
      ctx.modified.add(l.shot.id);
    });
  },
});

type Tpl = (it: Item, s: number, d: number, k: number) => Array<Partial<Move> & { prop: string }>;
const TEMPLATES: Record<string, { doc: string; build: Tpl }> = {
  "pop-in": { doc: "scale 0.6→1 overshoot spring + fade", build: (it, s, d, k) => [{ prop: "scale", start_ms: s, end_ms: s + d, from_delta: -0.4 * k, to_delta: 0, ease: { spring: { bounce: 0.35, bounces: 2 } } }, { prop: "opacity", start_ms: s, end_ms: s + Math.round(d * 0.4), from: 0, to: it.opacity ?? 1, pin: true, ease: "ease-out" }] },
  "slide-up": { doc: "rise 60px + fade, expo-out", build: (it, s, d, k) => [{ prop: "y", start_ms: s, end_ms: s + d, from_delta: 60 * k, to_delta: 0, ease: "expo-out" }, { prop: "opacity", start_ms: s, end_ms: s + Math.round(d * 0.6), from: 0, to: it.opacity ?? 1, pin: true, ease: "ease-out" }] },
  "slide-in-left": { doc: "enter from the left 200px", build: (it, s, d, k) => [{ prop: "x", start_ms: s, end_ms: s + d, from_delta: -200 * k, to_delta: 0, ease: "expo-out" }, { prop: "opacity", start_ms: s, end_ms: s + Math.round(d * 0.5), from: 0, to: it.opacity ?? 1, pin: true }] },
  "drop-bounce": { doc: "fall from above with a bouncy landing", build: (_it, s, d, k) => [{ prop: "y", start_ms: s, end_ms: s + d, from_delta: -320 * k, to_delta: 0, ease: "bounce" }] },
  "spin-in": { doc: "rotate -180→0 while scaling up", build: (_it, s, d, k) => [{ prop: "rotation_deg", start_ms: s, end_ms: s + d, from_delta: -180 * k, to_delta: 0, ease: "expo-out" }, { prop: "scale", start_ms: s, end_ms: s + d, from_delta: -1, to_delta: 0, ease: "expo-out" }] },
  "blur-in": { doc: "blur 24→0 + fade", build: (it, s, d, k) => [{ prop: "blur", start_ms: s, end_ms: s + d, from_delta: 24 * k, to_delta: 0, ease: "ease-out" }, { prop: "opacity", start_ms: s, end_ms: s + d, from: 0, to: it.opacity ?? 1, pin: true, ease: "ease-out" }] },
  "zoom-out": { doc: "settle from 1.25× to 1×", build: (_it, s, d, k) => [{ prop: "scale", start_ms: s, end_ms: s + d, from_delta: 0.25 * k, to_delta: 0, ease: "expo-out" }] },
  "whip-in": { doc: "fast horizontal whip with motion-blur-friendly skew", build: (_it, s, d, k) => [{ prop: "x", start_ms: s, end_ms: s + d, from_delta: 900 * k, to_delta: 0, ease: "expo-out" }, { prop: "skew_x_deg", start_ms: s, end_ms: s + d, from_delta: -18 * k, to_delta: 0, ease: "expo-out" }] },
  float: { doc: "gentle vertical bob for the layer's life", build: (it, _s, _d, k) => { const out: Array<Partial<Move> & { prop: string }> = []; const per = 1800; for (let t = it.start_ms, i = 0; t + per <= it.end_ms; t += per, i++) out.push({ prop: "y", start_ms: t, end_ms: t + per, from_delta: 0, to_delta: 0, keys: [{ t, v: 0 }, { t: t + per / 2, v: -12 * k }, { t: t + per, v: 0 }] as never }); return out.map((m) => ({ ...m, keys: (m.keys as unknown as Array<{ t: number; v: number }>).map((kk) => ({ ...kk, v: it.y + kk.v })) as never, from_delta: undefined, to_delta: undefined })); } },
  pulse: { doc: "scale breathe 1→1.06→1 every 900ms", build: (it, _s, _d, k) => { const out: Array<Partial<Move> & { prop: string }> = []; const per = 900; const base = it.scale_x ?? 1; for (let t = it.start_ms; t + per <= it.end_ms; t += per) out.push({ prop: "scale", start_ms: t, end_ms: t + per, keys: [{ t, v: base }, { t: t + per / 2, v: base + 0.06 * k }, { t: t + per, v: base }] as never }); return out; } },
  wiggle: { doc: "quick rotational wiggle (attention)", build: (it, s, d, k) => { const n = 6; const keys = Array.from({ length: n + 1 }, (_, i) => ({ t: s + Math.round((d * i) / n), v: (it.rotation_deg ?? 0) + (i === 0 || i === n ? 0 : (i % 2 ? 8 : -8) * k * (1 - i / n)) })); return [{ prop: "rotation_deg", start_ms: s, end_ms: s + d, keys: keys as never }]; } },
  "fade-out": { doc: "fade to 0 at the end of the layer", build: (it, _s, d) => [{ prop: "opacity", start_ms: it.end_ms - d, end_ms: it.end_ms, from: it.opacity ?? 1, to: 0, pin: true, ease: "ease-in" }] },
  "ken-burns": { doc: "slow push-in 1→1.12 across the layer", build: (it, _s, _d, k) => [{ prop: "scale", start_ms: it.start_ms, end_ms: it.end_ms, from_delta: 0, to_delta: 0.12 * k, ease: "linear" }] },
};
defOp({
  name: "apply_template_motion", group: "animation", doc: `Apply a named motion template to layers (with stagger): ${Object.entries(TEMPLATES).map(([k, v]) => `${k} (${v.doc})`).join("; ")}. intensity scales the distances.`,
  schema: z.strictObject({ item_ids: z.array(idArg).min(1), template: z.enum(Object.keys(TEMPLATES) as [string, ...string[]]), start_ms: msInt.optional(), duration_ms: z.number().int().positive().optional(), stagger_ms: z.number().int().nonnegative().optional(), intensity: z.number().positive().max(4).optional() }),
  run(ctx, a) {
    const tpl = TEMPLATES[a.template];
    a.item_ids.forEach((id, i) => {
      const l = mustItem(ctx.p, id);
      const s = (a.start_ms ?? l.item.start_ms) + (a.stagger_ms ?? 0) * i;
      const d = a.duration_ms ?? (a.template === "fade-out" ? 400 : 700);
      for (const part of tpl.build(l.item, s, d, a.intensity ?? 1)) {
        const st = Math.max(l.item.start_ms, part.start_ms ?? s), en = Math.min(l.item.end_ms, part.end_ms ?? s + d);
        if (en <= st) continue;
        const raw = strip({ ...part, id: ctx.fresh(a.template.replace(/-/g, "_")), start_ms: st, end_ms: en, ease: part.ease ?? "ease-in-out" } as Record<string, unknown>);
        if (raw.keys) { const ks = (raw.keys as Array<{ t: number; v: number }>).filter((kk) => kk.t >= st && kk.t <= en); if (ks.length < 2) continue; ks[0].t = st; ks[ks.length - 1].t = en; raw.keys = ks; }
        itemLane(l.item, part.prop);
        l.item.moves = [...(l.item.moves ?? []), MoveSchema.parse(raw)];
      }
      ctx.modified.add(l.shot.id);
    });
  },
});

defOp({
  name: "save_easing_preset", group: "animation", doc: "Save a named easing (any form: name, bezier, knots with jump_y, spring) for reuse as {preset: name}.",
  schema: z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9_-]*$/), easing: EasingSchema }),
  run(ctx, a) { if (typeof a.easing === "object" && !Array.isArray(a.easing) && "preset" in a.easing) throw new Error("a preset cannot reference another preset"); ctx.p.easing_presets[a.name] = a.easing as Easing; },
});
function usesPreset(v: unknown, name: string): boolean {
  if (!v || typeof v !== "object") return false;
  if (!Array.isArray(v) && (v as Record<string, unknown>).preset === name) return true;
  return Object.values(v as Record<string, unknown>).some((x) => usesPreset(x, name));
}
defOp({
  name: "delete_easing_preset", group: "animation", doc: "Delete an easing preset (fails while animations use it unless replace_with is given).",
  schema: z.strictObject({ name: z.string(), replace_with: EasingSchema.optional() }),
  run(ctx, a) {
    if (!(a.name in ctx.p.easing_presets)) throw new Error(`easing preset "${a.name}" not found`);
    const inUse = usesPreset({ shots: ctx.p.shots, comps: ctx.p.comps, sounds: ctx.p.sounds, components: ctx.p.components }, a.name);
    if (inUse && !a.replace_with) throw new Error(`preset "${a.name}" is in use (pass replace_with)`);
    if (inUse) {
      const swap = (v: unknown): unknown => { if (Array.isArray(v)) return v.map(swap); if (v && typeof v === "object") { if ((v as Record<string, unknown>).preset === a.name) return structuredClone(a.replace_with); for (const k of Object.keys(v)) (v as Record<string, unknown>)[k] = swap((v as Record<string, unknown>)[k]); } return v; };
      swap(ctx.p.shots); swap(ctx.p.comps); swap(ctx.p.sounds); swap(ctx.p.components);
    }
    delete ctx.p.easing_presets[a.name];
  },
});

// ───────────── §3.9 camera ─────────────

const camChannelArgs = {
  x: z.number().optional(), y: z.number().optional(), zoom: z.number().positive().optional(), dolly: z.number().optional(), roll_deg: z.number().optional(),
  orbit_x_deg: z.number().optional(), orbit_y_deg: z.number().min(-85).max(85).optional(), pan_deg: z.number().optional(), tilt_deg: z.number().min(-85).max(85).optional(),
  shake: z.number().min(0).max(1).optional(), fov_deg: z.number().min(10).max(120).optional(),
};

defOp({
  name: "set_camera_rest", group: "camera", doc: "Resting camera pose for a shot: x, y, zoom, dolly, roll/orbit/pan/tilt, shake 0–1 + shake_variant (11) + shake_speed + shake_seed, fov_deg, mode zoom|dolly|dollyzoom. null clears a field.",
  schema: z.strictObject({ shot_id: idArg, ...Object.fromEntries(Object.entries(camChannelArgs).map(([k, v]) => [k, (v as z.ZodType).nullable()])) as Record<string, z.ZodType>, mode: z.enum(["zoom", "dolly", "dollyzoom"]).nullable().optional(), shake_variant: z.enum(SHAKE_VARIANTS).nullable().optional(), shake_speed: z.number().min(0.25).max(3).nullable().optional(), shake_seed: z.number().int().nullable().optional(), rotation_deg: z.number().optional() }),
  run(ctx, a) {
    const s = findShot(ctx.p, a.shot_id as string);
    const rest = { ...s.camera.rest } as Record<string, unknown>;
    for (const [k, v] of Object.entries(a)) { if (k === "shot_id" || v === undefined) continue; const kk = k === "rotation_deg" ? "roll_deg" : k; if (v === null) delete rest[kk]; else rest[kk] = v; }
    s.camera.rest = CameraRestSchema.parse(rest);
    ctx.modified.add(s.id);
  },
});
defOp({ name: "set_camera", group: "camera", doc: "Alias of set_camera_rest (v0.1 name; accepts rest:{…}).", schema: z.strictObject({ shot_id: idArg, rest: z.record(z.string(), z.unknown()) }), run(ctx, a) { const s = findShot(ctx.p, a.shot_id); const r = { ...a.rest }; if (r.rotation_deg !== undefined) { r.roll_deg = r.rotation_deg; delete r.rotation_deg; } s.camera.rest = CameraRestSchema.parse({ ...s.camera.rest, ...r }); ctx.modified.add(s.id); } });

function camMove(a: Record<string, unknown>, existing?: Record<string, unknown>): Record<string, unknown> {
  const m: Record<string, unknown> = { ...(existing ?? {}) };
  for (const [k, v] of Object.entries(a)) {
    if (v === undefined || k === "shot_id" || k === "ref" || k === "camera_move_id" || k === "duration_ms") continue;
    const kk = k === "easing" ? "ease" : (CAMERA_CHANNELS as readonly string[]).includes(k) ? `to_${k}` : k === "rotation_deg" ? "to_roll_deg" : k === "to_rotation_deg" ? "to_roll_deg" : k;
    if (v === null) delete m[kk]; else m[kk] = v;
  }
  if (a.duration_ms !== undefined && a.duration_ms !== null) m.end_ms = (m.start_ms as number) + (a.duration_ms as number);
  return m;
}
const camMoveArgs = {
  start_ms: msInt.optional(), end_ms: msInt.optional(), duration_ms: z.number().int().positive().optional(), ease: easingArg, easing: easingArg,
  mode: z.enum(["zoom", "dolly", "dollyzoom"]).optional(), ...camChannelArgs,
  to_x: z.number().optional(), to_y: z.number().optional(), to_zoom: z.number().positive().optional(), to_dolly: z.number().optional(), to_roll_deg: z.number().optional(), to_orbit_x_deg: z.number().optional(), to_orbit_y_deg: z.number().min(-85).max(85).optional(), to_pan_deg: z.number().optional(), to_tilt_deg: z.number().min(-85).max(85).optional(), to_shake: z.number().min(0).max(1).optional(), to_fov_deg: z.number().min(10).max(120).optional(),
  shake_from: z.number().min(0).max(1).optional(), shake_variant: z.enum(SHAKE_VARIANTS).optional(), shake_speed: z.number().min(0.25).max(3).optional(),
  align: z.string().optional(), align_from: z.string().optional(),
  channels: z.record(z.string(), z.strictObject({ start_ms: msInt.optional(), end_ms: msInt.optional(), ease: easingArg })).optional(),
  reset_channels: z.array(z.enum(CAMERA_CHANNELS)).optional(), rotation_deg: z.number().optional(), to_rotation_deg: z.number().optional(),
};
function findCamMove(ctx: OpCtx, id: string): { shot: Shot; i: number } {
  for (const { shot } of allShots(ctx.p)) { const i = shot.camera.moves.findIndex((m) => m.id === id); if (i >= 0) return { shot, i }; }
  throw new Error(`camera move "${id}" not found`);
}
defOp({
  name: "add_camera_move", group: "camera", doc: "Eased camera move: target channels (x, y, zoom, dolly, roll_deg, orbit_x/y_deg, pan_deg, tilt_deg, shake, fov_deg — plain or to_* names), mode dolly|zoom|dollyzoom, shake_from, shake_variant (11), shake_speed, align/align_from (frame a layer), per-channel channels{ch:{start_ms,end_ms,ease}}, reset_channels.",
  schema: z.strictObject({ ref: refName, id: z.string().optional(), shot_id: idArg, ...camMoveArgs }),
  run(ctx, a) {
    const s = findShot(ctx.p, a.shot_id);
    const m = camMove(a as Record<string, unknown>);
    m.id = a.id ?? ctx.fresh("cam");
    if (m.start_ms === undefined) m.start_ms = 0;
    if (m.end_ms === undefined) throw new Error("give end_ms or duration_ms");
    const r = CameraMoveSchema.safeParse(m);
    if (!r.success) throw new Error(r.error.issues.map((x) => x.message).join("; "));
    const hasTarget = Object.keys(r.data).some((k) => k.startsWith("to_") || k === "align" || k === "reset_channels" || k === "shake_from");
    if (!hasTarget) throw new Error("camera move changes nothing (give a target channel, align or reset_channels)");
    s.camera.moves.push(r.data);
    ctx.modified.add(s.id);
    return r.data.id;
  },
});
defOp({ name: "update_camera_move", group: "camera", doc: "Change any dial of a camera move by id (null deletes).", schema: z.strictObject({ camera_move_id: idArg, ...Object.fromEntries(Object.entries(camMoveArgs).map(([k, v]) => [k, (v as z.ZodType).nullable()])) as Record<string, z.ZodType> }), run(ctx, a) { const { shot, i } = findCamMove(ctx, a.camera_move_id as string); const cur = shot.camera.moves[i] as unknown as Record<string, unknown>; const m = camMove(a as Record<string, unknown>, cur); const aa = a as Record<string, unknown>; if (aa.start_ms !== undefined && aa.end_ms === undefined && aa.duration_ms === undefined) m.end_ms = (m.start_ms as number) + ((cur.end_ms as number) - (cur.start_ms as number)); const r = CameraMoveSchema.safeParse(m); if (!r.success) throw new Error(r.error.issues.map((x) => x.message).join("; ")); shot.camera.moves[i] = r.data; ctx.modified.add(shot.id); } });
defOp({ name: "remove_camera_move", group: "camera", doc: "Delete a camera move.", schema: z.strictObject({ camera_move_id: idArg }), run(ctx, a) { const { shot, i } = findCamMove(ctx, a.camera_move_id); shot.camera.moves.splice(i, 1); ctx.modified.add(shot.id); } });
defOp({ name: "delete_camera_move", group: "camera", doc: "Alias of remove_camera_move (v0.1 name).", schema: z.strictObject({ move_id: idArg }), run(ctx, a) { const { shot, i } = findCamMove(ctx, a.move_id); shot.camera.moves.splice(i, 1); ctx.modified.add(shot.id); } });

function findCut(ctx: OpCtx, id: string): { shot: Shot; i: number } {
  for (const { shot } of allShots(ctx.p)) { const i = shot.camera.cuts.findIndex((c) => c.id === id); if (i >= 0) return { shot, i }; }
  throw new Error(`camera cut "${id}" not found`);
}
defOp({
  name: "add_camera_cut", group: "camera", doc: "Instant camera re-frame at at_ms (any channels, or align to a layer) — an in-shot jump cut without a new shot.",
  schema: z.strictObject({ ref: refName, id: z.string().optional(), shot_id: idArg, at_ms: msInt, ...camChannelArgs, align: z.string().optional() }),
  run(ctx, a) {
    const s = findShot(ctx.p, a.shot_id);
    if (a.at_ms >= s.duration_ms) throw new Error(`cut at ${a.at_ms}ms is past the shot's end (${s.duration_ms}ms)`);
    const { shot_id, ref, ...rest } = a; void shot_id; void ref;
    const c = CameraCutSchema.parse(strip({ ...rest, id: a.id ?? ctx.fresh("cut") }));
    if (Object.keys(c).length <= 2) throw new Error("camera cut changes nothing (give channels or align)");
    s.camera.cuts.push(c);
    s.camera.cuts.sort((x, y) => x.at_ms - y.at_ms);
    ctx.modified.add(s.id);
    return c.id;
  },
});
defOp({ name: "update_camera_cut", group: "camera", doc: "Change a camera cut (null deletes a channel).", schema: z.strictObject({ cut_id: idArg, at_ms: msInt.optional(), ...Object.fromEntries(Object.entries(camChannelArgs).map(([k, v]) => [k, (v as z.ZodType).nullable()])) as Record<string, z.ZodType>, align: z.string().nullable().optional() }), run(ctx, a) { const { shot, i } = findCut(ctx, a.cut_id as string); const c = { ...shot.camera.cuts[i] } as Record<string, unknown>; for (const [k, v] of Object.entries(a)) { if (k === "cut_id" || v === undefined) continue; if (v === null) delete c[k]; else c[k] = v; } shot.camera.cuts[i] = CameraCutSchema.parse(c); shot.camera.cuts.sort((x, y) => x.at_ms - y.at_ms); ctx.modified.add(shot.id); } });
defOp({ name: "remove_camera_cut", group: "camera", doc: "Delete a camera cut.", schema: z.strictObject({ cut_id: idArg }), run(ctx, a) { const { shot, i } = findCut(ctx, a.cut_id); shot.camera.cuts.splice(i, 1); ctx.modified.add(shot.id); } });

const AUTO_STYLE = { calm: { hold: 1400, lead: 240 }, balanced: { hold: 900, lead: 160 }, snappy: { hold: 500, lead: 80 } };
defOp({
  name: "set_auto_camera", group: "camera", doc: "Auto camera: calm|balanced|snappy framing that pushes in (zoom 1.25–4) on each layer as it appears (or on focus_item_ids / explicit points) and eases between them. null clears.",
  schema: z.strictObject({ shot_id: idArg, style: z.enum(["calm", "balanced", "snappy"]).nullable(), zoom: z.number().min(1.25).max(4).default(1.6), focus_item_ids: z.array(idArg).optional(), points: z.array(z.strictObject({ t: msInt, zoom: z.number().positive(), x: z.number(), y: z.number() })).max(512).optional() }),
  run(ctx, a) {
    const s = findShot(ctx.p, a.shot_id);
    if (a.style === null) { delete s.camera.auto; ctx.modified.add(s.id); return; }
    const W = ctx.p.stage.width, H = ctx.p.stage.height;
    let points = a.points;
    if (!points) {
      const st = AUTO_STYLE[a.style];
      const targets: Item[] = [];
      if (a.focus_item_ids) for (const id of a.focus_item_ids) targets.push(mustItem(ctx.p, id).item);
      else for (const it of s.items) if (!(it.type === "video" && (it.w ?? 0) >= W * 0.9) && it.type !== "adjustment" && !it.hidden) targets.push(it);
      targets.sort((p, q) => p.start_ms - q.start_ms);
      points = [{ t: 0, zoom: 1, x: 0, y: 0 }];
      let last = 0;
      for (const it of targets) {
        const t = Math.max(0, it.start_ms - st.lead);
        if (t - last < st.hold && points.length > 1) continue;
        const cx = numLane(it, "x", it.start_ms + 300) + (it.w ?? 0) / 2 - W / 2, cy = numLane(it, "y", it.start_ms + 300) + (it.h ?? 0) / 2 - H / 2;
        const fit = Math.min(a.zoom, Math.max(1, Math.min(W / Math.max(1, (it.w ?? W) * 1.4), H / Math.max(1, (it.h ?? H) * 1.4))));
        points.push({ t, zoom: Number(fit.toFixed(3)), x: Math.round(cx * (1 - 1 / fit)), y: Math.round(cy * (1 - 1 / fit)) });
        last = t;
      }
      if (points.length === 1) points.push({ t: Math.round(s.duration_ms * 0.5), zoom: Math.min(a.zoom, 1.25), x: 0, y: 0 });
    }
    s.camera.auto = { style: a.style, zoom: a.zoom, points: points.slice(0, 512) };
    ctx.info.points = s.camera.auto.points.length;
    ctx.modified.add(s.id);
  },
});

defOp({
  name: "add_speed_cut", group: "camera", doc: "Speed ramp at the shot's in or out: duration_ms 200–2000, ratio 1.5–5, curve expo|snap, mode ramp (time remap) | whoosh (ramp + zoom-blur streak).",
  schema: z.strictObject({ ref: refName, shot_id: idArg, side: z.enum(["in", "out"]), duration_ms: z.number().int().min(200).max(2000), ratio: z.number().min(1.5).max(5), curve: z.enum(["expo", "snap"]).optional(), mode: z.enum(["ramp", "whoosh"]).optional() }),
  run(ctx, a) {
    const s = findShot(ctx.p, a.shot_id);
    if (a.duration_ms > s.duration_ms) throw new Error("speed cut longer than the shot");
    const list = (s.speed_cuts ?? []).filter((x) => x.side !== a.side);
    const sc = SpeedCutSchema.parse({ id: ctx.fresh("speed"), side: a.side, duration_ms: a.duration_ms, ratio: a.ratio, curve: a.curve, mode: a.mode });
    list.push(sc);
    s.speed_cuts = list;
    ctx.modified.add(s.id);
    return sc.id;
  },
});
defOp({ name: "remove_speed_cut", group: "camera", doc: "Delete a speed cut.", schema: z.strictObject({ speed_cut_id: idArg }), run(ctx, a) { for (const { shot } of allShots(ctx.p)) { const i = shot.speed_cuts?.findIndex((x) => x.id === a.speed_cut_id) ?? -1; if (i >= 0) { shot.speed_cuts!.splice(i, 1); if (!shot.speed_cuts!.length) delete shot.speed_cuts; ctx.modified.add(shot.id); return; } } throw new Error(`speed cut "${a.speed_cut_id}" not found`); } });

// ───────────── signal bus ─────────────

defOp({
  name: "bind_signal", group: "signals", doc: "Route a signal onto any numeric lane of a layer (75+ lanes, fx:*, shadow_*, fill*) or a shot (camera:*, bg:*, fx:*, time_scale): source audio_fft (band sub|bass|mid|high) | rms | beat_onsets | speech_envelope (from sound_id or the mix) | layer_prop (source_item_id + source_prop); gain, offset, clamp [min,max], smooth_ms, attack_ms, release_ms, mode add|multiply|replace.",
  schema: z.strictObject({ ref: refName, id: z.string().optional(), item_id: z.string().optional(), shot_id: z.string().optional(), prop: z.string().min(1), source: z.enum(SIGNAL_SOURCES), band: z.enum(FFT_BANDS).optional(), sound_id: z.string().optional(), source_item_id: z.string().optional(), source_prop: z.string().optional(), gain: z.number().optional(), offset: z.number().optional(), clamp: z.tuple([z.number(), z.number()]).optional(), smooth_ms: z.number().nonnegative().optional(), attack_ms: z.number().nonnegative().optional(), release_ms: z.number().nonnegative().optional(), mode: z.enum(["add", "multiply", "replace"]).optional() }),
  run(ctx, a) {
    if (!!a.item_id === !!a.shot_id) throw new Error("give exactly one of item_id or shot_id");
    const { ref, item_id, shot_id, ...rest } = a; void ref;
    const b = BindingSchema.parse(strip({ ...rest, id: a.id ?? ctx.fresh("bind") })) as Binding;
    if (b.sound_id) {
      const ok = ctx.p.sounds.some((s) => s.id === b.sound_id) || (() => { let f = false; for (const { shot } of allShots(ctx.p)) walkItems(shot.items, (it) => { if (it.id === b.sound_id && it.type === "video") f = true; }); return f; })();
      if (!ok) throw new Error(`sound "${b.sound_id}" not found (a sound id or a video layer id)`);
    }
    if (item_id) {
      const l = mustItem(ctx.p, item_id);
      const lane = itemLane(l.item, b.prop);
      if (lane.kind !== "number") throw new Error(`lane "${b.prop}" is a color; signals drive numeric lanes`);
      if (b.source === "layer_prop") { const src = mustItem(ctx.p, b.source_item_id!); if (src.shot !== l.shot) throw new Error("layer_prop source must be in the same shot"); if (src.item.id === l.item.id && b.source_prop === b.prop) throw new Error("a lane cannot drive itself"); laneAt(src.item, b.source_prop!, src.item.start_ms); }
      l.item.bindings = [...(l.item.bindings ?? []), b];
      ctx.modified.add(l.shot.id);
    } else {
      const s = findShot(ctx.p, shot_id!);
      const lane = shotLane(s, b.prop);
      if (lane.kind !== "number") throw new Error(`lane "${b.prop}" is not numeric`);
      if (b.source === "layer_prop") { const src = mustItem(ctx.p, b.source_item_id!); if (src.shot !== s) throw new Error("layer_prop source must be in the same shot"); }
      s.bindings = [...(s.bindings ?? []), b];
      ctx.modified.add(s.id);
    }
    return b.id;
  },
});
defOp({
  name: "unbind_signal", group: "signals", doc: "Remove a binding by id, or every binding on (item_id|shot_id, prop).",
  schema: z.strictObject({ binding_id: z.string().optional(), item_id: z.string().optional(), shot_id: z.string().optional(), prop: z.string().optional() }),
  run(ctx, a) {
    let removed = 0;
    for (const { shot } of allShots(ctx.p)) {
      const filt = (list: Binding[] | undefined, ownerId: string) => list?.filter((b) => { const hit = a.binding_id ? b.id === a.binding_id : (ownerId === a.item_id || ownerId === a.shot_id) && (!a.prop || b.prop === a.prop); if (hit) { removed++; ctx.modified.add(shot.id); } return !hit; });
      shot.bindings = filt(shot.bindings, shot.id);
      if (shot.bindings && !shot.bindings.length) delete shot.bindings;
      walkItems(shot.items, (it) => { it.bindings = filt(it.bindings, it.id); if (it.bindings && !it.bindings.length) delete it.bindings; });
    }
    if (!removed) throw new Error("no matching binding");
    ctx.info.removed = removed;
  },
});
