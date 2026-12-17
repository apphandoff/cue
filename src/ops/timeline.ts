// cue v0.2 — §3.1 comps, shots, timeline, markers + §3.2 backgrounds.
import { z } from "zod";
import { soundStart, shotOffsets, shotOffsetsOf } from "../math.js";
import {
  BackgroundSchema, COMP_PRESETS, MarkerSchema, TRANSITION_TYPES, ShotSchema, allShots, walkItems,
  type Comp, type CompItem, type Item, type Project, type Shot,
} from "../schema.js";
import { SHADER_PRESETS, ACRYLIC_PALETTES, STIPPLE_PALETTES } from "../effects.js";
import { defOp, findShot, mustComp, mustItem, idArg, msInt, refName, obj, cloneWithFreshIds, boundsOf, shotList, type OpCtx } from "../ops-core.js";
import { remapItem, remapShot, sliceItem } from "./time.js";

const fpsArg = z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]);
const presetArg = z.enum(Object.keys(COMP_PRESETS) as [string, ...string[]]);
const dim = z.number().int().min(16).max(8192);
const guides = z.strictObject({ columns: z.number().int().positive().optional(), rows: z.number().int().positive().optional(), gutter: z.number().nonnegative().optional(), margin: z.number().nonnegative().optional() });

function emptyShot(id: string, duration_ms: number, name?: string): Shot {
  return ShotSchema.parse({ id, name, duration_ms, items: [] });
}

/** Shift global-clock things (unanchored sounds + markers) at/after `at` by `delta` ms (negative = earlier). */
function rippleGlobal(p: Project, at: number, delta: number, skipAnchored = true): void {
  for (const s of p.sounds) {
    if (skipAnchored && s.anchor_shot_id) continue;
    if (s.start_ms >= at) s.start_ms = Math.max(0, s.start_ms + delta);
  }
  for (const m of p.markers) if (m.at_ms >= at) m.at_ms = Math.max(0, m.at_ms + delta);
}

// ───────────── comps ─────────────

defOp({
  name: "create_comp", group: "comps", doc: "Create a precomp (nested composition) with its own size/fps/background and one empty shot.",
  schema: z.strictObject({ ref: refName, id: z.string().optional(), name: z.string().optional(), width: dim.optional(), height: dim.optional(), preset: presetArg.optional(), x: z.number().optional(), y: z.number().optional(), fps: fpsArg.optional(), background_color: z.string().optional(), duration_ms: z.number().int().positive().optional() }),
  run(ctx, a) {
    const [pw, ph] = a.preset ? COMP_PRESETS[a.preset] : [ctx.p.stage.width, ctx.p.stage.height];
    const id = a.id ?? ctx.fresh("comp");
    const comp: Comp = {
      id, name: a.name, width: a.width ?? pw, height: a.height ?? ph, fps: a.fps ?? ctx.p.stage.fps, background: a.background_color ?? "#00000000",
      x: a.x ?? 0, y: a.y ?? 0, shots: [emptyShot(ctx.fresh(`${id}_shot`), a.duration_ms ?? 3000)],
    };
    ctx.p.comps.push(comp);
    return id;
  },
});

defOp({
  name: "update_comp", group: "comps", doc: "Change a comp's dims (or preset), fps, background, export settings or layout guides.",
  schema: z.strictObject({ comp_id: idArg, name: z.string().optional(), width: dim.optional(), height: dim.optional(), preset: presetArg.optional(), x: z.number().optional(), y: z.number().optional(), fps: fpsArg.optional(), background_color: z.string().optional(), export_settings: z.array(z.strictObject({ size: z.number().positive(), format: z.enum(["png", "jpg", "webp"]) })).nullable().optional(), layout_guides: guides.nullable().optional() }),
  run(ctx, a) {
    const c = mustComp(ctx.p, a.comp_id);
    if (a.preset) [c.width, c.height] = COMP_PRESETS[a.preset];
    if (a.width) c.width = a.width;
    if (a.height) c.height = a.height;
    if (a.name !== undefined) c.name = a.name;
    if (a.x !== undefined) c.x = a.x;
    if (a.y !== undefined) c.y = a.y;
    if (a.fps) c.fps = a.fps;
    if (a.background_color) c.background = a.background_color;
    if (a.export_settings === null) delete c.export_settings; else if (a.export_settings) c.export_settings = a.export_settings;
    if (a.layout_guides === null) delete c.layout_guides; else if (a.layout_guides) c.layout_guides = a.layout_guides;
    delete c.rendered_src;
  },
});

