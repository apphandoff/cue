// cue v0.1 — atomic edit_apply: op schemas, $ref binding, lane/camera overlap checks, asset checks, undo snapshot.
import fs from "node:fs";
import { z } from "zod";
import {
  CameraMoveSchema, MoveSchema, TransitionSchema, ProjectSchema, formatZodError, walkItems,
  type BoxItem, type CameraMove, type GroupItem, type Item, type Move, type Project, type Shot, type Sound,
} from "./schema.js";
import { findCameraOverlaps, findLaneOverlaps } from "./math.js";
import { assetPath, readProject, snapshot, writeProject } from "./store.js";

// ───────────────────────────── Op schemas ─────────────────────────────
// Payloads are validated loosely here (objects) and strictly against the full ProjectSchema after each op,
// so error messages always describe the resulting project.

const obj = z.record(z.string(), z.unknown());
const ref = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "ref names must be identifiers").optional();

export const OpSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("add_shot"), ref, shot: obj, index: z.number().int().nonnegative().optional(), after_shot_id: z.string().optional() }),
  z.strictObject({ op: z.literal("update_shot"), shot_id: z.string(), set: obj }),
  z.strictObject({ op: z.literal("delete_shot"), shot_id: z.string() }),
  z.strictObject({ op: z.literal("reorder_shots"), shot_ids: z.array(z.string()) }),
  z.strictObject({ op: z.literal("add_item"), ref, shot_id: z.string(), parent_id: z.string().optional(), index: z.number().int().nonnegative().optional(), item: obj }),
  z.strictObject({ op: z.literal("update_item"), item_id: z.string(), set: obj }),
  z.strictObject({ op: z.literal("delete_item"), item_id: z.string() }),
  z.strictObject({ op: z.literal("group_items"), ref, shot_id: z.string(), item_ids: z.array(z.string()).min(1), group: obj.optional() }),
  z.strictObject({ op: z.literal("add_move"), ref, item_id: z.string().optional(), sound_id: z.string().optional(), move: obj }),
  z.strictObject({ op: z.literal("update_move"), move_id: z.string(), set: obj }),
  z.strictObject({ op: z.literal("delete_move"), move_id: z.string() }),
  z.strictObject({ op: z.literal("set_camera"), shot_id: z.string(), rest: obj.optional(), moves: z.array(obj).optional() }),
  z.strictObject({ op: z.literal("add_camera_move"), ref, shot_id: z.string(), move: obj }),
  z.strictObject({ op: z.literal("delete_camera_move"), shot_id: z.string(), move_id: z.string() }),
  z.strictObject({ op: z.literal("add_sound"), ref, sound: obj }),
  z.strictObject({ op: z.literal("update_sound"), sound_id: z.string(), set: obj }),
  z.strictObject({ op: z.literal("delete_sound"), sound_id: z.string() }),
  z.strictObject({ op: z.literal("set_transition"), shot_id: z.string(), side: z.enum(["in", "out"]), transition: obj.nullable() }),
]);
export type Op = z.infer<typeof OpSchema>;
export const OP_NAMES = OpSchema.options.map((o) => o.shape.op.value);

export class EditError extends Error {
  constructor(public op_index: number, public op_name: string | undefined, message: string) {
    super(`op[${op_index}]${op_name ? ` (${op_name})` : ""}: ${message}`);
  }
}

// ───────────────────────────── Lookup helpers ─────────────────────────────

interface ItemLoc { item: Item; siblings: Item[]; index: number; shot: Shot; parent: Item | null }

export function findItem(project: Project, itemId: string): ItemLoc | null {
  for (const shot of project.shots) {
    const hit = findIn(shot.items, itemId, shot, null);
    if (hit) return hit;
  }
  return null;
}
function findIn(items: Item[], id: string, shot: Shot, parent: Item | null): ItemLoc | null {
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.id === id) return { item: it, siblings: items, index: i, shot, parent };
    const kids = (it as BoxItem | GroupItem).children;
    if (kids) {
      const hit = findIn(kids, id, shot, it);
      if (hit) return hit;
    }
  }
  return null;
}

