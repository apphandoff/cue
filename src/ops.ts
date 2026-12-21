// cue v0.2 — atomic op engine: ≤200 ops per batch, $ref binding, camelCase aliases, per-op validation, all-or-nothing rollback.
import { formatZodError } from "./schema.js";
import { z } from "zod";
import { readProject, snapshot, writeProject } from "./store.js";
import type { Project } from "./schema.js";
import { EditError, OPS, checkedParse, freshIdFactory, normalizeKeys, nullOracle, resolveRefs, type OpCtx, type Oracle } from "./ops-core.js";
import "./ops/timeline.js";
import "./ops/layers.js";
import "./ops/frames.js";
import "./ops/text.js";
import "./ops/motion.js";
import "./ops/fx.js";
import "./ops/av.js";
import "./macros.js";
import "./ops/clips.js";
import "./ops/optics.js";
import "./ops/isolation.js";
import "./ops/transitions.js";
import "./ops/type.js";
import "./ops/materials.js";
import "./ops/graphics.js";
import "./ops/sound.js";
import { bindTrack } from "./ops/world.js";
import { track } from "./world.js";
import { bindAnchor, rippleAnchors } from "./anchors.js";
import { anchorFields } from "./recipe.js";
import { palette, parseStyled } from "./tokens.js";
import { stackFields } from "./schema.js";
import { findItem } from "./ops-core.js";

export { EditError, findItem, findShot, validateProject, assetRefs, checkedParse, nullOracle, OPS } from "./ops-core.js";
export type { Oracle, ItemLoc } from "./ops-core.js";

export const MAX_OPS = 200;
export const OP_NAMES = () => [...OPS.keys()];

export interface ApplyResult { project: Project; refs: Record<string, string>; modified_shots: string[]; applied: number; results: Array<Record<string, unknown>> }
export interface ApplyOptions { root?: string; oracle?: Oracle }

/** In-memory, all-or-nothing application of an op batch. Throws EditError naming the failing op (nothing is changed). */
export async function applyOps(input: Project, rawOps: unknown[], opts: ApplyOptions = {}): Promise<ApplyResult> {
  if (!Array.isArray(rawOps)) throw new EditError(0, undefined, "ops must be an array");
  if (rawOps.length === 0) throw new EditError(0, undefined, "ops is empty");
  if (rawOps.length > MAX_OPS) throw new EditError(MAX_OPS, undefined, `batch too large (${rawOps.length} ops, max ${MAX_OPS})`);
  let project: Project = structuredClone(input);
  const refs: Record<string, string> = {};
  const modified = new Set<string>();
  const results: Array<Record<string, unknown>> = [];
  const oracle = opts.oracle ?? nullOracle;
  let count = 0;
  async function execute(raw: Record<string,unknown>, i: number, refs: Record<string,string>, depth = 0) {
    const name = typeof raw?.op === "string" ? raw.op : undefined;
    try {
      if (++count > 5000 || depth > 16) throw new Error("recursive or excessive recipe expansion");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("each op must be an object with an \"op\" field");
      if (!name) throw new Error("missing \"op\"");
      const def = OPS.get(name);
      if (!def) throw new Error(`unknown op "${name}"${suggest(name)}`);
      const { op: _op, ...args } = raw;
      void _op;
      const norm = normalizeKeys(args) as Record<string, unknown>;
      const defaults = project.space?.dial_defaults[name];
      const input: Record<string, unknown> = {...(defaults && typeof defaults === "object" ? defaults : {}), ...norm};
      if (name === "add_marker" || name === "update_marker") {
        if (input.name !== undefined) { input.label = input.name; delete input.name; }
        if (input.time_ms !== undefined) { input.at_ms = input.time_ms; delete input.time_ms; }
      }
      const extras: Record<string,unknown> = {};
      if (name !== "set_anchor") for (const k of Object.keys({...anchorFields, ...stackFields})) {
        if (k in input && !(def.schema instanceof z.ZodObject && k in def.schema.shape)) {
          extras[k] = input[k]; delete input[k];
        }
      }
      const binding=input.track;
      if(binding!==undefined)delete input.track;
      const normArgs = name === "define_macro" ? input : resolveRefs(input, refs);
      const data = name === "define_macro" || name === "apply_macro" || name === "set_token"
        ? def.schema.parse(normArgs) : parseStyled(def.schema, normArgs, palette(project.tokens));
      const info: Record<string, unknown> = {};
      const ctx: OpCtx = { p: project, modified, oracle, root: opts.root, fresh: freshIdFactory(project), info,
        expand: async ops => {
          const scope = {...refs};
          for (const o of ops) await execute(o as Record<string,unknown>, i, scope, depth+1);
          ctx.p = project;
        },
      };
      const created = await def.run(ctx, data);
      if(binding!==undefined){
        if(typeof created!=="string"||!findItem(project,created))throw new Error("track requires a visual layer");
        bindTrack(project,{item_id:created,...parseStyled(track,resolveRefs(binding,refs),palette(project.tokens))});
      }
      if (Object.keys(extras).length) {
        const ext = z.strictObject({...anchorFields,...stackFields}).parse(resolveRefs(extras,refs));
        const {anchor, anchor_lock, pin_to_range, ...stack} = ext;
        const target_id = typeof created === "string" ? created : (data as {item_id:string}).item_id;
        if (!target_id) throw new Error("a timed layer, move or sound is required");
        if (anchor || anchor_lock || pin_to_range) bindAnchor(project,{target_id,anchor,anchor_lock,pin_to_range});
        if (Object.keys(stack).length) {
          const loc = findItem(project,target_id);
          if (!loc) throw new Error("a visual layer is required for depth");
          Object.assign(loc.item,stack);
        }
      }
      rippleAnchors(project, modified);
      project = checkedParse(project, opts.root);
      const ref = (data as { ref?: string }).ref;
      if (ref) {
        if (ref in refs) throw new Error(`ref "${ref}" already defined in this batch`);
        if (typeof created !== "string") throw new Error(`op "${name}" creates nothing to bind as ref "${ref}"`);
        refs[ref] = created;
      }
      if (!depth) results.push({ op: name, ...(typeof created === "string" ? { id: created } : {}), ...info });
    } catch (e) {
      throw e instanceof EditError ? e : new EditError(i, name, e instanceof z.ZodError ? formatZodError(e) : (e as Error).message);
    }
  }
  for (let i=0; i<rawOps.length; i++) await execute(rawOps[i] as Record<string,unknown>,i,refs);
  const live = new Set([...project.shots.map((s) => s.id), ...project.comps.flatMap((c) => c.shots.map((s) => s.id))]);
  return { project, refs, modified_shots: [...modified].filter((id) => live.has(id)), applied: rawOps.length, results };
}