function cloneShot(s: Shot, fresh: (p: string) => string): Shot {
  const ns = structuredClone(s);
  const map = new Map<string, string>();
  ns.id = fresh(s.id.replace(/_\d+$/, ""));
  ns.items = s.items.map((it) => cloneWithFreshIds(it, fresh, map));
  // keep references inside the cloned shot consistent
  const fix = (id?: string) => (id && map.has(id) ? map.get(id)! : id);
  ns.camera.moves = ns.camera.moves.map((m) => ({ ...m, id: fresh("cam"), align: fix(m.align), align_from: fix(m.align_from) }));
  ns.camera.cuts = ns.camera.cuts.map((c) => ({ ...c, id: fresh("cut"), align: fix(c.align) }));
  ns.moves = ns.moves?.map((m) => ({ ...m, id: fresh("anim"), prop: m.prop.replace(/:([^:]+)$/, (all, x: string) => (map.has(x) ? `:${map.get(x)}` : all)) }));
  ns.effects = ns.effects?.map((e) => { const nid = fresh(e.id.replace(/_\d+$/, "")); for (const m of ns.moves ?? []) m.prop = m.prop.replace(`:${e.id}`, `:${nid}`); return { ...e, id: nid }; });
  ns.bindings = ns.bindings?.map((b) => ({ ...b, id: fresh("bind"), source_item_id: fix(b.source_item_id) }));
  ns.speed_cuts = ns.speed_cuts?.map((sc) => ({ ...sc, id: fresh("speed") }));
  return ns;
}

defOp({
  name: "duplicate_comp", group: "comps", doc: "Deep-copy a comp (all shots/layers get fresh ids).",
  schema: z.strictObject({ ref: refName, comp_id: idArg, name: z.string().optional() }),
  run(ctx, a) {
    const c = mustComp(ctx.p, a.comp_id);
    const nc = structuredClone(c);
    nc.id = ctx.fresh(c.id.replace(/_\d+$/, ""));
    nc.name = a.name ?? (c.name ? `${c.name} copy` : undefined);
    nc.shots = c.shots.map((s) => cloneShot(s, ctx.fresh));
    delete nc.rendered_src;
    ctx.p.comps.splice(ctx.p.comps.indexOf(c) + 1, 0, nc);
    return nc.id;
  },
});

function compUsers(p: Project, compId: string): Array<{ shot: Shot; item: CompItem }> {
  const out: Array<{ shot: Shot; item: CompItem }> = [];
  for (const { shot } of allShots(p)) walkItems(shot.items, (it) => { if (it.type === "comp" && it.comp_id === compId) out.push({ shot, item: it }); });
  return out;
}
function removeItemEverywhere(p: Project, id: string): void {
  const loc = mustItem(p, id);
  loc.siblings.splice(loc.index, 1);
}

defOp({
  name: "delete_comp", group: "comps", doc: "Delete a comp. Fails if layers still instance it unless remove_instances: true.",
  schema: z.strictObject({ comp_id: idArg, remove_instances: z.boolean().optional() }),
  run(ctx, a) {
    const c = mustComp(ctx.p, a.comp_id);
    const users = compUsers(ctx.p, c.id);
    if (users.length && !a.remove_instances) throw new Error(`comp "${c.id}" is used by ${users.map((u) => u.item.id).join(", ")} (pass remove_instances: true)`);
    for (const u of users) { removeItemEverywhere(ctx.p, u.item.id); ctx.modified.add(u.shot.id); }
    ctx.p.comps.splice(ctx.p.comps.indexOf(c), 1);
  },
});

defOp({
  name: "reorder_comps", group: "comps", doc: "Set the order of comps (must list every comp id exactly once).",
  schema: z.strictObject({ comp_ids: z.array(idArg) }),
  run(ctx, a) {
    const have = ctx.p.comps.map((c) => c.id).sort().join(",");
    if ([...a.comp_ids].sort().join(",") !== have) throw new Error(`comp_ids must be a permutation of: ${ctx.p.comps.map((c) => c.id).join(", ")}`);
    ctx.p.comps = a.comp_ids.map((id) => mustComp(ctx.p, id));
  },
});

