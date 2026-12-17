// cue v0.2 — time surgery: slice items at a cut (baking every lane so poses are continuous), ripple maps, NLE piece edits.
import { evalLane, laneBlocks, pieceDuration, pieceLayout, positionAt } from "../math.js";
import { itemLane } from "../lanes.js";
import type { CaptionsItem, Item, Move, Piece, Shot, VideoItem, BoxItem, GroupItem } from "../schema.js";
import { childrenOf } from "../schema.js";

export type TimeMap = (t: number) => number;

const r = Math.round;

/** Apply a monotone time map to every timestamp of an item (recursively), dropping moves collapsed to nothing. */
export function remapItem(it: Item, f: TimeMap): void {
  it.start_ms = Math.max(0, r(f(it.start_ms)));
  it.end_ms = Math.max(it.start_ms + 1, r(f(it.end_ms)));
  if (it.moves) {
    it.moves = it.moves.flatMap((m) => {
      const s = r(f(m.start_ms)), e = r(f(m.end_ms));
      const keys = m.keys?.map((k) => ({ ...k, t: r(f(k.t)) })).filter((k, i, a) => i === 0 || k.t > a[i - 1].t);
      if (e <= s && m.ease !== "hold") return m.end_ms > m.start_ms ? [{ ...m, start_ms: s, end_ms: s + 1, keys: undefined, ...(m.keys ? { pin: true, to: m.keys[m.keys.length - 1].v } : {}) } as Move] : [];
      const out = { ...m, start_ms: s, end_ms: e } as Move;
      if (keys) { if (keys.length >= 2) { keys[0].t = s; keys[keys.length - 1].t = e; out.keys = keys; } else { delete out.keys; if (typeof m.keys![m.keys!.length - 1].v === "number") { out.pin = true; out.to = m.keys![m.keys!.length - 1].v; } else out.to = m.keys![m.keys!.length - 1].v; } }
      return [out];
    });
  }
  for (const e of it.effects ?? []) { if (e.start_ms !== undefined) e.start_ms = r(f(e.start_ms)); if (e.end_ms !== undefined) e.end_ms = r(f(e.end_ms)); }
  if (it.type === "captions") for (const w of it.words) { w.start_ms = r(f(w.start_ms)); w.end_ms = Math.max(w.start_ms + 1, r(f(w.end_ms))); }
  if (it.type === "group") for (const g of (it as GroupItem).group_anims ?? []) { const s = r(f(g.start_ms)); g.duration_ms = Math.max(1, r(f(g.start_ms + g.duration_ms)) - s); g.start_ms = s; }
  if (it.type === "box") {
    const b = it as BoxItem;
    for (const m of b.repeat?.morphs ?? []) { const s = r(f(m.at_ms)); m.duration_ms = Math.max(1, r(f(m.at_ms + m.duration_ms)) - s); m.at_ms = s; }
    for (const ae of b.arrange_effects ?? []) { if (ae.start_ms !== undefined) ae.start_ms = r(f(ae.start_ms)); if (ae.end_ms !== undefined) ae.end_ms = r(f(ae.end_ms)); }
  }
  for (const c of childrenOf(it) ?? []) remapItem(c, f);
}

