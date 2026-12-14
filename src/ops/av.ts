// cue v0.2 — §3.11 NLE video, FFmpeg audio DSP rack, captions + brand.
import { z } from "zod";
import { pieceDuration, pieceLayout, shotOffsets, videoSourceAt } from "../math.js";
import { AudioFxSchema, AUDIO_AUTOMATION_LANES, BrandSchema, EasingSchema, SoundSchema, allShots, walkItems, type CaptionsItem, type Item, type Piece, type Shot, type Sound, type VideoItem } from "../schema.js";
import { defOp, findShot, mustItem, mustSound, mustType, idArg, msInt, refName, obj, insertItem, merge, type OpCtx } from "../ops-core.js";
import { closePieces, fitPiecesToItem, cutMap, cutPieces, piecesDuration, remapShot, sliceItem, splitPieces } from "./time.js";
import { strip } from "./layers.js";

// ───────────── helpers ─────────────

function syncVideoEnd(v: VideoItem, shot: Shot, extendShot = false): void {
  const d = piecesDuration(v.pieces);
  if (!Number.isFinite(d)) return;
  v.end_ms = v.start_ms + Math.max(1, Math.round(d));
  if (v.end_ms > shot.duration_ms) { if (extendShot) shot.duration_ms = v.end_ms; else v.end_ms = shot.duration_ms; }
}

/** Ripple-remove shot-local [a,b) ranges: target video's pieces are cut, every timestamp in the shot remapped, anchored sounds and later global sounds/markers follow. */
export function rippleCut(ctx: OpCtx, shot: Shot, ranges: Array<[number, number]>, target?: VideoItem): number {
  const rs = ranges.map(([a, b]) => [Math.max(0, Math.round(a)), Math.min(shot.duration_ms, Math.round(b))] as [number, number]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const r of rs) { const last = merged[merged.length - 1]; if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([...r]); }
  const removed = merged.reduce((s, [a, b]) => s + (b - a), 0);
  if (!removed) return 0;
  if (removed >= shot.duration_ms) throw new Error("the cut would remove the whole shot");
  const main = ctx.p.shots.includes(shot);
  const oldOff = main ? shotOffsets(ctx.p).find((o) => o.id === shot.id)! : null;
  if (target) {
    // cut the target's own pieces in item-local time (from the end so offsets stay valid)
    closePieces(target);
    for (const [a, b] of [...merged].reverse()) {
      const la = Math.max(0, a - target.start_ms), lb = Math.min(target.end_ms - target.start_ms, b - target.start_ms);
      if (lb > la) target.pieces = cutPieces(target.pieces, la, lb);
    }
  }
  const f = cutMap(merged);
  // captions linked to the target keep word timing via the same map (remapItem handles words)
  remapShot(shot, f, shot.duration_ms - removed);
  if (target) syncVideoEnd(target, shot);
  for (const s of ctx.p.sounds) if (s.anchor_shot_id === shot.id) s.anchor_offset_ms = Math.round(f(s.anchor_offset_ms ?? 0));
  if (main && oldOff) {
    for (const s of ctx.p.sounds) {
      if (s.anchor_shot_id) continue;
      if (s.start_ms >= oldOff.end_ms) s.start_ms -= removed;
      else if (s.start_ms > oldOff.start_ms) s.start_ms = oldOff.start_ms + Math.round(f(s.start_ms - oldOff.start_ms));
    }
    for (const m of ctx.p.markers) {
      if (m.at_ms >= oldOff.end_ms) m.at_ms -= removed;
      else if (m.at_ms > oldOff.start_ms) m.at_ms = oldOff.start_ms + Math.round(f(m.at_ms - oldOff.start_ms));
    }
  }
  ctx.modified.add(shot.id);
  return removed;
}

/** Map a source time of a video to shot-local timeline ms (null if that source moment is not shown). */
export function sourceToTimeline(v: VideoItem, srcMs: number): number | null {
  for (const L of pieceLayout(v)) {
    const pc = L.piece;
    if (pc.hold_ms !== undefined) continue;
    const out = pc.src_out_ms ?? Infinity;
    if (srcMs < pc.src_in_ms || srcMs > out) continue;
    const sp = pc.speed ?? 1;
    const local = pc.reversed ? (out - srcMs) / sp : (srcMs - pc.src_in_ms) / sp;
    const t = v.start_ms + L.start + local;
    if (t <= v.end_ms) return Math.round(t);
  }
  return null;
}

type AudioTarget = { kind: "sound"; s: Sound } | { kind: "video"; v: VideoItem; shot: Shot };
function audioTarget(ctx: OpCtx, a: { sound_id?: string; item_id?: string }): AudioTarget {
  if (!!a.sound_id === !!a.item_id) throw new Error("give exactly one of sound_id or item_id (a video layer)");
  if (a.sound_id) return { kind: "sound", s: mustSound(ctx.p, a.sound_id) };
  const l = mustType(ctx.p, a.item_id!, "video");
  return { kind: "video", v: l.item as VideoItem, shot: l.shot };
}
function audioBag(t: AudioTarget): Record<string, unknown> {
  if (t.kind === "sound") return t.s as unknown as Record<string, unknown>;
  return (t.v.audio ??= {}) as Record<string, unknown>;
}