defOp({
  name: "move_layers_to_comp", group: "comps", doc: "Precompose: move layers into a new (or existing) comp and replace them with one comp layer at the same place and time.",
  schema: z.strictObject({ ref: refName, item_ids: z.array(idArg).min(1), comp_id: z.string().optional(), name: z.string().optional(), padding: z.number().nonnegative().optional() }),
  run(ctx, a) {
    const locs = a.item_ids.map((id) => mustItem(ctx.p, id));
    const shot = locs[0].shot;
    if (locs.some((l) => l.shot !== shot)) throw new Error("all layers must be in the same shot");
    if (locs.some((l) => l.parent)) throw new Error("only top-level layers can be precomposed (ungroup or move them out of frames first)");
    const items = locs.map((l) => l.item);
    const pad = a.padding ?? 0;
    const bb = boundsOf(items);
    const bx = Math.floor(bb.x - pad), by = Math.floor(bb.y - pad);
    const bw = Math.max(16, Math.ceil(bb.w + pad * 2)), bh = Math.max(16, Math.ceil(bb.h + pad * 2));
    let comp: Comp;
    if (a.comp_id) comp = mustComp(ctx.p, a.comp_id);
    else {
      comp = { id: ctx.fresh("comp"), name: a.name, width: bw, height: bh, fps: ctx.p.stage.fps, background: "#00000000", x: 0, y: 0, shots: [emptyShot(ctx.fresh("comp_shot"), shot.duration_ms)] };
      ctx.p.comps.push(comp);
    }
    const target = comp.shots[0];
    const start = Math.min(...items.map((i) => i.start_ms)), end = Math.max(...items.map((i) => i.end_ms));
    target.duration_ms = Math.max(target.duration_ms, end - start);
    // remove from shot (highest index first), keep stacking order
    const order = [...locs].sort((x, y) => x.index - y.index);
    const insertAt = order[0].index;
    for (const l of [...order].reverse()) l.siblings.splice(l.index, 1);
    for (const l of order) {
      const it = l.item;
      it.x -= bx; it.y -= by;
      remapItem(it, (t) => t - start);
      target.items.push(it);
    }
    const ci: CompItem = { id: ctx.fresh("precomp"), type: "comp", comp_id: comp.id, start_ms: start, end_ms: end, x: bx, y: by, w: a.comp_id ? comp.width : bw, h: a.comp_id ? comp.height : bh };
    shot.items.splice(insertAt, 0, ci as Item);
    ctx.modified.add(shot.id);
    ctx.info.comp_id = comp.id;
    return ci.id;
  },
});

defOp({
  name: "move_layers_to_canvas", group: "comps", doc: "Un-precompose: inline a comp layer's contents back into its shot (positions/time mapped through the comp layer).",
  schema: z.strictObject({ comp_item_id: idArg, keep_comp: z.boolean().optional() }),
  run(ctx, a) {
    const loc = mustItem(ctx.p, a.comp_item_id);
    if (loc.item.type !== "comp") throw new Error(`"${a.comp_item_id}" is a ${loc.item.type}, not a comp layer`);
    const ci = loc.item as CompItem;
    const comp = mustComp(ctx.p, ci.comp_id);
    const sx = (ci.w ?? comp.width) / comp.width, sy = (ci.h ?? comp.height) / comp.height;
    const off = ci.start_ms - (ci.time_offset_ms ?? 0);
    const inlined: Item[] = [];
    for (const it of structuredClone(comp.shots[0]?.items ?? [])) {
      const fresh = a.keep_comp ? cloneWithFreshIds(it, ctx.fresh) : it;
      fresh.x = ci.x + fresh.x * sx; fresh.y = ci.y + fresh.y * sy;
      if (fresh.w) fresh.w *= sx;
      if (fresh.h) fresh.h *= sy;
      remapItem(fresh, (t) => t + off);
      fresh.start_ms = Math.max(fresh.start_ms, ci.start_ms);
      fresh.end_ms = Math.min(fresh.end_ms, ci.end_ms, loc.shot.duration_ms);
      if (fresh.end_ms > fresh.start_ms) inlined.push(fresh);
    }
    loc.siblings.splice(loc.index, 1, ...inlined);
    if (!a.keep_comp) {
      if (compUsers(ctx.p, comp.id).length === 0) ctx.p.comps.splice(ctx.p.comps.indexOf(comp), 1);
      else throw new Error(`comp "${comp.id}" is still instanced elsewhere (pass keep_comp: true to copy its layers instead)`);
    }
    ctx.modified.add(loc.shot.id);
  },
});