export function findShot(project: Project, shotId: string): Shot {
  const s = project.shots.find((x) => x.id === shotId);
  if (!s) throw new Error(`shot "${shotId}" not found (have: ${project.shots.map((x) => x.id).join(", ") || "none"})`);
  return s;
}

function allIds(project: Project): Set<string> {
  const ids = new Set<string>();
  for (const s of project.shots) {
    ids.add(s.id);
    for (const m of s.camera?.moves ?? []) ids.add(m.id);
    walkItems(s.items, (it) => { ids.add(it.id); for (const m of it.moves ?? []) ids.add(m.id); });
  }
  for (const s of project.sounds) { ids.add(s.id); for (const m of s.moves ?? []) ids.add(m.id); }
  return ids;
}

function freshId(project: Project, prefix: string): string {
  const ids = allIds(project);
  let n = 1;
  while (ids.has(`${prefix}_${n}`)) n++;
  return `${prefix}_${n}`;
}

/** Apply a shallow `set` patch: `null` deletes a key; `id`/`type`/`children`/`items` cannot be patched. */
function patch<T extends object>(target: T, set: Record<string, unknown>, forbidden: string[]): void {
  const t = target as Record<string, unknown>;
  for (const [k, v] of Object.entries(set)) {
    if (forbidden.includes(k)) throw new Error(`field "${k}" cannot be changed with this op`);
    if (v === null) delete t[k];
    else t[k] = v;
  }
}

// ───────────────────────────── $ref binding ─────────────────────────────

const isIdKey = (k: string) => k === "id" || k.endsWith("_id") || k.endsWith("_ids");