function pieceArg(v: VideoItem, i: number | undefined): number[] {
  if (i === undefined) return v.pieces.map((_, k) => k);
  if (i < 0 || i >= v.pieces.length) throw new Error(`piece_index ${i} out of range (layer has ${v.pieces.length} pieces)`);
  return [i];
}

// ───────────── NLE ─────────────

defOp({
  name: "trim_video", group: "nle", doc: "Trim a video layer's source in/out (src_in_ms on the first piece, src_out_ms on the last, or on piece_index); the layer's length follows (ripple_shot extends/shrinks the shot).",
  schema: z.strictObject({ item_id: idArg, src_in_ms: msInt.optional(), src_out_ms: msInt.optional(), piece_index: z.number().int().nonnegative().optional(), ripple_shot: z.boolean().optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "video");
    const v = l.item as VideoItem;
    const first = a.piece_index ?? 0, last = a.piece_index ?? v.pieces.length - 1;
    pieceArg(v, a.piece_index);
    if (a.src_in_ms !== undefined) v.pieces[first].src_in_ms = a.src_in_ms;
    if (a.src_out_ms !== undefined) v.pieces[last].src_out_ms = a.src_out_ms;
    for (const pc of v.pieces) if (pc.src_out_ms !== undefined && pc.src_out_ms <= pc.src_in_ms) throw new Error(`piece src_out_ms (${pc.src_out_ms}) must be > src_in_ms (${pc.src_in_ms})`);
    const oldEnd = v.end_ms;
    syncVideoEnd(v, l.shot, a.ripple_shot);
    if (a.ripple_shot && l.siblings === l.shot.items && v.end_ms < oldEnd && oldEnd >= l.shot.duration_ms) l.shot.duration_ms = Math.max(v.end_ms, ...l.shot.items.filter((i) => i !== v).map((i) => Math.min(i.end_ms, v.end_ms)));
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "split_layer", group: "nle", doc: "Split any layer at a shot-local time into two layers (video pieces split exactly, animations baked so nothing jumps). Returns the tail id.",
  schema: z.strictObject({ ref: refName, item_id: idArg, at_ms: msInt }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    if (a.at_ms <= l.item.start_ms || a.at_ms >= l.item.end_ms) throw new Error(`at_ms must be inside the layer (${l.item.start_ms}..${l.item.end_ms})`);
    const [h, t] = sliceItem(l.item, a.at_ms, 0, ctx.fresh);
    l.siblings.splice(l.index, 1, h!, t!);
    ctx.modified.add(l.shot.id);
    return t!.id;
  },
});

defOp({
  name: "cut_layer_range", group: "nle", doc: "Remove shot-local [start_ms,end_ms) from a layer. ripple (default) closes the gap: later layers, animations, camera, captions, anchored sounds and markers move left and the shot shortens; ripple false leaves a gap (layer split in two).",
  schema: z.strictObject({ item_id: idArg, start_ms: msInt, end_ms: msInt, ripple: z.boolean().default(true) }),
  run(ctx, a) {
    const l = mustItem(ctx.p, a.item_id);
    if (a.end_ms <= a.start_ms) throw new Error("end_ms must be > start_ms");
    if (a.ripple) { ctx.info.removed_ms = rippleCut(ctx, l.shot, [[a.start_ms, a.end_ms]], l.item.type === "video" ? (l.item as VideoItem) : undefined); return; }
    const [h, rest] = sliceItem(l.item, a.start_ms, 0, ctx.fresh);
    const tailParts = rest ? sliceItem(rest, a.end_ms, 0, ctx.fresh) : [null, null];
    const keep = [h, tailParts[1]].filter(Boolean) as Item[];
    l.siblings.splice(l.index, 1, ...keep);
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "delete_layer_piece", group: "nle", doc: "Delete one piece of a video layer; ripple (default) closes the gap across the shot.",
  schema: z.strictObject({ item_id: idArg, piece_index: z.number().int().nonnegative(), ripple: z.boolean().default(true) }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "video");
    const v = l.item as VideoItem;
    pieceArg(v, a.piece_index);
    if (v.pieces.length === 1) throw new Error("cannot delete the only piece (remove the layer instead)");
    closePieces(v);
    const L = pieceLayout(v)[a.piece_index];
    if (a.ripple) rippleCut(ctx, l.shot, [[v.start_ms + L.start, v.start_ms + L.end]], v);
    else { v.pieces.splice(a.piece_index, 1); syncVideoEnd(v, l.shot); ctx.modified.add(l.shot.id); }
  },
});

defOp({
  name: "slip_layer_piece", group: "nle", doc: "Slip a piece: shift its source window by delta_ms (same length, different content).",
  schema: z.strictObject({ item_id: idArg, piece_index: z.number().int().nonnegative(), delta_ms: z.number().int() }),
  async run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "video");
    const v = l.item as VideoItem;
    fitPiecesToItem(v);
    pieceArg(v, a.piece_index);
    const pc = v.pieces[a.piece_index];
    if (pc.hold_ms !== undefined) throw new Error(`piece ${a.piece_index} is a freeze-frame hold; slip moves the held frame via trim_video/freeze_frame instead`);
    let dur = Infinity;
    try { dur = (await ctx.oracle.probe(v.src)).duration_ms; } catch { /* unknown length */ }
    const ni = pc.src_in_ms + a.delta_ms, no = (pc.src_out_ms ?? 0) + a.delta_ms;
    if (ni < 0 || no > dur) throw new Error(`slip would leave the source (0..${Math.round(dur)}ms)`);
    pc.src_in_ms = ni; pc.src_out_ms = no;
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "move_layer_piece", group: "nle", doc: "Reorder pieces of a video layer (to_index).",
  schema: z.strictObject({ item_id: idArg, piece_index: z.number().int().nonnegative(), to_index: z.number().int().nonnegative() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "video");
    const v = l.item as VideoItem;
    pieceArg(v, a.piece_index); pieceArg(v, a.to_index);
    closePieces(v);
    const [pc] = v.pieces.splice(a.piece_index, 1);
    v.pieces.splice(a.to_index, 0, pc);
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "remove_silences", group: "nle", doc: "Cut silent stretches out of a talking video layer (speech-aware): sensitivity 0–1 (higher = cuts quieter pauses), min_pause_ms, padding_ms kept around speech. Atomic ripple of the shot, captions, shot-anchored sounds and later sounds/markers.",
  schema: z.strictObject({ item_id: idArg, sensitivity: z.number().min(0).max(1).default(0.5), min_pause_ms: z.number().int().min(100).max(10000).default(450), padding_ms: z.number().int().min(0).max(1000).default(120) }),
  async run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "video");
    const v = l.item as VideoItem;
    const noise_db = -50 + a.sensitivity * 25;
    const h = await ctx.oracle.hear(v.src, { noise_db, min_silence_ms: Math.max(100, a.min_pause_ms) });
    const ranges: Array<[number, number]> = [];
    for (const p of h.pauses) {
      const s0 = p.start_ms + a.padding_ms, s1 = p.end_ms - a.padding_ms;
      if (s1 - s0 < Math.max(60, a.min_pause_ms - 2 * a.padding_ms)) continue;
      // map the source range through every (non-held) piece that shows it
      for (const L of pieceLayout(v)) {
        const pc = L.piece;
        if (pc.hold_ms !== undefined) continue;
        const out = pc.src_out_ms ?? Math.max(pc.src_in_ms, h.duration_ms);
        const x0 = Math.max(s0, pc.src_in_ms), x1 = Math.min(s1, out);
        if (x1 <= x0) continue;
        const sp = pc.speed ?? 1;
        const ta = pc.reversed ? (out - x1) / sp : (x0 - pc.src_in_ms) / sp, tb = pc.reversed ? (out - x0) / sp : (x1 - pc.src_in_ms) / sp;
        const A = v.start_ms + L.start + ta, B = Math.min(v.end_ms, v.start_ms + L.start + tb);
        if (B > A) ranges.push([A, B]);
      }
    }
    if (!ranges.length) { ctx.info.removed_ms = 0; ctx.info.cuts = 0; return; }
    const removed = rippleCut(ctx, l.shot, ranges, v);
    ctx.info.removed_ms = removed;
    ctx.info.cuts = ranges.length;
  },
});