defOp({
  name: "save_as_video", group: "comps", doc: "Render a comp to a video file (rendered_src). replace_instances swaps every comp layer for a video layer of the render.",
  schema: z.strictObject({ comp_id: idArg, replace_instances: z.boolean().optional() }),
  async run(ctx, a) {
    const c = mustComp(ctx.p, a.comp_id);
    const src = await ctx.oracle.renderComp(ctx.p, c.id);
    c.rendered_src = src;
    ctx.info.src = src;
    if (a.replace_instances) {
      for (const u of compUsers(ctx.p, c.id)) {
        const loc = mustItem(ctx.p, u.item.id);
        const ci = u.item;
        const v = { ...ci, type: "video", src, fit: "fill", pieces: [{ src_in_ms: Math.max(0, ci.time_offset_ms ?? 0) }] } as Record<string, unknown>;
        delete v.comp_id; delete v.time_offset_ms;
        loc.siblings[loc.index] = v as unknown as Item;
        ctx.modified.add(u.shot.id);
      }
    }
    return src;
  },
});

// ───────────── shots ─────────────

function splitShotAt(ctx: OpCtx, shots: Shot[], shot: Shot, at: number, newId?: string, name?: string): Shot {
  if (at <= 0 || at >= shot.duration_ms) throw new Error(`split point ${at}ms must be inside shot "${shot.id}" (0..${shot.duration_ms})`);
  const tail = emptyShot(newId ?? ctx.fresh(shot.id.replace(/_\d+$/, "")), shot.duration_ms - at, name ?? (shot.name ? `${shot.name} (2)` : undefined));
  tail.background = structuredClone(shot.background);
  tail.camera.rest = structuredClone(shot.camera.rest);
  tail.animate_on = shot.animate_on;
  tail.effects = shot.effects?.map((e) => ({ ...structuredClone(e), id: ctx.fresh(e.id.replace(/_\d+$/, "")) }));
  tail.transition_out = shot.transition_out;
  delete shot.transition_out;
  const head: Item[] = [];
  for (const it of shot.items) {
    const [h, t] = sliceItem(it, at, at, ctx.fresh);
    if (h) head.push(h);
    if (t) tail.items.push(t);
  }
  shot.items = head;
  // camera: moves after the cut go to the tail; a spanning move is split by re-timing (tail starts from the pose at the cut via a cut)
  const camHead = shot.camera.moves.filter((m) => m.start_ms < at);
  tail.camera.moves = shot.camera.moves.filter((m) => m.start_ms >= at).map((m) => ({ ...m, start_ms: m.start_ms - at, end_ms: m.end_ms - at }));
  shot.camera.moves = camHead;
  tail.camera.cuts = shot.camera.cuts.filter((c) => c.at_ms >= at).map((c) => ({ ...c, at_ms: c.at_ms - at }));
  shot.camera.cuts = shot.camera.cuts.filter((c) => c.at_ms < at);
  if (shot.camera.auto) {
    tail.camera.auto = { ...shot.camera.auto, points: shot.camera.auto.points.filter((p) => p.t >= at).map((p) => ({ ...p, t: p.t - at })) };
    shot.camera.auto.points = shot.camera.auto.points.filter((p) => p.t < at);
  }
  if (shot.moves) {
    tail.moves = shot.moves.filter((m) => m.start_ms >= at).map((m) => ({ ...m, id: ctx.fresh("anim"), start_ms: m.start_ms - at, end_ms: m.end_ms - at, keys: m.keys?.map((k) => ({ ...k, t: k.t - at })) }));
    shot.moves = shot.moves.filter((m) => m.start_ms < at);
  }
  tail.bindings = shot.bindings?.map((b) => ({ ...b, id: ctx.fresh("bind") }));
  const speedOut = shot.speed_cuts?.filter((s) => s.side === "out");
  if (speedOut?.length) { tail.speed_cuts = speedOut; shot.speed_cuts = shot.speed_cuts!.filter((s) => s.side !== "out"); }
  shot.duration_ms = at;
  shots.splice(shots.indexOf(shot) + 1, 0, tail);
  // sounds anchored inside the tail follow it
  for (const s of ctx.p.sounds) if (s.anchor_shot_id === shot.id && (s.anchor_offset_ms ?? 0) >= at) { s.anchor_shot_id = tail.id; s.anchor_offset_ms = (s.anchor_offset_ms ?? 0) - at; }
  ctx.modified.add(shot.id); ctx.modified.add(tail.id);
  return tail;
}