function resolveRefs(value: unknown, refs: Record<string, string>, key = ""): unknown {
  if (typeof value === "string") {
    if (isIdKey(key) && value.startsWith("$")) {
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

// ───────────────────────────── Validation ─────────────────────────────

export function validateProject(project: Project, root?: string): string[] {
  const errs: string[] = [];
  const seen = new Map<string, string>();
  const claim = (id: string, what: string) => {
    if (seen.has(id)) errs.push(`duplicate id "${id}" (${seen.get(id)} and ${what})`);
    else seen.set(id, what);
  };
  for (const s of project.shots) {
    claim(s.id, `shot`);
    for (const m of s.camera?.moves ?? []) claim(m.id, `camera move in shot "${s.id}"`);
    errs.push(...findCameraOverlaps(s.camera?.moves ?? [], s.id));
    walkItems(s.items, (it) => {
      claim(it.id, `${it.type} item in shot "${s.id}"`);
      for (const m of it.moves ?? []) {
        claim(m.id, `move on "${it.id}"`);
        if (m.prop === "volume" && it.type !== "video") errs.push(`move "${m.id}": prop "volume" only applies to video items and sounds`);
        if (m.prop === "radius" && it.type !== "box") errs.push(`move "${m.id}": prop "radius" only applies to box items`);
        if (m.prop === "draw_progress" && it.type !== "shape") errs.push(`move "${m.id}": prop "draw_progress" only applies to shape items`);
      }
      errs.push(...findLaneOverlaps(it.moves, `item "${it.id}"`).filter((e) => !e.includes("duplicate move id")));
      if (root) {
        for (const src of assetRefs(it)) {
          if (!/^https?:\/\//.test(src) && !fs.existsSync(assetPath(root, src))) errs.push(`item "${it.id}": asset not found: ${src}`);
        }
      }
    });
  }
  for (const s of project.sounds) {
    claim(s.id, "sound");
    for (const m of s.moves ?? []) claim(m.id, `move on sound "${s.id}"`);
    errs.push(...findLaneOverlaps(s.moves, `sound "${s.id}"`).filter((e) => !e.includes("duplicate move id")));
    if (root && !fs.existsSync(assetPath(root, s.src))) errs.push(`sound "${s.id}": asset not found: ${s.src}`);
  }
  return errs;
}

export function assetRefs(it: Item): string[] {
  const out: string[] = [];
  if (it.type === "video" || it.type === "image") out.push(it.src);
  if (it.type === "text" && it.font_url) out.push(it.font_url);
  return out;
}

function checkedParse(draft: unknown, root?: string): Project {
  const r = ProjectSchema.safeParse(draft);
  if (!r.success) throw new Error(formatZodError(r.error));
  const errs = validateProject(r.data, root);
  if (errs.length) throw new Error(errs.join("; "));
  return r.data;
}

// ───────────────────────────── Apply ─────────────────────────────

export interface ApplyResult { project: Project; refs: Record<string, string>; modified_shots: string[]; applied: number }

/** Pure, in-memory, all-or-nothing application of an op batch. Throws EditError naming the failing op. */
export function applyOps(input: Project, rawOps: unknown[], root?: string): ApplyResult {
  if (!Array.isArray(rawOps)) throw new EditError(0, undefined, "ops must be an array");
  if (rawOps.length === 0) throw new EditError(0, undefined, "ops is empty");
  if (rawOps.length > 100) throw new EditError(100, undefined, `batch too large (${rawOps.length} ops, max 100)`);
  let project: Project = structuredClone(input);
  const refs: Record<string, string> = {};
  const modified = new Set<string>();

  rawOps.forEach((raw, i) => {
    const name = (raw as { op?: string })?.op;
    try {
      const parsed = OpSchema.safeParse(raw);
      if (!parsed.success) throw new Error(formatZodError(parsed.error));
      const op = resolveRefs(parsed.data, refs) as Op;
      const draft = structuredClone(project);
      const created = applyOne(draft, op, modified);
      project = checkedParse(draft, root);
      if ("ref" in op && op.ref) {
        if (op.ref in refs) throw new Error(`ref "${op.ref}" already defined in this batch`);
        refs[op.ref] = created as string;
      }
    } catch (e) {
      throw e instanceof EditError ? e : new EditError(i, name, (e as Error).message);
    }
  });
  return { project, refs, modified_shots: [...modified].filter((id) => project.shots.some((s) => s.id === id)), applied: rawOps.length };
}

function applyOne(p: Project, op: Op, modified: Set<string>): string | undefined {
  switch (op.op) {
    case "add_shot": {
      const shot = structuredClone(op.shot) as Record<string, unknown>;
      shot.id ??= freshId(p, "shot");
      shot.items ??= [];
      shot.camera ??= { rest: { x: 0, y: 0, zoom: 1, rotation_deg: 0 }, moves: [] };
      let idx = op.index ?? p.shots.length;
      if (op.after_shot_id) idx = p.shots.indexOf(findShot(p, op.after_shot_id)) + 1;
      p.shots.splice(Math.min(idx, p.shots.length), 0, shot as unknown as Shot);
      modified.add(shot.id as string);
      return shot.id as string;
    }
    case "update_shot": {
      const s = findShot(p, op.shot_id);
      patch(s, op.set, ["id", "items"]);
      modified.add(s.id);
      return;
    }
    case "delete_shot": {
      const s = findShot(p, op.shot_id);
      p.shots.splice(p.shots.indexOf(s), 1);
      return;
    }
    case "reorder_shots": {
      const cur = p.shots.map((s) => s.id).sort().join(",");
      if ([...op.shot_ids].sort().join(",") !== cur) throw new Error(`reorder_shots must list every shot exactly once (have: ${p.shots.map((s) => s.id).join(", ")})`);
      p.shots = op.shot_ids.map((id) => findShot(p, id));
      p.shots.forEach((s) => modified.add(s.id));
      return;
    }
    case "add_item": {
      const shot = findShot(p, op.shot_id);
      const item = structuredClone(op.item) as Record<string, unknown>;
      if (typeof item.type !== "string") throw new Error(`item needs a "type"`);
      item.id ??= freshId(p, item.type);
      let list = shot.items;
      if (op.parent_id) {
        const parent = findItem(p, op.parent_id);
        if (!parent || parent.shot.id !== shot.id) throw new Error(`parent "${op.parent_id}" not found in shot "${shot.id}"`);
        if (parent.item.type !== "box" && parent.item.type !== "group") throw new Error(`parent "${op.parent_id}" is a ${parent.item.type}; only box and group take children`);
        const par = parent.item as BoxItem;
        par.children ??= [];
        list = par.children;
      }
      list.splice(Math.min(op.index ?? list.length, list.length), 0, item as unknown as Item);
      modified.add(shot.id);
      return item.id as string;
    }
    case "update_item": {
      const loc = mustItem(p, op.item_id);
      patch(loc.item, op.set, ["id", "type", "children"]);
      modified.add(loc.shot.id);
      return;
    }
    case "delete_item": {
      const loc = mustItem(p, op.item_id);
      loc.siblings.splice(loc.index, 1);
      modified.add(loc.shot.id);
      return;
    }
    case "group_items": {
      const shot = findShot(p, op.shot_id);
      const locs = op.item_ids.map((id) => {
        const l = mustItem(p, id);
        if (l.shot.id !== shot.id) throw new Error(`item "${id}" is not in shot "${shot.id}"`);
        return l;
      });
      const sib = locs[0].siblings;
      if (locs.some((l) => l.siblings !== sib)) throw new Error("group_items: all items must share the same parent");
      const g = structuredClone(op.group ?? {}) as Record<string, unknown>;
      const gx = typeof g.x === "number" ? g.x : Math.min(...locs.map((l) => l.item.x));
      const gy = typeof g.y === "number" ? g.y : Math.min(...locs.map((l) => l.item.y));
      const ordered = [...locs].sort((a, b) => a.index - b.index);
      const children = ordered.map((l) => ({ ...structuredClone(l.item), x: l.item.x - gx, y: l.item.y - gy }));
      const group = {
        id: (g.id as string) ?? freshId(p, "group"),
        type: "group",
        start_ms: Math.min(...locs.map((l) => l.item.start_ms)),
        end_ms: Math.max(...locs.map((l) => l.item.end_ms)),
        ...g, x: gx, y: gy, children,
      } as unknown as GroupItem;
      const insertAt = ordered[0].index;
      for (const l of [...ordered].reverse()) sib.splice(l.index, 1);
      sib.splice(insertAt, 0, group);
      modified.add(shot.id);
      return group.id;
    }
    case "add_move": {
      if (!!op.item_id === !!op.sound_id) throw new Error("add_move needs exactly one of item_id or sound_id");
      const m = structuredClone(op.move) as Record<string, unknown>;
      m.id ??= freshId(p, "move");
      if (op.item_id) {
        const loc = mustItem(p, op.item_id);
        (loc.item.moves ??= []).push(m as unknown as Move);
        modified.add(loc.shot.id);
      } else {
        const s = mustSound(p, op.sound_id!);
        (s.moves ??= []).push(m as unknown as Move);
      }
      // early, specific lane check so the error names both blocks
      const parsedMove = MoveSchema.safeParse(m);
      if (!parsedMove.success) throw new Error(formatZodError(parsedMove.error));
      return m.id as string;
    }
    case "update_move": {
      const { moves, shot } = mustMove(p, op.move_id);
      const m = moves.find((x) => x.id === op.move_id)!;
      patch(m, op.set, ["id"]);
      if (shot) modified.add(shot);
      return;
    }
    case "delete_move": {
      const { moves, shot } = mustMove(p, op.move_id);
      moves.splice(moves.findIndex((x) => x.id === op.move_id), 1);
      if (shot) modified.add(shot);
      return;
    }
    case "set_camera": {
      const s = findShot(p, op.shot_id);
      s.camera ??= { rest: { x: 0, y: 0, zoom: 1, rotation_deg: 0 }, moves: [] };
      if (op.rest) s.camera.rest = { ...s.camera.rest, ...(op.rest as object) };
      if (op.moves) s.camera.moves = op.moves.map((m) => ({ ...m, id: (m.id as string) ?? freshId(p, "cam") })) as unknown as CameraMove[];
      modified.add(s.id);
      return;
    }
    case "add_camera_move": {
      const s = findShot(p, op.shot_id);
      const m = structuredClone(op.move) as Record<string, unknown>;
      m.id ??= freshId(p, "cam");
      const parsed = CameraMoveSchema.safeParse(m);
      if (!parsed.success) throw new Error(formatZodError(parsed.error));
      s.camera.moves.push(m as unknown as CameraMove);
      modified.add(s.id);
      return m.id as string;
    }
    case "delete_camera_move": {
      const s = findShot(p, op.shot_id);
      const i = s.camera.moves.findIndex((m) => m.id === op.move_id);
      if (i < 0) throw new Error(`camera move "${op.move_id}" not found in shot "${s.id}"`);
      s.camera.moves.splice(i, 1);
      modified.add(s.id);
      return;
    }
    case "add_sound": {
      const s = structuredClone(op.sound) as Record<string, unknown>;
      s.id ??= freshId(p, "sound");
      p.sounds.push(s as unknown as Sound);
      return s.id as string;
    }
    case "update_sound": {
      patch(mustSound(p, op.sound_id), op.set, ["id"]);
      return;
    }
    case "delete_sound": {
      const s = mustSound(p, op.sound_id);
      p.sounds.splice(p.sounds.indexOf(s), 1);
      return;
    }
    case "set_transition": {
      const s = findShot(p, op.shot_id);
      const key = op.side === "in" ? "transition_in" : "transition_out";
      if (op.transition === null) delete s[key];
      else {
        const t = TransitionSchema.safeParse(op.transition);
        if (!t.success) throw new Error(formatZodError(t.error));
        s[key] = t.data;
      }
      modified.add(s.id);
      const i = p.shots.indexOf(s);
      const neighbour = p.shots[op.side === "in" ? i - 1 : i + 1];
      if (neighbour) modified.add(neighbour.id);
      return;
    }
  }
}

function mustItem(p: Project, id: string): ItemLoc {
  const loc = findItem(p, id);
  if (!loc) throw new Error(`item "${id}" not found`);
  return loc;
}
function mustSound(p: Project, id: string): Sound {
  const s = p.sounds.find((x) => x.id === id);
  if (!s) throw new Error(`sound "${id}" not found`);
  return s;
}
function mustMove(p: Project, moveId: string): { moves: Move[]; shot?: string } {
  for (const s of p.shots) {
    let hit: { moves: Move[]; shot?: string } | null = null;
    walkItems(s.items, (it) => { if (!hit && it.moves?.some((m) => m.id === moveId)) hit = { moves: it.moves!, shot: s.id }; });
    if (hit) return hit;
  }
  for (const s of p.sounds) if (s.moves?.some((m) => m.id === moveId)) return { moves: s.moves! };
  throw new Error(`move "${moveId}" not found (camera moves use delete_camera_move)`);
}

// ───────────────────────────── edit_apply (disk) ─────────────────────────────

export interface EditApplyOptions {
  /** Called after a successful write with the modified shot ids; returns lint warnings (measure_frame). */
  measure?: (project: Project, shotIds: string[]) => Promise<unknown[]>;
  checkAssets?: boolean;
}

export async function editApply(root: string, ops: unknown[], opts: EditApplyOptions = {}) {
  const before = readProject(root);
  let res: ApplyResult;
  try {
    res = applyOps(before, ops, opts.checkAssets === false ? undefined : root);
  } catch (e) {
    const err = e as EditError;
    return { ok: false as const, error: err.message, op_index: err.op_index ?? null, op: err.op_name ?? null, applied: 0, rolled_back: true };
  }
  const snap = snapshot(root, "edit_apply");
  writeProject(root, res.project);
  const warnings = opts.measure ? await opts.measure(res.project, res.modified_shots) : [];
  return { ok: true as const, applied: res.applied, refs: res.refs, modified_shots: res.modified_shots, snapshot: snap, warnings };
}
