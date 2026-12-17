import { z } from "zod";
import { shotOffsetsOf, soundStart } from "./math.js";
import { walkItems, type Project, type Item, type Piece } from "./schema.js";

import { linkSchema } from "./recipe.js";
type Link = z.infer<typeof linkSchema>;
type Timed = {
  id: string; start_ms?: number; end_ms?: number; keys?: {t: number}[];
  words?: {start_ms:number;end_ms:number}[]; pieces?: Piece[]; src?: string;
};
type Entry = { base: number; t: Timed; start: number; end: number; shot?: string; item?: Item };

function indexProject(p: Project) {
  const nodes = new Map<string, Entry>();
  for (const shots of [p.shots, ...p.comps.map(c => c.shots)]) {
    const offsets = shotOffsetsOf(shots);
    for (const [i, shot] of shots.entries()) {
      const base = offsets[i].start_ms;
      nodes.set(shot.id, {base, t: shot, start: base, end: base + shot.duration_ms, shot: shot.id});
      function add(t: Timed, item?: Item) {
        nodes.set(t.id, {base, t, start: base + (t.start_ms ?? 0), end: base + (t.end_ms ?? shot.duration_ms), shot: shot.id, item});
      }
      for (const m of [...shot.moves ?? [], ...shot.camera?.moves ?? [], ...shot.effects ?? []]) add(m);
      walkItems(shot.items, it => {
        add(it, it);
        for (const m of [...it.moves ?? [], ...it.effects ?? []]) add(m);
      });
    }
  }
  for (const s of p.sounds) {
    const start = soundStart(p, s);
    nodes.set(s.id, {base: 0, t: s, start, end: start + ((s.trim_end_ms ?? 0) - (s.trim_start_ms ?? 0)) / (s.speed ?? 1)});
    for (const m of s.moves ?? []) nodes.set(m.id, {base: 0, t: m, start:m.start_ms, end:m.end_ms});
  }
  for(const s of p.splices??[]){
    const start=s.start_ms??nodes.get(s.to_item_id??s.to_shot_id)?.start;
    if(start===undefined)throw new Error("missing splice edge for "+s.id);
    nodes.set(s.id,{base:0,t:s,start,end:s.end_ms??start+Math.max(1,s.duration_ms)});
  }
  return nodes;
}

const expr = /^(?:@([\w.:-]+?)|([\w.#:-]+)\.(start|end))(?:\s*([+-])\s*(\d+(?:\.\d+)?)\s*(f|ms))?$/;
export function bindAnchor(p: Project, link: Link) {
  const links = p.anchors ??= [];
  const i = links.findIndex(l => l.target_id === link.target_id);
  if (i >= 0) links.splice(i, 1);
  if (!link.anchor && !link.anchor_lock && !link.pin_to_range) return;
  if ([link.anchor, link.anchor_lock, link.pin_to_range].filter(Boolean).length > 1) throw new Error("choose anchor, anchor_lock or pin_to_range");
  if (link.anchor_lock) {
    const nodes = indexProject(p);
    const a = nodes.get(link.target_id), b = nodes.get(link.anchor_lock);
    if (!a || !b) throw new Error("unknown anchor lock target " + link.anchor_lock);
    link.offset_ms = a.start - b.start;
    link.tail_ms = a.end - b.end;
  }
  links.push(link);
}

// Project markers and shot offsets are global. Stored layer times remain local.
// Visit parents first and move embedded word/key times with their owning interval.
export function rippleAnchors(p: Project, changed?: Set<string>) {
  if (!p.anchors?.length) return;
  const nodes = indexProject(p);
  const links = new Map(p.anchors.map(l => [l.target_id, l]));
  const active = new Set<string>(), done = new Set<string>();
  function time(s: string): number {
    const m = expr.exec(s.trim());
    if (!m) throw new Error("invalid time anchor: " + s);
    let value: number;
    if (m[1]) {
      const markers = p.markers.filter(r => r.id === m[1] || r.label === m[1]);
      if (markers.length !== 1) throw new Error("missing or ambiguous marker @" + m[1]);
      value = markers[0].at_ms;
    } else {
      const n = visit(m[2]);
      value = m[3] === "start" ? n.start : n.end;
    }
    return Math.round(value + (m[4] === "-" ? -1 : 1) * Number(m[5] ?? 0) * (m[6] === "f" ? 1000 / p.stage.fps : 1));
  }
  function visit(id: string): Entry {
    const n = nodes.get(id);
    if (!n) throw new Error("missing anchor target " + id);
    if (active.has(id)) throw new Error("anchor cycle " + [...active, id].join(" → "));
    const l = links.get(id);
    if (!l || done.has(id)) return n;
    active.add(id);
    let a = n.start, b = n.end;
    if (l.pin_to_range || l.anchor_lock) {
      const ref = visit((l.pin_to_range ?? l.anchor_lock)!);
      a = ref.start + (l.offset_ms ?? 0);
      b = ref.end + (l.tail_ms ?? 0);
      if (l.anchor_lock && n.t.src && ref.t.src === n.t.src && ref.t.pieces && n.t.pieces)
        n.t.pieces = structuredClone(ref.t.pieces);
    } else {
      const ex = typeof l.anchor === "string" ? {start:l.anchor} : l.anchor!;
      if (ex.start) a = time(ex.start);
      b = ex.end ? time(ex.end) : a + (n.end - n.start);
    }
    const sound = p.sounds.find(s => s.id === id);
    if (a < n.base || (!sound && b <= a)) throw new Error("invalid anchored interval for " + id);
    if (n.shot === id) throw new Error("shot edges are anchor sources, not movable layers");
    const d = a - n.start;
    if (d || b !== n.end || (n.t.start_ms===undefined && p.splices?.some(s=>s.id===id))) {
      const old = n.start - n.base;
      const shift = (ms: number) => Math.max(0, Math.round(ms + d));
      const retime = (ms: number) => Math.round(a - n.base + (ms - old) * (b - a) / Math.max(1, n.end - n.start));
      for (const w of n.t.words ?? []) { w.start_ms = shift(w.start_ms); w.end_ms = shift(w.end_ms); }
      for (const k of n.t.keys ?? []) k.t = retime(k.t);
      for (const m of n.item?.moves ?? []) if (!links.has(m.id)) {
        const f = l.pin_to_range ? retime : shift;
        m.start_ms = f(m.start_ms); m.end_ms = f(m.end_ms);
        for (const k of m.keys ?? []) k.t = f(k.t);
        const entry = nodes.get(m.id)!;
        entry.start = n.base + m.start_ms; entry.end = n.base + m.end_ms;
      }
      if (sound) {
        delete sound.anchor_shot_id; delete sound.anchor_offset_ms;
        sound.start_ms = a + Math.max(0, sound.start_ms - n.start);
        if (l.pin_to_range) sound.trim_end_ms = Math.round((sound.trim_start_ms ?? 0) + (b - a) * (sound.speed ?? 1));
      } else {
        n.t.start_ms = a - n.base;
        n.t.end_ms = b - n.base;
      }
      if (n.shot) changed?.add(n.shot);
      n.start = a; n.end = b;
    }
    active.delete(id); done.add(id);
    return n;
  }
  for (const key of links.keys()) visit(key);
}