defOp({
  name: "add_shot", group: "shots", doc: "Add a shot. insert_at_ms ripple-inserts at an absolute time (splitting the shot there and pushing later shots, anchored sounds, unanchored sounds and markers). media_src adds a full-bleed video/image.",
  schema: z.strictObject({
    ref: refName, id: z.string().optional(), name: z.string().optional(), duration_ms: z.number().int().positive().optional(),
    media_src: z.string().optional(), insert_at_ms: msInt.optional(), index: z.number().int().nonnegative().optional(), after_shot_id: z.string().optional(),
    comp_id: z.string().optional(), background: z.union([z.string(), BackgroundSchema]).optional(), shot: obj.optional(),
  }),
  async run(ctx, a) {
    const shots = a.comp_id ? mustComp(ctx.p, a.comp_id).shots : ctx.p.shots;
    let media: { kind: string; duration_ms: number; width?: number; height?: number } | null = null;
    if (a.media_src) media = await ctx.oracle.probe(a.media_src);
    const duration = a.duration_ms ?? (media && media.kind === "video" ? Math.round(media.duration_ms) : 3000);
    const id = a.id ?? (a.shot?.id as string | undefined) ?? ctx.fresh("shot");
    const shot = ShotSchema.parse({ items: [], ...(a.shot ?? {}), id, name: a.name ?? a.shot?.name, duration_ms: a.shot?.duration_ms ?? duration, background: a.background ?? a.shot?.background });
    if(ctx.p.version==="0.3") shot.camera.optics ??= {log_zoom:true,overscan_clamp:false};
    let idx = a.index ?? shots.length;
    if (a.after_shot_id) idx = shots.indexOf(findShot(ctx.p, a.after_shot_id)) + 1;
    if (a.insert_at_ms !== undefined) {
      if (a.comp_id) throw new Error("insert_at_ms works on the main timeline only");
      const offs = shotOffsetsOf(shots);
      const total = offs.length ? offs[offs.length - 1].end_ms : 0;
      if (a.insert_at_ms >= total) idx = shots.length;
      else {
        const i = offs.findIndex((o) => a.insert_at_ms! >= o.start_ms && a.insert_at_ms! < o.end_ms);
        const o = offs[i];
        if (a.insert_at_ms === o.start_ms) idx = i;
        else { splitShotAt(ctx, shots, shots[i], a.insert_at_ms - o.start_ms); idx = i + 1; }
      }
      rippleGlobal(ctx.p, a.insert_at_ms, shot.duration_ms);
    }
    shots.splice(idx, 0, shot);
    if (media) {
      const W = a.comp_id ? mustComp(ctx.p, a.comp_id).width : ctx.p.stage.width, H = a.comp_id ? mustComp(ctx.p, a.comp_id).height : ctx.p.stage.height;
      const base = { id: ctx.fresh(media.kind === "video" ? "video" : "image"), start_ms: 0, end_ms: shot.duration_ms, x: 0, y: 0, w: W, h: H, fit: "cover", src: a.media_src };
      shot.items.unshift((media.kind === "video" ? { ...base, type: "video", pieces: [{ src_in_ms: 0 }] } : { ...base, type: "image" }) as unknown as Item);
    }
    ctx.modified.add(shot.id);
    return shot.id;
  },
});

defOp({
  name: "update_shot", group: "shots", doc: "Patch raw shot fields (name, duration_ms, background, animate_on, transitions…). null deletes a field.",
  schema: z.strictObject({ shot_id: idArg, set: obj }),
  run(ctx, a) {
    const s = findShot(ctx.p, a.shot_id);
    for (const [k, v] of Object.entries(a.set)) {
      if (k === "id" || k === "items") throw new Error(`"${k}" cannot be changed with update_shot`);
      if (v === null) delete (s as Record<string, unknown>)[k]; else (s as Record<string, unknown>)[k] = v;
    }
    ctx.modified.add(s.id);
  },
});

