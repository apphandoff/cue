// cue v0.2 — blueprints (typed, parameterized rigs) as an atomic op.
import { z } from "zod";
import { shotOffsets } from "../math.js";
import { BrandSchema, ComponentDefSchema, CustomEffectSchema, EasingSchema, ShotSchema, SoundSchema, walkItems, type Item, type Shot } from "../schema.js";
import { defOp, msInt, refName, type OpCtx } from "../ops-core.js";
import { cloneShot, rippleGlobal, splitShotAt } from "./timeline.js";
import { remapShot } from "./time.js";
import { swapColorsDeep } from "./layers.js";

export const SLOT_TYPES = ["footage", "text", "brand", "duration_ms", "color", "number", "image", "font"] as const;
export const BlueprintSchema = z.strictObject({
  version: z.literal(1),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
  name: z.string(),
  description: z.string().optional(),
  created_at: z.string().optional(),
  stage: z.strictObject({ width: z.number(), height: z.number(), fps: z.number() }),
  shot: ShotSchema,
  sounds: z.array(SoundSchema).default([]),
  custom_effects: z.array(CustomEffectSchema).default([]),
  components: z.array(ComponentDefSchema).default([]),
  easing_presets: z.record(z.string(), EasingSchema).default({}),
  brand: BrandSchema.optional(),
  slots: z.array(z.strictObject({
    name: z.string().regex(/^[a-z][a-z0-9_]*$/), type: z.enum(SLOT_TYPES), default: z.unknown().optional(), doc: z.string().optional(),
    bind: z.array(z.strictObject({ item_id: z.string(), field: z.string() })).default([]),
  })).max(64).default([]),
});
export type Blueprint = z.infer<typeof BlueprintSchema>;

function setPath(o: Record<string, unknown>, dotted: string, v: unknown): void {
  const ks = dotted.split(".");
  let cur: Record<string, unknown> = o;
  for (let i = 0; i < ks.length - 1; i++) { if (cur[ks[i]] === undefined) cur[ks[i]] = /^\d+$/.test(ks[i + 1]) ? [] : {}; cur = cur[ks[i]] as Record<string, unknown>; }
  cur[ks[ks.length - 1]] = v;
}