/** Apply a time map to a whole shot: items, shot moves, camera moves/cuts/auto points, effects. */
export function remapShot(s: Shot, f: TimeMap, newDuration: number): void {
  for (const it of s.items) remapItem(it, f);
  s.items = s.items.filter((it) => it.start_ms < newDuration);
  for (const it of s.items) it.end_ms = Math.min(it.end_ms, newDuration);
  const shell = { type: "adjustment", id: "_", start_ms: 0, end_ms: 1, x: 0, y: 0, moves: s.moves } as unknown as Item;
  if (s.moves) { remapItem(shell, f); s.moves = shell.moves; }
  s.camera.moves = s.camera.moves.flatMap((m) => {
    const st = r(f(m.start_ms)), en = r(f(m.end_ms));
    if (en <= st) return [];
    const chans = m.channels ? Object.fromEntries(Object.entries(m.channels).map(([k, c]) => [k, { ...c, ...(c!.start_ms !== undefined ? { start_ms: r(f(c!.start_ms)) } : {}), ...(c!.end_ms !== undefined ? { end_ms: r(f(c!.end_ms)) } : {}) }])) : undefined;
    return [{ ...m, start_ms: st, end_ms: en, ...(chans ? { channels: chans } : {}) }];
  });
  for (const c of s.camera.cuts) c.at_ms = r(f(c.at_ms));
  const optics=s.camera.optics;
  if(optics?.spline_journey){
    const keys=optics.spline_journey.map(k=>({...k,t:r(f(k.t))})).filter((k,i,list)=>!i||list[i-1].t<k.t);
    if(keys.length>=2)optics.spline_journey=keys;
    else delete optics.spline_journey;
  }
  for(const hit of optics?.impact_shake??[])hit.at_ms=r(f(hit.at_ms));
  if (s.camera.auto) s.camera.auto.points = s.camera.auto.points.map((p) => ({ ...p, t: r(f(p.t)) }));
  for (const e of s.effects ?? []) { if (e.start_ms !== undefined) e.start_ms = r(f(e.start_ms)); if (e.end_ms !== undefined) e.end_ms = r(f(e.end_ms)); }
  s.duration_ms = newDuration;
}

/** Map that removes [a,b) ranges (sorted, disjoint) — times inside a range collapse to its start. */
export function cutMap(ranges: Array<[number, number]>): TimeMap {
  const rs = [...ranges].sort((x, y) => x[0] - y[0]);
  return (t) => {
    let removed = 0;
    for (const [a, b] of rs) {
      if (t >= b) removed += b - a;
      else if (t > a) { removed += t - a; break; }
      else break;
    }
    return t - removed;
  };
}

// ───────────────────────────── slicing an item at a cut ─────────────────────────────

const SAMPLE_MS = 33;

function bakeLaneTail(it: Item, prop: string, at: number): Move[] {
  const blocks = laneBlocks(it.moves, prop);
  if (!blocks.length) return [];
  const out: Move[] = [];
  const kind = prop === "position" ? "number" : itemLane(it, prop).kind;
  const rest = prop === "position" ? 0 : itemLane(it, prop).rest;
  const valAt = (t: number) => evalLane(rest, blocks, t, kind).final;
  const spanning = blocks.find((b) => b.start_ms < at && b.end_ms > at);
  if (prop === "position") {
    const pos = (t: number) => positionAt(it, t)!;
    if (spanning) {
      const n = Math.min(511, Math.max(2, Math.ceil((spanning.end_ms - at) / SAMPLE_MS) + 1));
      const pts: Array<[number, number]> = [];
      for (let i = 0; i < n; i++) { const p = pos(at + ((spanning.end_ms - at) * i) / (n - 1)); pts.push([p.x, p.y]); }
      out.push({ id: spanning.id, prop, start_ms: 0, end_ms: spanning.end_ms - at, ease: "linear", path: { points: pts, orient: spanning.path?.orient, orient_offset_deg: spanning.path?.orient_offset_deg } } as Move);
    } else if (blocks.some((b) => b.end_ms <= at)) {
      const p = pos(at);
      const last = [...blocks].reverse().find((b) => b.end_ms <= at)!;
      out.push({ id: last.id, prop, start_ms: 0, end_ms: 0, ease: "hold", path: { points: [[p.x, p.y], [p.x, p.y]], orient: last.path?.orient, orient_offset_deg: last.path?.orient_offset_deg } } as Move);
    }
  } else if (spanning) {
    const len = spanning.end_ms - at;
    const n = Math.min(2000, Math.max(2, Math.ceil(len / SAMPLE_MS) + 1));
    const keys = Array.from({ length: n }, (_, i) => { const t = i === n - 1 ? len : r((len * i) / (n - 1)); return { t, v: valAt(at + t) }; }).filter((k, i, a) => i === 0 || k.t > a[i - 1].t);
    out.push({ id: spanning.id, prop, start_ms: 0, end_ms: len, ease: "linear", keys: keys.map((k) => (kind === "color" ? { ...k, ease: "linear" as const } : k)) } as Move);
  } else if (blocks.some((b) => b.end_ms <= at)) {
    const v = valAt(at);
    const last = [...blocks].reverse().find((b) => b.end_ms <= at)!;
    out.push(kind === "color" ? ({ id: last.id, prop, start_ms: 0, end_ms: 0, ease: "hold", from: v, to: v } as Move) : ({ id: last.id, prop, start_ms: 0, end_ms: 0, ease: "hold", pin: true, to: v } as Move));
  }
  for (const b of blocks) if (b.start_ms >= at) out.push({ ...b, start_ms: b.start_ms - at, end_ms: b.end_ms - at, keys: b.keys?.map((k) => ({ ...k, t: k.t - at })) } as Move);
  return out;
}