defOp({
  name: "remove_shot", group: "shots", doc: "Remove a shot. Later shots ripple left; sounds anchored to it are removed (or kept unanchored with keep_sounds); unanchored sounds/markers after it shift left.",
  schema: z.strictObject({ shot_id: idArg, keep_sounds: z.boolean().optional(), ripple: z.boolean().optional() }),
  run(ctx, a) {
    const shots = shotList(ctx.p, a.shot_id);
    const s = findShot(ctx.p, a.shot_id);
    const main = shots === ctx.p.shots;
    if (main) {
      const o = shotOffsets(ctx.p).find((x) => x.id === s.id)!;
      for (const snd of [...ctx.p.sounds]) {
        if (snd.anchor_shot_id !== s.id) continue;
        if (a.keep_sounds) { snd.start_ms = Math.max(0, soundStart(ctx.p, snd)); delete snd.anchor_shot_id; delete snd.anchor_offset_ms; delete snd.align; }
        else ctx.p.sounds.splice(ctx.p.sounds.indexOf(snd), 1);
      }
      if (a.ripple !== false) {
        const idx = shots.indexOf(s);
        const next = shots[idx + 1];
        const oldNext = next ? shotOffsets(ctx.p).find((x) => x.id === next.id)!.start_ms : o.end_ms;
        shots.splice(idx, 1);
        const newNext = next ? shotOffsets(ctx.p).find((x) => x.id === next.id)!.start_ms : o.start_ms;
        for (const m of ctx.p.markers) if (m.at_ms >= o.start_ms && m.at_ms < oldNext) m.at_ms = o.start_ms;
        rippleGlobal(ctx.p, oldNext, newNext - oldNext);
        return;
      }
    }
    shots.splice(shots.indexOf(s), 1);
    for (const { shot } of allShots(ctx.p)) for (const m of shot.camera.moves) if (m.align === s.id) delete m.align;
  },
});

defOp({
  name: "reorder_shot", group: "shots", doc: "Move a shot to a new index (anchored sounds travel with it).",
  schema: z.strictObject({ shot_id: idArg, index: z.number().int().nonnegative() }),
  run(ctx, a) {
    const shots = shotList(ctx.p, a.shot_id);
    const s = findShot(ctx.p, a.shot_id);
    shots.splice(shots.indexOf(s), 1);
    shots.splice(Math.min(a.index, shots.length), 0, s);
    ctx.modified.add(s.id);
  },
});

defOp({
  name: "reorder_shots", group: "shots", doc: "Set the complete shot order of the main timeline.",
  schema: z.strictObject({ shot_ids: z.array(idArg) }),
  run(ctx, a) {
    if ([...a.shot_ids].sort().join(",") !== ctx.p.shots.map((s) => s.id).sort().join(",")) throw new Error(`shot_ids must be a permutation of: ${ctx.p.shots.map((s) => s.id).join(", ")}`);
    ctx.p.shots = a.shot_ids.map((id) => ctx.p.shots.find((s) => s.id === id)!);
  },
});

defOp({
  name: "split_shot", group: "shots", doc: "Split a shot at a local time: every layer/lane is cut and the tail re-based with baked poses (no jump).",
  schema: z.strictObject({ ref: refName, shot_id: idArg, at_ms: z.number().int().positive(), new_id: z.string().optional(), name: z.string().optional() }),
  run(ctx, a) {
    const shots = shotList(ctx.p, a.shot_id);
    return splitShotAt(ctx, shots, findShot(ctx.p, a.shot_id), a.at_ms, a.new_id, a.name).id;
  },
});

defOp({
  name: "set_shot_duration", group: "shots", doc: "Change a shot's length. Layers are clipped (or stretched with stretch_layers); later unanchored sounds/markers ripple.",
  schema: z.strictObject({ shot_id: idArg, duration_ms: z.number().int().positive(), stretch_layers: z.boolean().optional(), retime: z.boolean().optional(), ripple: z.boolean().optional() }),
  run(ctx, a) {
    const s = findShot(ctx.p, a.shot_id);
    const old = s.duration_ms;
    const main = ctx.p.shots.includes(s);
    const oldEnd = main ? shotOffsets(ctx.p).find((o) => o.id === s.id)!.end_ms : 0;
    if (a.retime) { const k = a.duration_ms / old; remapShot(s, (t) => t * k, a.duration_ms); }
    else {
      for (const it of s.items) {
        if (a.stretch_layers && it.end_ms >= old) it.end_ms = a.duration_ms;
        else it.end_ms = Math.min(it.end_ms, a.duration_ms);
      }
      s.items = s.items.filter((it) => it.start_ms < a.duration_ms && it.end_ms > it.start_ms);
      walkItems(s.items, (it) => { it.end_ms = Math.min(Math.max(it.end_ms, it.start_ms + 1), a.stretch_layers && it.end_ms >= old ? a.duration_ms : Math.max(it.end_ms, it.start_ms + 1)); });
      s.camera.moves = s.camera.moves.filter((m) => m.start_ms < a.duration_ms).map((m) => ({ ...m, end_ms: Math.min(m.end_ms, a.duration_ms) })).filter((m) => m.end_ms > m.start_ms);
      s.duration_ms = a.duration_ms;
    }
    if (main && a.ripple !== false) rippleGlobal(ctx.p, oldEnd, a.duration_ms - old);
    ctx.modified.add(s.id);
  },
});