/** Instantiate a blueprint into the project (pure on ctx.p). Returns the new shot id. */
export async function instantiateBlueprint(ctx: OpCtx, bp: Blueprint, slots: Record<string, unknown>, place: { index?: number; insert_at_ms?: number; after_shot_id?: string }): Promise<string> {
  for (const k of Object.keys(slots)) if (!bp.slots.some((s) => s.name === k)) throw new Error(`blueprint "${bp.slug}" has no slot "${k}" (slots: ${bp.slots.map((s) => `${s.name}:${s.type}`).join(", ") || "none"})`);
  // bring definitions along
  for (const cx of bp.custom_effects) { const cur = ctx.p.custom_effects.find((c) => c.id === cx.id); if (!cur) ctx.p.custom_effects.push(cx); else if (cur.glsl !== cx.glsl) throw new Error(`custom effect "${cx.id}" differs from the blueprint's (rename one)`); }
  for (const [k, e] of Object.entries(bp.easing_presets)) if (!(k in ctx.p.easing_presets)) ctx.p.easing_presets[k] = e;
  const compMap = new Map<string, string>();
  for (const c of bp.components) { if (ctx.p.components.some((x) => x.id === c.id)) { const nid = ctx.fresh(c.id); compMap.set(c.id, nid); ctx.p.components.push({ ...c, id: nid }); } else ctx.p.components.push(c); }
  // fresh ids
  const idMap = new Map<string, string>();
  const src = structuredClone(bp.shot);
  const before = new Map<string, Item>();
  walkItems(src.items, (it) => before.set(it.id, it));
  const shot: Shot = cloneShot(src, (p) => ctx.fresh(p));
  const oldIds: string[] = []; walkItems(src.items, (it) => oldIds.push(it.id));
  const newIds: string[] = []; walkItems(shot.items, (it) => newIds.push(it.id));
  oldIds.forEach((o, i) => idMap.set(o, newIds[i]));
  walkItems(shot.items, (it) => { if (it.type === "component" && compMap.has(it.component_id)) it.component_id = compMap.get(it.component_id)!; });
  const byId = new Map<string, Item>();
  walkItems(shot.items, (it) => byId.set(it.id, it));
  // slots
  for (const s of bp.slots) {
    const v = slots[s.name] ?? s.default;
    if (v === undefined) continue;
    switch (s.type) {
      case "duration_ms": {
        if (typeof v !== "number" || v < 100) throw new Error(`slot "${s.name}" needs a duration ≥100ms`);
        const k = v / shot.duration_ms;
        remapShot(shot, (t) => t * k, Math.round(v));
        break;
      }
      case "brand": {
        const brand = ctx.p.brand;
        if (!brand || !bp.brand) break;
        for (const [role, col] of Object.entries(bp.brand.colors)) if (brand.colors[role]) shot.items = swapColorsDeep(shot.items, col, brand.colors[role], undefined, undefined, { n: 0 }) as Item[];
        for (const [role, fam] of Object.entries(bp.brand.fonts)) if (brand.fonts[role]) walkItems(shot.items, (it) => { const r = it as Record<string, unknown>; if (r.font === fam) r.font = brand.fonts[role]; });
        break;
      }
      default: {
        if (s.type === "footage" || s.type === "image") {
          if (typeof v !== "string") throw new Error(`slot "${s.name}" (${s.type}) needs a file path`);
          const pr = await ctx.oracle.probe(v);
          if (s.type === "footage" && pr.kind !== "video") throw new Error(`slot "${s.name}" needs a video file`);
        }
        if (s.type === "text" && typeof v !== "string") throw new Error(`slot "${s.name}" needs text`);
        if (s.type === "number" && typeof v !== "number") throw new Error(`slot "${s.name}" needs a number`);
        if ((s.type === "color" || s.type === "font") && typeof v !== "string") throw new Error(`slot "${s.name}" needs a string`);
        for (const b of s.bind) {
          const it = byId.get(idMap.get(b.item_id) ?? "");
          if (!it) throw new Error(`blueprint slot "${s.name}" binds missing layer "${b.item_id}"`);
          // Reusing a slot's own source must preserve its edited trim and matte sync.
          if (s.type === "footage" && it.type === "video" && b.field === "src" && it.src !== v) it.pieces = [{ src_in_ms: 0 }];
          setPath(it as unknown as Record<string, unknown>, b.field, v);
          if (s.type === "text" && it.type === "text" && b.field === "content") delete it.styles;
        }
      }
    }
  }
  // place
  const shots = ctx.p.shots;
  let idx = place.index ?? shots.length;
  if (place.after_shot_id) { const i = shots.findIndex((x) => x.id === place.after_shot_id); if (i < 0) throw new Error(`shot "${place.after_shot_id}" not found`); idx = i + 1; }
  if (place.insert_at_ms !== undefined) {
    const offs = shotOffsets(ctx.p);
    const i = offs.findIndex((o) => place.insert_at_ms! >= o.start_ms && place.insert_at_ms! < o.end_ms);
    if (i < 0) idx = shots.length;
    else if (place.insert_at_ms === offs[i].start_ms) idx = i;
    else { splitShotAt(ctx, shots, shots[i], place.insert_at_ms - offs[i].start_ms); idx = i + 1; }
    rippleGlobal(ctx.p, place.insert_at_ms, shot.duration_ms);
  }
  shots.splice(idx, 0, shot);
  const k = slots.duration_ms !== undefined || bp.slots.some((s) => s.type === "duration_ms" && (slots[s.name] ?? s.default) !== undefined) ? shot.duration_ms / bp.shot.duration_ms : 1;
  for (const snd of bp.sounds) {
    const ns = structuredClone(snd);
    ns.id = ctx.fresh(snd.id.replace(/_\d+$/, ""));
    ns.anchor_shot_id = shot.id;
    ns.anchor_offset_ms = Math.round((snd.anchor_offset_ms ?? 0) * k);
    if (ns.effects?.compressor?.sidechain_asset_id) { const m = idMap.get(ns.effects.compressor.sidechain_asset_id); if (m) ns.effects.compressor.sidechain_asset_id = m; else delete ns.effects.compressor.sidechain_asset_id; }
    ctx.p.sounds.push(ns);
  }
  ctx.modified.add(shot.id);
  return shot.id;
}

defOp({
  name: "apply_blueprint", group: "blueprints", doc: "Instantiate a saved blueprint (blueprints/<slug>.json) as a new shot with typed slot values (footage, text, brand, duration_ms, color, number, image, font); its sounds come along anchored to the shot. index / after_shot_id / insert_at_ms (ripple) place it.",
  schema: z.strictObject({ ref: refName, slug: z.string(), slots: z.record(z.string(), z.unknown()).default({}), index: z.number().int().nonnegative().optional(), after_shot_id: z.string().optional(), insert_at_ms: msInt.optional() }),
  async run(ctx, a) {
    const raw = await ctx.oracle.readBlueprint(a.slug);
    const r = BlueprintSchema.safeParse(raw);
    if (!r.success) throw new Error(`blueprint "${a.slug}" is invalid: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    return instantiateBlueprint(ctx, r.data, a.slots, a);
  },
});