defOp({
  name: "freeze_frame", group: "nle", doc: "Hold the frame shown at at_ms (shot-local) for duration_ms (inserted as a hold piece). ripple (default) pushes the rest of the shot later and lengthens it.",
  schema: z.strictObject({ item_id: idArg, at_ms: msInt, duration_ms: z.number().int().min(1).max(60000), ripple: z.boolean().default(true) }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "video");
    const v = l.item as VideoItem;
    if (a.at_ms < v.start_ms || a.at_ms > v.end_ms) throw new Error("at_ms must be inside the layer");
    closePieces(v);
    const src = videoSourceAt(v, a.at_ms).src_ms;
    const [head, tail] = splitPieces(v.pieces, a.at_ms - v.start_ms);
    v.pieces = [...head, { src_in_ms: Math.round(src), hold_ms: a.duration_ms }, ...tail].filter((p) => pieceDuration(p) >= 1);
    if (a.ripple) {
      const d = a.duration_ms;
      const at = a.at_ms;
      remapShot(l.shot, (t) => (t > at ? t + d : t), l.shot.duration_ms + d);
      v.end_ms = Math.min(l.shot.duration_ms, v.start_ms + Math.round(piecesDuration(v.pieces)));
      for (const s of ctx.p.sounds) if (s.anchor_shot_id === l.shot.id && (s.anchor_offset_ms ?? 0) > at) s.anchor_offset_ms = (s.anchor_offset_ms ?? 0) + d;
    } else syncVideoEnd(v, l.shot);
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "set_video_speed", group: "nle", doc: "Playback speed 0.1–16 for all pieces or piece_index; the layer re-times (ripple_shot resizes the shot to fit).",
  schema: z.strictObject({ item_id: idArg, speed: z.number().min(0.1).max(16), piece_index: z.number().int().nonnegative().optional(), ripple_shot: z.boolean().optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "video");
    const v = l.item as VideoItem;
    closePieces(v);
    for (const i of pieceArg(v, a.piece_index)) { if (v.pieces[i].hold_ms !== undefined) continue; if (a.speed === 1) delete v.pieces[i].speed; else v.pieces[i].speed = a.speed; }
    syncVideoEnd(v, l.shot, a.ripple_shot);
    if (a.ripple_shot) l.shot.duration_ms = Math.max(1, v.end_ms);
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "set_video_reversed", group: "nle", doc: "Play all pieces (or piece_index) backwards.",
  schema: z.strictObject({ item_id: idArg, reversed: z.boolean(), piece_index: z.number().int().nonnegative().optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "video");
    const v = l.item as VideoItem;
    closePieces(v);
    for (const i of pieceArg(v, a.piece_index)) { if (a.reversed) v.pieces[i].reversed = true; else delete v.pieces[i].reversed; }
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "set_video_audio", group: "nle", doc: "A video layer's own audio: volume 0–4, muted, pan -1..1, fade_in_ms, fade_out_ms.",
  schema: z.strictObject({ item_id: idArg, volume: z.number().min(0).max(4).optional(), muted: z.boolean().optional(), pan: z.number().min(-1).max(1).optional(), fade_in_ms: msInt.optional(), fade_out_ms: msInt.optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "video");
    const v = l.item as VideoItem;
    const { item_id, ...rest } = a; void item_id;
    v.audio = { ...(v.audio ?? {}), ...strip(rest as Record<string, unknown>) };
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "detach_video_audio", group: "nle", doc: "Move a video layer's audio onto independent sounds (one per piece, anchored to the shot so they ripple), muting the video. Returns the first sound id.",
  schema: z.strictObject({ ref: refName, item_id: idArg }),
  async run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "video");
    const v = l.item as VideoItem;
    if (!ctx.p.shots.includes(l.shot)) throw new Error("detach works for layers on the main timeline");
    const probe = await ctx.oracle.probe(v.src);
    if (!probe.has_audio) throw new Error(`"${v.src}" has no audio stream`);
    closePieces(v);
    const ids: string[] = [];
    for (const L of pieceLayout(v)) {
      const pc = L.piece as Piece;
      if (pc.hold_ms !== undefined) continue;
      if (pc.reversed) throw new Error("reversed pieces have no detachable audio");
      const sp = pc.speed ?? 1;
      if (sp < 0.5 || sp > 2) throw new Error(`piece speed ${sp} is outside the sound speed range 0.5–2`);
      const s = SoundSchema.parse(strip({ id: ctx.fresh(`${v.id}_audio`), src: v.src, anchor_shot_id: l.shot.id, anchor_offset_ms: Math.round(v.start_ms + L.start), trim_start_ms: pc.src_in_ms, trim_end_ms: pc.src_out_ms, speed: sp === 1 ? undefined : sp, volume: v.audio?.volume, pan: v.audio?.pan, effects: v.audio?.effects, category: "dialogue" }));
      ctx.p.sounds.push(s);
      ids.push(s.id);
    }
    v.audio = { ...(v.audio ?? {}), muted: true };
    delete v.audio.effects; delete v.audio.automation;
    ctx.info.sound_ids = ids;
    ctx.modified.add(l.shot.id);
    return ids[0];
  },
});

defOp({
  name: "remove_video_audio", group: "nle", doc: "Silence a video layer's audio (and drop its audio FX/automation).",
  schema: z.strictObject({ item_id: idArg }),
  run(ctx, a) { const l = mustType(ctx.p, a.item_id, "video"); const v = l.item as VideoItem; v.audio = { muted: true }; ctx.modified.add(l.shot.id); },
});

// ───────────── sounds ─────────────

defOp({
  name: "search_sounds", group: "audio", doc: "Search the local SFX/music library (10 categories: whoosh, impact, riser, click, pop, transition, ambience, ui, music, foley); results in the op result.",
  schema: z.strictObject({ query: z.string().default(""), category: z.string().optional(), limit: z.number().int().min(1).max(100).optional() }),
  async run(ctx, a) { ctx.info.sounds = await ctx.oracle.searchSounds(a.query, a.category, a.limit ?? 20); },
});

const soundFields = {
  src: z.string().min(1).optional(), name: z.string().optional(), start_ms: msInt.optional(), at_ms: msInt.optional(),
  anchor_shot_id: z.string().optional(), anchor_offset_ms: z.number().int().optional(), align: z.enum(["start", "peak"]).optional(),
  trim_start_ms: msInt.optional(), trim_end_ms: msInt.optional(), volume: z.number().min(0).max(4).optional(), pan: z.number().min(-1).max(1).optional(),
  fade_in_ms: msInt.optional(), fade_out_ms: msInt.optional(), speed: z.number().min(0.5).max(2).optional(), loop: z.boolean().optional(), muted: z.boolean().optional(),
  category: z.string().optional(), duck_under_speech: z.strictObject({ target_volume: z.number().min(0).max(2), attack_ms: msInt, release_ms: msInt }).optional(),
};
defOp({
  name: "add_sound", group: "audio", doc: "Add a sound (file or library result): start_ms (global) or anchor_shot_id + anchor_offset_ms (ripples with the shot), align peak (lands the loudest moment on the time) | start, trims, volume, pan, fades, speed, loop, duck_under_speech.",
  schema: z.strictObject({ ref: refName, id: z.string().optional(), ...soundFields, sound: obj.optional() }),
  async run(ctx, a) {
    const raw: Record<string, unknown> = { ...(a.sound ?? {}), ...strip({ ...a, ref: undefined, sound: undefined, at_ms: undefined }) };
    if (a.at_ms !== undefined) { if (a.anchor_shot_id) raw.anchor_offset_ms = a.at_ms; else raw.start_ms = a.at_ms; }
    if (!raw.src) throw new Error("add_sound needs src");
    raw.id ??= ctx.fresh("sound");
    if (raw.anchor_shot_id && !ctx.p.shots.some((s) => s.id === raw.anchor_shot_id)) throw new Error(`anchor shot "${raw.anchor_shot_id}" is not on the main timeline`);
    if (raw.align === "peak" && raw.peak_ms === undefined) {
      const pk = await ctx.oracle.peak(raw.src as string, raw.trim_start_ms as number | undefined, raw.trim_end_ms as number | undefined);
      raw.peak_ms = Math.round(pk.peak_ms);
    }
    const s = SoundSchema.parse(raw);
    ctx.p.sounds.push(s);
    return s.id;
  },
});
defOp({
  name: "move_sound", group: "audio", doc: "Move a sound: start_ms (global, unanchors), anchor to a shot (anchor_shot_id + anchor_offset_ms), or delta_ms.",
  schema: z.strictObject({ sound_id: idArg, start_ms: msInt.optional(), anchor_shot_id: z.string().nullable().optional(), anchor_offset_ms: z.number().int().optional(), delta_ms: z.number().int().optional() }),
  run(ctx, a) {
    const s = mustSound(ctx.p, a.sound_id);
    if (a.anchor_shot_id === null) { delete s.anchor_shot_id; delete s.anchor_offset_ms; }
    if (a.start_ms !== undefined) { s.start_ms = a.start_ms; delete s.anchor_shot_id; delete s.anchor_offset_ms; }
    if (a.anchor_shot_id) { if (!ctx.p.shots.some((x) => x.id === a.anchor_shot_id)) throw new Error(`shot "${a.anchor_shot_id}" not on the main timeline`); s.anchor_shot_id = a.anchor_shot_id; s.anchor_offset_ms = a.anchor_offset_ms ?? 0; }
    else if (a.anchor_offset_ms !== undefined) { if (!s.anchor_shot_id) throw new Error("sound is not anchored"); s.anchor_offset_ms = a.anchor_offset_ms; }
    if (a.delta_ms) { if (s.anchor_shot_id) s.anchor_offset_ms = (s.anchor_offset_ms ?? 0) + a.delta_ms; else s.start_ms = Math.max(0, s.start_ms + a.delta_ms); }
  },
});
defOp({ name: "update_sound", group: "audio", doc: "Patch raw sound fields (null deletes).", schema: z.strictObject({ sound_id: idArg, set: obj }), run(ctx, a) { const s = mustSound(ctx.p, a.sound_id) as unknown as Record<string, unknown>; for (const [k, v] of Object.entries(a.set)) { if (k === "id") throw new Error("id cannot change"); if (v === null) delete s[k]; else s[k] = v; } } });
function removeSound(ctx: OpCtx, id: string): void {
  const i = ctx.p.sounds.findIndex((s) => s.id === id);
  if (i < 0) throw new Error(`sound "${id}" not found`);
  ctx.p.sounds.splice(i, 1);
  for (const s of ctx.p.sounds) if (s.effects?.compressor?.sidechain_asset_id === id) delete s.effects.compressor.sidechain_asset_id;
  for (const { shot } of allShots(ctx.p)) {
    shot.bindings = shot.bindings?.filter((b) => b.sound_id !== id);
    walkItems(shot.items, (it) => { it.bindings = it.bindings?.filter((b) => b.sound_id !== id); if (it.layer_fx?.spectrum?.sound_id === id) delete it.layer_fx.spectrum.sound_id; });
  }
}
defOp({ name: "remove_sound", group: "audio", doc: "Delete a sound (bindings/sidechains pointing at it are dropped).", schema: z.strictObject({ sound_id: idArg }), run(ctx, a) { removeSound(ctx, a.sound_id); } });
defOp({ name: "delete_sound", group: "audio", doc: "Alias of remove_sound (v0.1 name).", schema: z.strictObject({ sound_id: idArg }), run(ctx, a) { removeSound(ctx, a.sound_id); } });

defOp({
  name: "set_audio_mix", group: "audio", doc: "Mix dials of a sound (sound_id) or video layer (item_id): volume 0–4, pan, muted, fade_in/out, speed, loop, duck_under_speech (null clears), category.",
  schema: z.strictObject({ sound_id: z.string().optional(), item_id: z.string().optional(), volume: z.number().min(0).max(4).optional(), pan: z.number().min(-1).max(1).optional(), muted: z.boolean().optional(), fade_in_ms: msInt.optional(), fade_out_ms: msInt.optional(), speed: z.number().min(0.5).max(2).optional(), loop: z.boolean().optional(), duck_under_speech: soundFields.duck_under_speech.nullable(), category: z.string().optional() }),
  run(ctx, a) {
    const t = audioTarget(ctx, a);
    const bag = audioBag(t);
    for (const [k, v] of Object.entries(a)) {
      if (k === "sound_id" || k === "item_id" || v === undefined) continue;
      if (t.kind === "video" && ["speed", "loop", "duck_under_speech", "category"].includes(k)) throw new Error(`"${k}" applies to sounds; video audio follows its pieces`);
      if (v === null) delete bag[k]; else bag[k] = v;
    }
    if (t.kind === "video") ctx.modified.add(t.shot.id);
  },
});

defOp({
  name: "normalize_audio", group: "audio", doc: "Peak-normalize a sound or video layer's audio to peak_db (default -1 dBFS) by setting its volume.",
  schema: z.strictObject({ sound_id: z.string().optional(), item_id: z.string().optional(), peak_db: z.number().min(-24).max(0).default(-1) }),
  async run(ctx, a) {
    const t = audioTarget(ctx, a);
    const src = t.kind === "sound" ? t.s.src : t.v.src;
    const pk = t.kind === "sound" ? await ctx.oracle.peak(src, t.s.trim_start_ms, t.s.trim_end_ms) : await ctx.oracle.peak(src, t.v.pieces[0].src_in_ms, t.v.pieces[t.v.pieces.length - 1].src_out_ms);
    if (!Number.isFinite(pk.peak_db) || pk.peak_db < -90) throw new Error("the audio is silent");
    const vol = Math.min(4, Math.pow(10, (a.peak_db - pk.peak_db) / 20));
    audioBag(t).volume = Number(vol.toFixed(4));
    ctx.info.measured_peak_db = Number(pk.peak_db.toFixed(2));
    ctx.info.volume = audioBag(t).volume;
    if (t.kind === "video") ctx.modified.add(t.shot.id);
  },
});

defOp({
  name: "set_audio_effects", group: "audio", doc: "FFmpeg DSP rack on a sound or video layer: eq (≤5 bands lowshelf|highshelf|peak|lowpass|highpass), DJ filter -1..1, compressor (+sidechain_asset_id: duck under another sound/video), distortion tape|tube|console|fuzz, delay (ms or bpm+note, feedback, mix, ping_pong), reverb room|hall|plate|cavern (mix, decay, predelay), voice natural|podcast|broadcast|cinematic|intimate (amount, target_lufs, trims clean/de_ess/body/presence/air/leveling/density). null removes a unit.",
  schema: z.strictObject({ sound_id: z.string().optional(), item_id: z.string().optional(), eq: z.array(obj).max(5).nullable().optional(), filter: z.number().min(-1).max(1).nullable().optional(), compressor: obj.nullable().optional(), distortion: obj.nullable().optional(), delay: obj.nullable().optional(), reverb: obj.nullable().optional(), voice: obj.nullable().optional() }),
  run(ctx, a) {
    const t = audioTarget(ctx, a);
    const bag = audioBag(t);
    const fx: Record<string, unknown> = { ...((bag.effects as Record<string, unknown>) ?? {}) };
    for (const [k, v] of Object.entries(a)) { if (k === "sound_id" || k === "item_id" || v === undefined) continue; if (v === null) delete fx[k]; else fx[k] = v; }
    const r = AudioFxSchema.safeParse(fx);
    if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    const d = r.data.delay;
    if (d && d.time_ms === undefined && !(d.bpm && d.note)) throw new Error("delay needs time_ms or bpm + note");
    if (r.data.compressor?.sidechain_asset_id && r.data.compressor.sidechain_asset_id === (t.kind === "sound" ? t.s.id : t.v.id)) throw new Error("a sound cannot sidechain itself");
    if (Object.keys(r.data).length) bag.effects = r.data; else delete bag.effects;
    if (t.kind === "video") ctx.modified.add(t.shot.id);
  },
});

const LANE_RANGE: Record<string, [number, number]> = { volume: [0, 4], pan: [-1, 1], filterHighpass: [20, 20000], filterLowpass: [20, 20000], reverbMix: [0, 1], delayMix: [0, 1], distortionMix: [0, 1] };
defOp({
  name: "automate_audio", group: "audio", doc: "Keyframe an audio lane over the sound's own time (ms from its start): volume | pan | filterHighpass | filterLowpass (Hz) | reverbMix | delayMix | distortionMix; keys [{t, v, ease}]; null clears the lane.",
  schema: z.strictObject({ sound_id: z.string().optional(), item_id: z.string().optional(), lane: z.enum(AUDIO_AUTOMATION_LANES), keys: z.array(z.strictObject({ t: msInt, v: z.number(), ease: EasingSchema.optional() })).min(1).max(2000).nullable() }),
  run(ctx, a) {
    const t = audioTarget(ctx, a);
    const bag = audioBag(t);
    const auto: Record<string, unknown> = { ...((bag.automation as Record<string, unknown>) ?? {}) };
    if (a.keys === null) delete auto[a.lane];
    else {
      const [lo, hi] = LANE_RANGE[a.lane];
      const ks = [...a.keys].sort((x, y) => x.t - y.t);
      for (let i = 1; i < ks.length; i++) if (ks[i].t === ks[i - 1].t) throw new Error("automation keys need distinct t");
      for (const k of ks) if (k.v < lo || k.v > hi) throw new Error(`${a.lane} value ${k.v} out of range ${lo}..${hi}`);
      if ((a.lane === "reverbMix" && !(bag.effects as Record<string, unknown>)?.reverb) || (a.lane === "delayMix" && !(bag.effects as Record<string, unknown>)?.delay) || (a.lane === "distortionMix" && !(bag.effects as Record<string, unknown>)?.distortion)) throw new Error(`${a.lane} needs the matching unit in set_audio_effects first`);
      auto[a.lane] = ks;
    }
    if (Object.keys(auto).length) bag.automation = auto; else delete bag.automation;
    if (t.kind === "video") ctx.modified.add(t.shot.id);
  },
});

// ───────────── captions ─────────────

const capStyle = {
  style: z.enum(["bold-pop", "karaoke", "subtitle"]).optional(), highlight: z.enum(["none", "color", "fill", "pop"]).optional(),
  font: z.string().optional(), font_url: z.string().optional(), size: z.number().positive().optional(), weight: z.number().optional(), color: z.string().optional(), active_color: z.string().optional(), active_bg: z.string().nullable().optional(),
  scale: z.number().min(1).max(1.6).optional(), active_scale: z.number().min(1).max(1.6).optional(), max_words_per_line: z.number().int().positive().optional(), max_chars_per_line: z.number().int().positive().optional(),
  lines: z.union([z.literal(1), z.literal(2)]).optional(), max_lines: z.union([z.literal(1), z.literal(2)]).optional(), safe_margin_x: z.number().nonnegative().optional(),
  text_case: z.enum(["none", "upper", "lower", "title", "small-caps"]).optional(), stroke: z.strictObject({ color: z.string(), width: z.number().nonnegative() }).nullable().optional(),
  bg: z.strictObject({ color: z.string(), padding_x: z.number().nonnegative(), padding_y: z.number().nonnegative(), radius: z.number().nonnegative() }).nullable().optional(),
};
const STYLE_DEFAULTS: Record<string, Record<string, unknown>> = {
  "bold-pop": { size: 76, weight: 900, color: "#ffffff", active_color: "#FFD43B", highlight: "pop", active_scale: 1.12, max_words_per_line: 3, max_lines: 1, text_case: "upper", stroke: { color: "#000000", width: 6 } },
  karaoke: { size: 64, weight: 800, color: "#ffffffaa", active_color: "#ffffff", highlight: "fill", active_bg: "#7C3AED", max_words_per_line: 4, max_lines: 2 },
  subtitle: { size: 44, weight: 600, color: "#ffffff", active_color: "#ffffff", highlight: "none", max_chars_per_line: 38, max_lines: 2, bg: { color: "#000000aa", padding_x: 18, padding_y: 10, radius: 10 } },
};
function capPatch(a: Record<string, unknown>): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) {
    if (v === undefined || ["item_id", "shot_id", "ref", "source_item_id", "sound_id", "words", "x", "y", "w", "start_ms", "end_ms", "id"].includes(k)) continue;
    const kk = k === "scale" ? "active_scale" : k === "lines" ? "max_lines" : k;
    o[kk] = v;
  }
  return o;
}