defOp({
  name: "rename_shot", group: "shots", doc: "Set a shot's display name.",
  schema: z.strictObject({ shot_id: idArg, name: z.string() }),
  run(ctx, a) { findShot(ctx.p, a.shot_id).name = a.name; },
});

defOp({
  name: "set_animate_on", group: "shots", doc: "Step-frame (animate on 1s..12s): hold every pose for N frames. null clears.",
  schema: z.strictObject({ shot_id: idArg, frames: z.number().int().min(1).max(12).nullable() }),
  run(ctx, a) { const s = findShot(ctx.p, a.shot_id); if (a.frames === null || a.frames === 1) delete s.animate_on; else s.animate_on = a.frames; ctx.modified.add(s.id); },
});

defOp({
  name: "set_project_fps", group: "project", doc: "Set the project frame rate (24|25|30|50|60).",
  schema: z.strictObject({ fps: fpsArg }),
  run(ctx, a) { ctx.p.stage.fps = a.fps; },
});

defOp({
  name: "set_safe_zone", group: "project", doc: "Social safe-zone overlay/lint (tiktok|reels|shorts|off).",
  schema: z.strictObject({ zone: z.enum(["tiktok", "reels", "shorts", "off"]) }),
  run(ctx, a) { if (a.zone === "off") delete ctx.p.stage.safe_zone; else ctx.p.stage.safe_zone = a.zone; },
});

defOp({
  name: "set_stage", group: "project", doc: "Set the stage size / background color (main canvas).",
  schema: z.strictObject({ width: dim.optional(), height: dim.optional(), preset: presetArg.optional(), background: z.string().optional() }),
  run(ctx, a) {
    if (a.preset) [ctx.p.stage.width, ctx.p.stage.height] = COMP_PRESETS[a.preset];
    if (a.width) ctx.p.stage.width = a.width;
    if (a.height) ctx.p.stage.height = a.height;
    if (a.background) ctx.p.stage.background = a.background;
  },
});

const resolutions = ["1080x1920","1920x1080","1080x1350","1080x1080"] as const;
export const resolution=z.union([z.enum(resolutions), z.tuple([dim,dim]), z.strictObject({width:dim,height:dim})]);
export function canvasSize(value:z.infer<typeof resolution>) {
  if(typeof value==="string") { const [width,height]=value.split("x").map(Number);return {width,height}; }
  if(Array.isArray(value)) return {width:value[0],height:value[1]};
  return value;
}
defOp({
  name:"project_and_export",group:"studio",
  doc:"Set resolution (preset or custom width and height), frame rate and BT.709 output space. The tool also accepts render, export, space and history actions.",
  schema:z.strictObject({action:z.literal("canvas").default("canvas"),resolution:resolution.optional(),fps:fpsArg.optional(),background:z.string().optional(),color_space:z.literal("bt709").default("bt709")}),
  run(ctx,a){
    if(a.resolution)Object.assign(ctx.p.stage,canvasSize(a.resolution));
    if(a.fps)ctx.p.stage.fps=a.fps;
    if(a.background)ctx.p.stage.background=a.background;
    ctx.p.stage.color_space=a.color_space;
    for(const shot of ctx.p.shots)ctx.modified.add(shot.id);
  },
});