/** Split pieces at item-local offset `off`; returns [head, tail]. */
export function splitPieces(pieces: Piece[], off: number): [Piece[], Piece[]] {
  const head: Piece[] = [], tail: Piece[] = [];
  let cur = 0;
  for (const pc of pieces) {
    const d = pieceDuration(pc);
    if (cur + d <= off) head.push(pc);
    else if (cur >= off) tail.push(pc);
    else {
      const local = off - cur;
      if (pc.hold_ms !== undefined) { head.push({ ...pc, hold_ms: Math.max(1, r(local)) }); tail.push({ ...pc, hold_ms: Math.max(1, r(pc.hold_ms - local)) }); }
      else {
        const sp = pc.speed ?? 1;
        const srcCut = pc.reversed ? r((pc.src_out_ms ?? 0) - local * sp) : r(pc.src_in_ms + local * sp);
        if (pc.reversed) { head.push({ ...pc, src_in_ms: srcCut }); tail.push({ ...pc, src_out_ms: srcCut }); }
        else { head.push({ ...pc, src_out_ms: srcCut }); tail.push({ ...pc, src_in_ms: srcCut }); }
      }
    }
    cur += d;
  }
  return [head, tail];
}

/** Remove item-local [a,b) from pieces (keeps the rest contiguous). */
export function cutPieces(pieces: Piece[], a: number, b: number): Piece[] {
  const [head] = splitPieces(pieces, a);
  const [, tail] = splitPieces(pieces, b);
  return [...head, ...tail].filter((p) => pieceDuration(p) >= 1);
}

/** Total duration of finite pieces (Infinity if the last is open-ended). */
export function piecesDuration(pieces: Piece[]): number {
  return pieces.reduce((s, p) => s + pieceDuration(p), 0);
}

/** Close an open-ended last piece using the item's on-screen span. */
export function closePieces(v: VideoItem): void {
  const lay = pieceLayout(v);
  const last = lay[lay.length - 1];
  if (last && last.end === Infinity) {
    const span = v.end_ms - v.start_ms - last.start;
    last.piece.src_out_ms = r(last.piece.src_in_ms + Math.max(1, span) * (last.piece.speed ?? 1));
  }
}

/** Make the pieces end exactly at the layer's end: the piece crossing end_ms is trimmed to its visible part, later pieces dropped. */
export function fitPiecesToItem(v: VideoItem): void {
  closePieces(v);
  const len = v.end_ms - v.start_ms;
  const keep: typeof v.pieces = [];
  for (const L of pieceLayout(v)) {
    if (L.start >= len) break;
    const pc = L.piece;
    if (L.end > len) {
      const vis = len - L.start;
      if (pc.hold_ms !== undefined) pc.hold_ms = r(vis);
      else if (pc.reversed) pc.src_in_ms = r((pc.src_out_ms ?? 0) - vis * (pc.speed ?? 1));
      else pc.src_out_ms = r(pc.src_in_ms + vis * (pc.speed ?? 1));
    }
    keep.push(pc);
  }
  if (keep.length) v.pieces = keep;
}

/**
 * Slice an item at shot-local `at`. Returns [head, tail] where tail is re-based so that its own clock starts at `rebase`
 * (pass `at` when the tail moves to a new shot; 0 to keep the same shot). Lanes in the tail are baked so the pose at the cut is identical.
 */