defOp({
  name: "add_captions", group: "captions", doc: "Word-timed captions from a video layer's speech (source_item_id; mapped through its pieces so cuts/speed stay in sync) or explicit words: style bold-pop|karaoke|subtitle + every set_captions dial.",
  schema: z.strictObject({ ref: refName, id: z.string().optional(), shot_id: idArg, source_item_id: z.string().optional(), words: z.array(z.strictObject({ text: z.string().min(1), start_ms: msInt, end_ms: msInt })).optional(), x: z.number().optional(), y: z.number().optional(), w: z.number().positive().optional(), start_ms: msInt.optional(), end_ms: msInt.optional(), ...capStyle }),
  async run(ctx, a) {
    const shot = findShot(ctx.p, a.shot_id);
    let words = a.words;
    if (!words) {
      if (!a.source_item_id) throw new Error("give words or source_item_id (a video layer with speech)");
      const v = mustType(ctx.p, a.source_item_id, "video");
      if (v.shot !== shot) throw new Error("the source video must be in this shot");
      const vi = v.item as VideoItem;
      const h = await ctx.oracle.hear(vi.src);
      if (h.asr === "none" || !h.words.length) throw new Error("no transcript available for this video (ASR found no words)");
      words = [];
      for (const w of h.words) {
        const s = sourceToTimeline(vi, w.start_ms), e = sourceToTimeline(vi, w.end_ms);
        if (s === null) continue;
        words.push({ text: w.text, start_ms: s, end_ms: Math.max(s + 40, e ?? s + Math.round((w.end_ms - w.start_ms) / (vi.pieces[0].speed ?? 1))) });
      }
      if (!words.length) throw new Error("no spoken words fall inside the visible pieces");
    }
    const style = a.style ?? "bold-pop";
    const W = ctx.p.stage.width, H = ctx.p.stage.height;
    const margin = Math.round(W * 0.08);
    const it: Record<string, unknown> = {
      ...STYLE_DEFAULTS[style], ...capPatch(a), style, id: a.id, type: "captions", words,
      x: a.x ?? margin, y: a.y ?? Math.round(H * (style === "subtitle" ? 0.82 : 0.66)), w: a.w ?? W - 2 * margin,
      start_ms: a.start_ms ?? Math.max(0, Math.min(...words.map((w) => w.start_ms)) - 50), end_ms: a.end_ms ?? Math.min(shot.duration_ms, Math.max(...words.map((w) => w.end_ms)) + 300),
      source_item_id: a.source_item_id,
    };
    if (it.active_bg === null) delete it.active_bg;
    if (it.stroke === null) delete it.stroke;
    if (it.bg === null) delete it.bg;
    if (ctx.p.brand?.colors?.accent && !a.active_color) it.active_color = ctx.p.brand.colors.accent;
    return insertItem(ctx, a.shot_id, strip(it), undefined);
  },
});