const markerColor = MarkerSchema.shape;
defOp({
  name: "add_marker", group: "markers", doc: "Add a timeline marker (global ms) with color and optional duration.",
  schema: z.strictObject({ ref: refName, id: z.string().optional(), at_ms: msInt, duration_ms: msInt.optional(), label: z.string().optional(), color: z.enum(["yellow", "red", "orange", "green", "blue", "purple"]).optional() }),
  run(ctx, a) {
    void markerColor;
    const id = a.id ?? ctx.fresh("marker");
    ctx.p.markers.push({ id, at_ms: a.at_ms, duration_ms: a.duration_ms, label: a.label, color: a.color ?? "yellow" });
    ctx.p.markers.sort((x, y) => x.at_ms - y.at_ms);
    return id;
  },
});
defOp({
  name: "update_marker", group: "markers", doc: "Change a marker's time, duration, label or color.",
  schema: z.strictObject({ marker_id: idArg, at_ms: msInt.optional(), duration_ms: msInt.nullable().optional(), label: z.string().nullable().optional(), color: z.enum(["yellow", "red", "orange", "green", "blue", "purple"]).optional() }),
  run(ctx, a) {
    const m = ctx.p.markers.find((x) => x.id === a.marker_id);
    if (!m) throw new Error(`marker "${a.marker_id}" not found`);
    if (a.at_ms !== undefined) m.at_ms = a.at_ms;
    if (a.duration_ms === null) delete m.duration_ms; else if (a.duration_ms !== undefined) m.duration_ms = a.duration_ms;
    if (a.label === null) delete m.label; else if (a.label !== undefined) m.label = a.label;
    if (a.color) m.color = a.color;
    ctx.p.markers.sort((x, y) => x.at_ms - y.at_ms);
  },
});
defOp({
  name: "remove_marker", group: "markers", doc: "Delete a marker.",
  schema: z.strictObject({ marker_id: idArg }),
  run(ctx, a) {
    const i = ctx.p.markers.findIndex((x) => x.id === a.marker_id);
    if (i < 0) throw new Error(`marker "${a.marker_id}" not found`);
    ctx.p.markers.splice(i, 1);
  },
});

defOp({
  name: "set_transition", group: "shots", doc: "Set the transition into (side in) or out of (side out) a shot: any of 14 types; type null/\"cut\" clears.",
  schema: z.strictObject({ shot_id: idArg, side: z.enum(["in", "out"]).default("in"), type: z.enum(TRANSITION_TYPES).nullable().optional(), duration_ms: msInt.optional(), transition: z.strictObject({ type: z.enum(TRANSITION_TYPES), duration_ms: msInt }).nullable().optional() }),
  run(ctx, a) {
    const s = findShot(ctx.p, a.shot_id);
    const key = a.side === "in" ? "transition_in" : "transition_out";
    const t = a.transition !== undefined ? a.transition : a.type === undefined || a.type === null ? null : { type: a.type, duration_ms: a.duration_ms ?? (a.type === "cut" ? 0 : 400) };
    if (!t || t.type === "cut") delete s[key];
    else {
      if (t.duration_ms <= 0) throw new Error(`transition "${t.type}" needs duration_ms > 0`);
      s[key] = t;
    }
    ctx.modified.add(s.id);
  },
});

// ───────────── §3.2 backgrounds ─────────────

defOp({
  name: "set_background", group: "backgrounds", doc: "Shot background: color | gradient (linear/radial/angular/diamond/mesh) | noise | shader (16 GPU presets + 6 knobs) | image | clear.",
  schema: z.strictObject({ shot_id: idArg, background: z.union([z.string(), BackgroundSchema]).nullable() }),
  run(ctx, a) {
    const s = findShot(ctx.p, a.shot_id);
    if (a.background === null) { delete s.background; ctx.modified.add(s.id); return; }
    const bg = a.background;
    if (typeof bg === "object" && bg.mode === "shader") {
      if (!SHADER_PRESETS.includes(bg.preset)) throw new Error(`unknown shader preset "${bg.preset}"`);
      if (bg.variant !== undefined) {
        const pal = bg.preset === "acrylic" ? ACRYLIC_PALETTES : bg.preset === "stipple" ? STIPPLE_PALETTES : null;
        if (!pal) throw new Error(`shader "${bg.preset}" has no variants (only acrylic: ${Object.keys(ACRYLIC_PALETTES).join("|")}; stipple: ${Object.keys(STIPPLE_PALETTES).join("|")})`);
        if (!(bg.variant in pal)) throw new Error(`${bg.preset} variant must be one of ${Object.keys(pal).join("|")}`);
      }
    }
    s.background = bg;
    ctx.modified.add(s.id);
  },
});

export { splitShotAt, rippleGlobal, cloneShot, emptyShot };