function suggest(name: string): string {
  const names = [...OPS.keys()];
  const scored = names.map((n) => ({ n, d: lev(n, name) })).sort((a, b) => a.d - b.d).slice(0, 3).filter((x) => x.d <= Math.max(3, name.length / 2));
  return scored.length ? ` (did you mean ${scored.map((x) => x.n).join(", ")}?)` : "";
}
function lev(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** Machine-readable op catalogue (get_op_reference). */
export function opReference(filter?: string) {
  const out: Record<string, { group: string; doc: string; args: unknown }> = {};
  for (const [name, d] of OPS) {
    if (filter && !name.includes(filter) && d.group !== filter) continue;
    let args: unknown;
    try { args = z.toJSONSchema(d.schema, { unrepresentable: "any", io: "input" }); } catch { args = "(see doc)"; }
    out[name] = { group: d.group, doc: d.doc, args };
  }
  return out;
}

// ───────────────────────────── edit_apply (disk) ─────────────────────────────

export interface EditApplyOptions {
  /** Called after a successful write with the modified shot ids; returns lint warnings (measure_frame). */
  measure?: (project: Project, shotIds: string[]) => Promise<unknown[]>;
  checkAssets?: boolean;
  oracle?: Oracle;
  dry_run?: boolean;
  label?: string;
}

export async function editApply(root: string, ops: unknown[], opts: EditApplyOptions = {}) {
  const before = readProject(root);
  let res: ApplyResult;
  try {
    res = await applyOps(before, ops, { root: opts.checkAssets === false ? undefined : root, oracle: opts.oracle });
  } catch (e) {
    const err = e as EditError;
    return { ok: false as const, error: err.message, op_index: err.op_index ?? null, op: err.op_name ?? null, applied: 0, rolled_back: true };
  }
  if (opts.dry_run) return { ok: true as const, dry_run: true, applied: res.applied, refs: res.refs, modified_shots: res.modified_shots, results: res.results };
  const snap = snapshot(root, opts.label ?? "edit_apply");
  writeProject(root, res.project);
  const warnings = opts.measure && res.modified_shots.length ? await opts.measure(res.project, res.modified_shots) : [];
  return { ok: true as const, applied: res.applied, refs: res.refs, modified_shots: res.modified_shots, results: res.results, snapshot: snap, warnings };
}