export function sliceItem(it: Item, at: number, rebase: number, freshId: (p: string) => string): [Item | null, Item | null] {
  if (it.end_ms <= at) return [it, null];
  if (it.start_ms >= at) { const t = structuredClone(it); remapItem(t, (x) => x - rebase); return [null, t]; }
  const head = structuredClone(it);
  const tail = structuredClone(it);
  head.end_ms = at;
  delete head.exit;
  if (head.moves) head.moves = head.moves.filter((m) => m.start_ms < at).map((m) => (m.end_ms > at ? m : m));
  // tail: bake every lane at the cut
  const props = [...new Set((it.moves ?? []).map((m) => m.prop))];
  const tailMoves: Move[] = [];
  for (const p of props) tailMoves.push(...bakeLaneTail(it, p, at));
  tail.moves = tailMoves.length ? tailMoves.map((m) => ({ ...m, id: freshId(m.id.replace(/_\d+$/, "")), start_ms: m.start_ms + (at - rebase), end_ms: m.end_ms + (at - rebase), keys: m.keys?.map((k) => ({ ...k, t: k.t + (at - rebase) })) } as Move)) : undefined;
  tail.id = freshId(it.id.replace(/_\d+$/, ""));
  tail.start_ms = at - rebase;
  tail.end_ms = it.end_ms - rebase;
  delete tail.entrance;
  for (const e of tail.effects ?? []) { e.id = freshId(e.id.replace(/_\d+$/, "")); if (e.start_ms !== undefined) e.start_ms = Math.max(0, e.start_ms - rebase); if (e.end_ms !== undefined) e.end_ms = Math.max(1, e.end_ms - rebase); }
  for (const b of tail.bindings ?? []) b.id = freshId(b.id.replace(/_\d+$/, ""));
  for (const f of tail.fills ?? []) { const old = f.id; f.id = freshId(old.replace(/_\d+$/, "")); for (const m of tail.moves ?? []) m.prop = m.prop.replace(`:${old}`, `:${f.id}`); }
  for (const s of tail.shadows ?? []) { const old = s.id; s.id = freshId(old.replace(/_\d+$/, "")); for (const m of tail.moves ?? []) m.prop = m.prop.replace(`:${old}`, `:${s.id}`); }
  for (const e of tail.effects ?? []) void e;
  if (it.type === "video") {
    const [hp, tp] = splitPieces((it as VideoItem).pieces, at - it.start_ms);
    (head as VideoItem).pieces = hp.length ? hp : [(it as VideoItem).pieces[0]];
    (tail as VideoItem).pieces = tp.length ? tp : [(it as VideoItem).pieces[(it as VideoItem).pieces.length - 1]];
  }
  if (it.type === "captions") {
    (head as CaptionsItem).words = (it as CaptionsItem).words.filter((w) => w.start_ms < at);
    (tail as CaptionsItem).words = (it as CaptionsItem).words.filter((w) => w.start_ms >= at).map((w) => ({ ...w, start_ms: w.start_ms - rebase, end_ms: w.end_ms - rebase }));
  }
  if (it.type === "group") (tail as GroupItem).group_anims = (tail as GroupItem).group_anims?.filter((g) => g.start_ms >= at).map((g) => ({ ...g, id: freshId("ganim"), start_ms: g.start_ms - rebase }));
  if (it.type === "box") {
    const tb = tail as BoxItem;
    if (tb.repeat?.morphs) tb.repeat.morphs = tb.repeat.morphs.filter((m) => m.at_ms >= at).map((m) => ({ ...m, id: freshId("morph"), at_ms: m.at_ms - rebase }));
    if (tb.arrange_effects) tb.arrange_effects = tb.arrange_effects.map((ae) => ({ ...ae, id: freshId(ae.id.replace(/_\d+$/, "")), start_ms: ae.start_ms !== undefined ? Math.max(0, ae.start_ms - rebase) : undefined, end_ms: ae.end_ms !== undefined ? Math.max(1, ae.end_ms - rebase) : undefined }));
  }
  const kids = childrenOf(it);
  if (kids) {
    const hk: Item[] = [], tk: Item[] = [];
    for (const k of kids) { const [a, b] = sliceItem(k, at, rebase, freshId); if (a) hk.push(a); if (b) tk.push(b); }
    (head as BoxItem).children = hk;
    (tail as BoxItem).children = tk;
  }
  return [head, tail];
}