defOp({
  name: "set_captions", group: "captions", doc: "Caption styling: style, highlight none|color|fill|pop, scale (active word 1–1.6), max_words_per_line, max_chars_per_line, lines 1|2, colors, active_bg, font/size/weight, text_case, stroke, bg box, safe_margin_x, position (x, y, w). null clears optional dials.",
  schema: z.strictObject({ item_id: idArg, x: z.number().optional(), y: z.number().optional(), w: z.number().positive().optional(), ...capStyle }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "captions");
    const c = l.item as CaptionsItem as unknown as Record<string, unknown>;
    if (a.style && a.style !== (l.item as CaptionsItem).style) Object.assign(c, STYLE_DEFAULTS[a.style]);
    for (const [k, v] of Object.entries(capPatch(a))) { if (v === null) delete c[k]; else c[k] = v; }
    for (const k of ["x", "y", "w"] as const) if (a[k] !== undefined) c[k] = a[k];
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "edit_transcript", group: "captions", doc: "Edit caption words: fix [{index, text}] or replace [{find, replace, all}]; delete_indices removes words — with cut_media: true their spoken time is also cut from the source video (text-based editing, rippled).",
  schema: z.strictObject({ item_id: idArg, fix: z.array(z.strictObject({ index: z.number().int().nonnegative(), text: z.string().min(1) })).optional(), replace: z.array(z.strictObject({ find: z.string().min(1), replace: z.string(), all: z.boolean().optional(), ignore_case: z.boolean().optional() })).optional(), delete_indices: z.array(z.number().int().nonnegative()).optional(), cut_media: z.boolean().optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "captions");
    const c = l.item as CaptionsItem;
    for (const f of a.fix ?? []) { if (!c.words[f.index]) throw new Error(`word index ${f.index} out of range (${c.words.length} words)`); c.words[f.index].text = f.text; }
    for (const r of a.replace ?? []) {
      let n = 0;
      for (const w of c.words) {
        const hit = r.ignore_case ? w.text.toLowerCase().includes(r.find.toLowerCase()) : w.text.includes(r.find);
        if (!hit || (n > 0 && !r.all)) continue;
        w.text = w.text.replace(new RegExp(r.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), r.ignore_case ? "gi" : "g"), r.replace);
        n++;
      }
      if (!n) throw new Error(`"${r.find}" not found in the transcript`);
    }
    c.words = c.words.filter((w) => w.text.trim().length);
    if (a.delete_indices?.length) {
      const del = new Set(a.delete_indices);
      for (const i of del) if (!c.words[i]) throw new Error(`word index ${i} out of range`);
      const ranges = c.words.filter((_, i) => del.has(i)).map((w) => [w.start_ms, w.end_ms] as [number, number]);
      c.words = c.words.filter((_, i) => !del.has(i));
      if (a.cut_media) {
        if (!c.source_item_id) throw new Error("cut_media needs captions made from a video (source_item_id)");
        const v = mustType(ctx.p, c.source_item_id, "video");
        ctx.info.removed_ms = rippleCut(ctx, l.shot, ranges, v.item as VideoItem);
      }
    }
    if (!c.words.length) throw new Error("all words removed (delete the captions layer instead)");
    ctx.modified.add(l.shot.id);
  },
});

// ───────────── brand ─────────────

defOp({
  name: "update_brand", group: "brand", doc: "Set / merge the project brand: name, colors {role: color}, fonts {role: family}, logo, source_url, motion {easing, duration_ms, stagger_ms, energy}. null removes keys.",
  schema: z.strictObject({ name: z.string().optional(), colors: z.record(z.string(), z.string().nullable()).optional(), fonts: z.record(z.string(), z.string().nullable()).optional(), logo: z.string().nullable().optional(), source_url: z.string().optional(), motion: obj.nullable().optional(), replace: z.boolean().optional() }),
  run(ctx, a) {
    const cur = a.replace ? { colors: {}, fonts: {} } : structuredClone(ctx.p.brand ?? { colors: {}, fonts: {} });
    const { replace, ...rest } = a; void replace;
    merge(cur as Record<string, unknown>, rest as Record<string, unknown>);
    ctx.p.brand = BrandSchema.parse(cur);
  },
});

export { syncVideoEnd };
