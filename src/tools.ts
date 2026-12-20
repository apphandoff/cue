// cue v0.2 — the tool surface. One implementation, shared by the CLI (src/cli.ts) and MCP (src/mcp.ts).
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { safeName, anchorFields } from "./recipe.js";
import { stackFields } from "./schema.js";
import { macros } from "./macros.js";
import { spaceInput, saveSpace, cloneSpace, bindSlots, bindings } from "./spaces.js";
import { preflight, indexMedia } from "./preflight.js";
import { saveCheckpoint, revertCheckpoint, diffCheckpoints, redo, flushCheckpoints } from "./store.js";
import { explainPose, shotOffsets, soundStart, totalDuration, videoSourceMs } from "./math.js";
import { EditError, OPS, applyOps, editApply, findItem, findShot, opReference, validateProject, OP_NAMES, MAX_OPS } from "./ops.js";
import { ProjectSchema, walkItems, type Item, type Project, type Shot, type VideoItem } from "./schema.js";
import { assetPath, cueDir, ensureDir, projectFile, projectRoot, readProject, snapshot, undo, writeProject } from "./store.js";
import { AUDIO_EXT, FONT_EXT, IMAGE_EXT, VIDEO_EXT, checkBinaries, detectScenes, probe } from "./media/ffprobe.js";
import { hear } from "./media/hear.js";
import { extractMatte } from "./media/matte.js";
import { collectAudio, measureLoudness, mixAudio, spectrogramPng, waveformPng } from "./media/audio.js";
import { sourceToTimeline } from "./ops/av.js";
import { listBlueprintSlugs, makeOracle, readBlueprintFile } from "./oracle.js";
import {resolution,canvasSize} from "./ops/timeline.js";
import {exportSlices,sliceInput} from "./media/slices.js";
import { CODECS, exportMp4, exportVideo } from "./media/export.js";
import { measureFrame, type LintWarning } from "./renderer/measure.js";
import {colorTagAndPtsCheck} from "./media/integrity.js";
import { renderFilmstrip,renderCutJoins } from "./renderer/filmstrip.js";
import { Renderer } from "./renderer/browser.js";
import { closeGlslCompiler } from "./renderer/glsl.js";
import { SLOT_TYPES } from "./ops/power.js";
import { codeToLayers, extractBrand, renderAb, renderStills, reverseMotion, runScript, saveBlueprint } from "./power.js";

const projectArg = z.string().optional().describe("Project root directory (or path to project.json). Defaults to $CUE_PROJECT or the current directory.");
const msArg = z.number().int().nonnegative();
const rectArg = z.strictObject({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive() });

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  aliases?: string[];
  description: string;
  input: S;
  run: (args: z.infer<S>) => Promise<unknown>;
  long_running?: boolean;
}

function def<S extends z.ZodType>(d: ToolDef<S>): ToolDef<S> { return d; }

// ───────────────────────────── helpers ─────────────────────────────

export function oracleFor(root: string) {
  return makeOracle(root, { renderComp: (p, compId) => renderCompToVideo(root, p, compId) });
}

/** save_as_video: render a comp's shots to assets/renders/<comp>.mp4 (with its own audio). */
async function renderCompToVideo(root: string, project: Project, compId: string): Promise<string> {
  const comp = project.comps.find((c) => c.id === compId);
  if (!comp) throw new Error(`comp "${compId}" not found`);
  const sub = ProjectSchema.parse({ ...structuredClone(project), shots: structuredClone(comp.shots), sounds: [], markers: [] });
  const rel = `assets/renders/${compId}.mp4`;
  ensureDir(path.join(root, "assets", "renders"));
  await exportMp4(root, sub, { output_path: path.join(root, rel), quality: "final" });
  return rel;
}

async function measureShots(root: string, project: Project, shotIds: string[]): Promise<LintWarning[]> {
  const warnings: LintWarning[] = [];
  for (const id of shotIds) {
    const shot = project.shots.find((s) => s.id === id);
    if (!shot) continue;
    try {
      const m = await measureFrame(root, project, id, Math.floor(shot.duration_ms / 2));
      warnings.push(...m.warnings);
    } catch (e) {
      warnings.push({ code: "missing_asset", shot_id: id, time_ms: Math.floor(shot.duration_ms / 2), item_ids: [], message: `measure_frame failed: ${(e as Error).message}` });
    }
  }
  return warnings;
}

function summary(project: Project) {
  return {
    stage: project.stage,
    total_duration_ms: totalDuration(project),
    shots: shotOffsets(project).map((o, i) => ({ ...o, items: countItems(project.shots[i].items) })),
    sounds: project.sounds.map((s) => s.id),
    comps: project.comps.map((c) => c.id),
  };
}
function countItems(items: Item[]): number { let n = 0; walkItems(items, () => n++); return n; }

function listAssetFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listAssetFiles(p));
    else out.push(p);
  }
  return out.sort();
}

function mediaFile(root: string, file: string): string {
  const f = assetPath(root, file);
  if (!fs.existsSync(f)) throw new Error(`file not found: ${file}`);
  return f;
}

async function runEdit(root: string, ops: unknown[], o: { measure?: boolean; dry_run?: boolean; label?: string } = {}) {
  const r = await editApply(root, ops, { oracle: oracleFor(root), dry_run: o.dry_run, label: o.label, measure: o.measure === false || o.dry_run ? undefined : (p, ids) => measureShots(root, p, ids) });
  if (!r.ok) throw new EditError(r.op_index ?? 0, r.op ?? undefined, r.error.replace(/^op\[\d+\](?: \([^)]*\))?: /, ""));
  if (!o.dry_run) await indexMedia(root, readProject(root));
  return { ...r, snapshot: "snapshot" in r && r.snapshot ? path.relative(root, r.snapshot) : null };
}

/** A tool that runs exactly one op (atomic, snapshotted, linted) — first-class entry points for the superpower ops. */
function opTool(opName: string, description?: string) {
  const op = OPS.get(opName);
  if (!op) throw new Error(`no op ${opName}`);
  const input = (op.schema as unknown as z.ZodObject<z.ZodRawShape>).extend({ project: projectArg, dry_run: z.boolean().optional() });
  return def({
    name: opName,
    description: description ?? `${op.doc} (Same as apply_edits with one "${opName}" op.)`,
    input,
    async run(a: Record<string, unknown>) {
      const { project, dry_run, ...args } = a;
      const root = projectRoot(project as string | undefined);
      const r = await runEdit(root, [{ op: opName, ...args }], { dry_run: dry_run as boolean | undefined, label: opName, measure:false });
      return { ...r, result: r.results?.[0] };
    },
  });
}

// ───────────────────────────── tools ─────────────────────────────

export const studioFamilies = ["cut_clips","cut_out","text_and_captions","transitions","camera_and_motion","masks_and_reveals","in_out_animations",
  "backgrounds_and_scrims","color_grade_and_looks","effects_and_surfaces","cards_shapes_and_graphics","audio_and_sfx","project_and_export"];
const projectActions=["render_still","render_filmstrip","render_cut_joins","color_tag_and_pts_check","render_range","render_ab","export_video","export_slices","undo","redo","save_space","clone_space","bind_slots"];
function studioTool(name:string) {
  const op=OPS.get(name)!;
  return def({name,description:op.doc,input:z.looseObject({project:projectArg,dry_run:z.boolean().optional()}),
    async run({project,dry_run,...args}) {
      if(name==="project_and_export"&&projectActions.includes(String(args.action))){
        const {action,...rest}=args;
        if(dry_run!==undefined)throw new Error("dry_run is restricted to canvas edits");
        return callTool(String(action),{...rest,...(project&&action!=="clone_space"?{project}:{})});
      }
      const r = await runEdit(projectRoot(project),[{...args,op:name}],{dry_run,measure:false,label:name});
      return {...r,result:r.results?.[0]};
    }});
}
// Import compatibility for existing v0.2 projects. Discovery has one reuse
// hierarchy (spaces and macros) on both transports.
const legacyReuse:ToolDef[]=[
  def({
    name: "list_blueprints",
    description: "List saved motion blueprints (project blueprints/ and ~/.cue/blueprints/) with their typed slots.",
    input: z.strictObject({ project: projectArg }),
    async run(a) {
      const root = projectRoot(a.project);
      return listBlueprintSlugs(root).map((slug) => {
        const bp = readBlueprintFile(root, slug) as { name?: string; description?: string; slots?: Array<{ name: string; type: string; default?: unknown }>; shot?: { duration_ms?: number } };
        return { slug, name: bp.name, description: bp.description, duration_ms: bp.shot?.duration_ms, slots: (bp.slots ?? []).map((s) => ({ name: s.name, type: s.type, default: s.default })) };
      });
    },
  }),

  def({
    name: "save_blueprint",
    description: "Save a shot (with its anchored sounds, custom effects, components, easing presets and brand) as a reusable typed blueprint at blueprints/<slug>.json (scope: project) or ~/.cue/blueprints (scope: user). slots: [{ name, type: footage|text|brand|duration_ms|color|number|image|font, default?, doc?, bind: [{ item_id, field }] }] — omitted (or auto_slots) ⇒ every text/video layer, the duration and the brand become slots.",
    input: z.strictObject({ shot_id: z.string(), slug: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/), name: z.string().optional(), description: z.string().optional(), slots: z.array(z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9_]*$/), type: z.enum(SLOT_TYPES), default: z.unknown().optional(), doc: z.string().optional(), bind: z.array(z.strictObject({ item_id: z.string(), field: z.string() })).optional() })).max(64).optional(), auto_slots: z.boolean().optional(), scope: z.enum(["project", "user"]).optional(), overwrite: z.boolean().optional(), project: projectArg }),
    async run(a) {
      const root = projectRoot(a.project);
      return saveBlueprint(root, readProject(root), a);
    },
  }),

  opTool("apply_blueprint"),

];
export const TOOLS: ToolDef[] = [
  ...studioFamilies.map(studioTool),
  def({name:"get_tool_schema",description:"Fetch the full JSON Schema for a tool or edit operation.",
    input:z.strictObject({name:z.string(),kind:z.enum(["tool","op"]).optional()}),
    async run(a) {return describeTool(a.name,a.kind);} }),
  def({name:"preflight",description:"Check media, fonts, trims, references, matte coverage and canvas clipping.",
    input:z.strictObject({project:projectArg}),async run(a) {return preflight(projectRoot(a.project));} }),
  def({name:"save_space",description:"Save a portable JSON space with typed slots and operation defaults.",
    input:spaceInput,async run(a) {return saveSpace(projectRoot(a.project),a);} }),
  def({name:"clone_space",description:"Instantiate a space JSON file in a fresh project folder.",
    input:z.strictObject({space:z.string(),path:z.string(),overwrite:z.boolean().default(false)}),async run(a) {return cloneSpace(path.resolve(a.space),projectRoot(a.path),a.overwrite);} }),
  def({name:"bind_slots",description:"Atomically bind all named slots in a cloned space.",
    input:z.strictObject({project:projectArg,bindings}),async run(a) {
      const root=projectRoot(a.project);
      const result=bindSlots(root,a.bindings);
      await indexMedia(root,readProject(root)); return result;
    } }),
  def({name:"list_macros",description:"List starter and project recipes with their typed dials.",
    input:z.strictObject({project:projectArg}),async run(a) {return {macros:macros(readProject(projectRoot(a.project)))};} }),
  ...["set_token","swap_theme","define_macro","apply_macro","set_anchor"].map(n=>opTool(n)),
  def({name:"save_checkpoint",description:"Pin a named version of project.json without copying media.",
    input:z.strictObject({project:projectArg,name:safeName}),async run(a) {return saveCheckpoint(projectRoot(a.project),a.name);} }),
  def({name:"diff_checkpoints",description:"Compare two versions by stable layer IDs, tokens and dial paths.",
    input:z.strictObject({project:projectArg,from:safeName,to:safeName}),async run(a) {return diffCheckpoints(projectRoot(a.project),a.from,a.to);} }),
  def({name:"revert_checkpoint",description:"Restore a named version as a single undoable edit.",
    input:z.strictObject({project:projectArg,name:safeName}),async run(a) {return revertCheckpoint(projectRoot(a.project),a.name);} }),
  def({name:"redo",aliases:["edit_redo"],description:"Replay undone edits.",
    input:z.strictObject({project:projectArg,steps:z.number().int().positive().optional()}),async run(a) {
      const root=projectRoot(a.project), r=redo(root,a.steps);
      return {restored_from:path.relative(root,r.restored_from),remaining_snapshots:r.remaining,summary:summary(r.project)};
    }}),
  def({
    name: "project_init",
    description: "Create a valid v0.3 project.json (default 1080×1920, 30 fps, #0B0D12) plus assets/ and .cue/history/. Refuses to overwrite an existing project unless overwrite: true.",
    input: z.strictObject({
      width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
      fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]).optional(), background: z.string().optional(),
      resolution:resolution.optional(),color_space:z.literal("bt709").optional(),
      path: z.string().optional(), overwrite: z.boolean().optional(),
    }),
    async run(a) {
      if(a.resolution){if(a.width||a.height)throw new Error("supply resolution or width and height");Object.assign(a,canvasSize(a.resolution));}
      const root = projectRoot(a.path);
      ensureDir(root);
      if (fs.existsSync(projectFile(root)) && !a.overwrite) throw new Error(`project.json already exists at ${root} (pass overwrite: true to replace it; the old one is snapshotted)`);
      if (fs.existsSync(projectFile(root))) snapshot(root, "project_init");
      const project = ProjectSchema.parse({ version: "0.3", stage: { color_space:a.color_space??"bt709", width: a.width ?? 1080, height: a.height ?? 1920, fps: a.fps ?? 30, background: a.background ?? "#0B0D12" }, shots: [] });
      ensureDir(path.join(root, "assets"));
      ensureDir(cueDir(root, "history"));
      writeProject(root, project);
      return { path: projectFile(root), root, project, binaries: await checkBinaries() };
    },
  }),

  def({
    name: "project_read",
    description: "Read project.json (v0.1 projects are migrated in memory): returns { project, total_duration_ms, shot_offsets, assets, problems } with every file in assets/ probed by ffprobe.",
    input: z.strictObject({ path: z.string().optional(), project: projectArg, skip_assets: z.boolean().optional() }),
    async run(a) {
      const root = projectRoot(a.path ?? a.project);
      const project = readProject(root);
      const assets = [];
      if (!a.skip_assets) {
        for (const f of listAssetFiles(path.join(root, "assets"))) {
          const ext = path.extname(f).toLowerCase();
          if (!VIDEO_EXT.has(ext) && !AUDIO_EXT.has(ext) && !IMAGE_EXT.has(ext) && !FONT_EXT.has(ext)) continue;
          const i = await probe(f);
          assets.push({ file: path.relative(root, f).split(path.sep).join("/"), kind: i.kind, width: i.width, height: i.height, fps: i.fps, duration_ms: i.duration_ms, has_audio: i.has_audio });
        }
      }
      let problems: string[] = [];
      try { validateProject(project, root); } catch (e) { problems = [(e as Error).message]; }
      return { project, total_duration_ms: totalDuration(project), shot_offsets: shotOffsets(project).map(({ id, start_ms, end_ms }) => ({ id, start_ms, end_ms })), assets, problems };
    },
  }),

  def({
    name: "media_hear",
    description: "Word-level transcript { text, start_ms, end_ms }[] (provider compact-en runs English Whisper Tiny locally without cloud fallback. auto tries configured Groq, Transformers.js, then Whisper CLI), silent pauses (silencedetect), voiced spans and beat/transient onsets. Cached in .cue/cache/hear/.",
    input: z.strictObject({ file: z.string(), provider: z.enum(["auto", "compact-en"]).optional(), language: z.string().optional(), noise_db: z.number().optional(), min_silence_ms: z.number().int().positive().optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      const r = await hear(root, mediaFile(root, a.file), { provider: a.provider, language: a.language, noise_db: a.noise_db, min_silence_ms: a.min_silence_ms });
      return { ...r, file: a.file, cache: path.relative(root, r.cache) };
    },
  }),

  def({
    name: "extract_matte",
    description: "Extract a silent grayscale portrait matte locally. Provide exactly one of file or item_id. Defaults to the full file or visible item edit (cuts, speed and holds included). Optional start_ms/end_ms select an absolute source range. Use matte_src in add_video and set_layer_matte with mode luma or lumaInverted. auto uses local quantized SegFormer with edge refinement. No API backend is configured.",
    input: z.strictObject({
      project: z.string().min(1), file: z.string().min(1).optional(), item_id: z.string().min(1).optional(),
      start_ms: msArg.optional(), end_ms: msArg.optional(), fps: z.number().positive().optional(),
      erode_px: z.number().min(0).max(4).default(0.75),
      feather_px: z.number().min(0).max(8).default(1.25),
      temporal_smooth: z.number().min(0).max(0.9).default(0.35),
      backend: z.enum(["auto", "local", "api"]).default("auto"),
    }).refine((a) => !!a.file !== !!a.item_id, "provide exactly one of file or item_id")
      .meta({ oneOf: [{ required: ["file"] }, { required: ["item_id"] }] }),
    long_running: true,
    async run(a) {
      if (a.backend === "api") throw new Error("No API matte backend is configured. Use local or auto.");
      const root = projectRoot(a.project);
      const project = readProject(root);
      const item = a.item_id ? findItem(project, a.item_id)?.item : undefined;
      if (a.item_id && item?.type !== "video") throw new Error(`expected a video item: ${a.item_id}`);
      const video = item?.type === "video" ? item : undefined;
      const file = mediaFile(root, a.file ?? video!.src);
      return extractMatte(root, file, { ...a, fps: a.fps ?? project.stage.fps }, video);
    },
  }),

  def({
    name: "media_scenes",
    description: "Scene-cut detection with FFmpeg select='gt(scene,threshold)'. Returns { cuts_ms, scenes[] }.",
    input: z.strictObject({ file: z.string(), threshold: z.number().gt(0).lt(1).optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      return { ...(await detectScenes(mediaFile(root, a.file), a.threshold ?? 0.3)), file: a.file };
    },
  }),

  def({
    name: "apply_edits",
    aliases: ["edit_apply"],
    description: `Atomic batch (≤${MAX_OPS}) of the ${OPS.size} edit ops (see get_op_reference). Creating ops accept ref: "name"; later ops use "$name" in any id field. camelCase args are accepted. Every op is validated (Zod + lanes + camera + effects + assets + DAG); any failure rolls back everything and returns the failing op index. On success: snapshot to .cue/history/, write project.json (preview reloads), per-op results, and measure_frame lint warnings at the midpoint of every modified shot. dry_run validates without writing.`,
    input: z.strictObject({ ops: z.array(z.record(z.string(), z.unknown())).min(1).max(MAX_OPS), project: projectArg, measure: z.boolean().optional(), dry_run: z.boolean().optional() }),
    async run(a) {
      const root = projectRoot(a.project);
      return runEdit(root, a.ops, { measure: a.measure, dry_run: a.dry_run });
    },
  }),

  def({
    name: "get_op_reference",
    description: "JSON-Schema reference for edit ops: filter by op name, group or substring (e.g. 'camera', 'set_text_style'). Without filter returns { group: [op names] }.",
    input: z.strictObject({ filter: z.string().optional() }),
    async run(a) {
      if (!a.filter) {
        const groups: Record<string, string[]> = {};
        for (const op of OPS.values()) (groups[op.group] ??= []).push(op.name);
        return { op_count: OPS.size, groups };
      }
      return opReference(a.filter);
    },
  }),

  def({
    name: "edit_undo", aliases:["undo"],
    description: "Restore project.json from .cue/history/ (steps default 1). Returns the restored summary.",
    input: z.strictObject({ steps: z.number().int().positive().optional(), project: projectArg }),
    async run(a) {
      const root = projectRoot(a.project);
      const r = undo(root, a.steps ?? 1);
      return { restored_from: path.relative(root, r.restored_from), remaining_snapshots: r.remaining, summary: summary(r.project) };
    },
  }),

  def({
    name: "cut_silences",
    description: "Cut every pause out of a talking video layer in one atomic, rippling edit (remove_silences): sensitivity 0–1, min_pause_ms (default 450), padding_ms of breath (default 120). Ripples later layers, moves, camera, captions, shot duration, shot-anchored SFX and later sounds/markers.",
    input: z.strictObject({ item_id: z.string(), shot_id: z.string().optional(), sensitivity: z.number().min(0).max(1).optional(), min_pause_ms: z.number().int().min(100).optional(), pad_ms: msArg.optional(), padding_ms: msArg.optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      const before = readProject(root);
      const loc = findItem(before, a.item_id);
      if (!loc) throw new Error(`item "${a.item_id}" not found`);
      if (a.shot_id && loc.shot.id !== a.shot_id) throw new Error(`item "${a.item_id}" is in shot "${loc.shot.id}", not "${a.shot_id}"`);
      const r = await runEdit(root, [{ op: "remove_silences", item_id: a.item_id, sensitivity: a.sensitivity ?? 0.5, min_pause_ms: a.min_pause_ms ?? 450, padding_ms: a.padding_ms ?? a.pad_ms ?? 120 }], { label: "cut_silences" });
      const after = readProject(root);
      const shotAfter = after.shots.find((s) => s.id === loc.shot.id)!;
      return { ...r, shot_id: loc.shot.id, old_shot_duration_ms: loc.shot.duration_ms, new_shot_duration_ms: shotAfter.duration_ms, removed_ms: loc.shot.duration_ms - shotAfter.duration_ms };
    },
  }),

  def({
    name: "measure_frame",
    description: "Render one exact frame in Chromium and return getBoundingClientRect() for every visible item plus lint checks: off_screen, outside_title_safe, text_overflow, text_overlap, missing_asset.",
    input: z.strictObject({ shot_id: z.string(), time_ms: msArg, project: projectArg }),
    async run(a) {
      const root = projectRoot(a.project);
      return measureFrame(root, readProject(root), a.shot_id, a.time_ms);
    },
  }),

  def({
    name: "explain_pose",
    description: "Pure math readout of an item's lanes at a shot-local time: { rest, lanes: { [prop]: { rest, blocks: [{ id, status, progress, delta_or_pin, before, after }], final } } } (bindings included).",
    input: z.strictObject({ shot_id: z.string(), item_id: z.string(), time_ms: msArg, project: projectArg }),
    async run(a) {
      const root = projectRoot(a.project);
      const project = readProject(root);
      findShot(project, a.shot_id);
      const loc = findItem(project, a.item_id);
      if (!loc || loc.shot.id !== a.shot_id) throw new Error(`item "${a.item_id}" not found in shot "${a.shot_id}"`);
      return explainPose(loc.item, a.time_ms);
    },
  }),

  def({
    name: "get_shot_details",
    description: "Everything about one shot: timing, background, transition, camera rest/moves/cuts/speed cuts/auto camera, effects, bindings, and a layer tree (id, type, name, time span, rect, moves, effects, fills, shadows, masks/mattes).",
    input: z.strictObject({ shot_id: z.string(), project: projectArg }),
    async run(a) {
      const root = projectRoot(a.project);
      const p = readProject(root);
      const shot = findShot(p, a.shot_id);
      const off = shotOffsets(p)[p.shots.indexOf(shot)];
      const tree = (items: Item[]): unknown[] => items.map((it) => {
        const r = it as Record<string, unknown>;
        const keep: Record<string, unknown> = { id: it.id, type: it.type, name: it.name, start_ms: it.start_ms, end_ms: it.end_ms, x: r.x, y: r.y, w: r.w, h: r.h, z: r.z };
        for (const k of ["moves", "effects", "fills", "shadows", "mask", "matte", "bindings", "text", "src", "pieces", "comp_id", "component", "cloner", "layout"]) if (r[k] !== undefined && !(Array.isArray(r[k]) && !(r[k] as unknown[]).length)) keep[k] = r[k];
        const kids = (r.children as Item[] | undefined);
        if (kids?.length) keep.children = tree(kids);
        return keep;
      });
      const { items, ...rest } = shot;
      return { ...rest, global_start_ms: off.start_ms, global_end_ms: off.end_ms, sounds_anchored: p.sounds.filter((s) => s.anchor_shot_id === shot.id).map((s) => ({ id: s.id, start_ms: soundStart(p, s) })), items: tree(items) };
    },
  }),

  def({
    name: "check_sync",
    description: "Compare every visual beat in a shot (shot start, item start, move start, camera move/cut, speed cut) with the nearest audio beat and spoken-word onset (pieces, speed and reversal aware); returns signed delta_ms (visual − audio).",
    input: z.strictObject({ shot_id: z.string(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      return checkSync(root, readProject(root), a.shot_id);
    },
  }),

  def({
    name: "render_stills",
    aliases: ["render_still"],
    description: "Render full-resolution PNG(s) of a shot at one or more shot-local times (time_ms or times_ms), optionally cropped to region (alias zoom_rect). Returns per still { path, width, height, layers: [{ id, type, stage_rect, px (box in the OUTPUT image's pixels, clipped to the region), visible_fraction }], warnings } — px calibrates what you see against layer ids.",
    input: z.strictObject({ shot_id: z.string(), time_ms: msArg.optional(), times_ms: z.array(msArg).min(1).max(24).optional(), region: rectArg.optional(), zoom_rect: rectArg.optional(), layers: z.array(z.string()).optional(), output_path: z.string().optional(), project: projectArg }),
    async run(a) {
      const root = projectRoot(a.project);
      const times = a.times_ms ?? [a.time_ms ?? 0];
      return renderStills(root, readProject(root), { shot_id: a.shot_id, times_ms: times, region: a.region ?? a.zoom_rect, layers: a.layers, output_path: a.output_path });
    },
  }),

  def({
    name: "render_ab",
    description: "Before/after check: render shot_id at time_ms from a history snapshot (default: the state before the last edit; steps_back N, or before=<snapshot path>) or at before_time_ms, next to the current project plus a difference heat map. Returns { path, changed_fraction, mean_abs_diff, changed_bbox, identical }.",
    input: z.strictObject({ shot_id: z.string(), time_ms: msArg, checkpoint_a:z.string().optional(),checkpoint_b:z.string().optional(), before: z.string().optional(), steps_back: z.number().int().min(1).optional(), before_time_ms: msArg.optional(), output_path: z.string().optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      return renderAb(root, readProject(root), a);
    },
  }),

  def({
    name: "render_filmstrip",
    description: "Render 2 to 144 evenly spaced frames with time and shot labels. Omit shot_id for global time and transitions.",
    input: z.strictObject({ video_path:z.string().optional(), tile_width:z.number().int().min(128).max(1024).optional(), shot_id: z.string().optional(), start_ms: msArg.optional(), end_ms: msArg.optional(), count: z.number().int().min(2).max(144).optional(), output_path: z.string().optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      return renderFilmstrip(root, readProject(root), a);
    },
  }),

  def({
    name: "render_waveform",
    description: "Render the mixed (DSP-processed) audio for start_ms..end_ms (global ms): waveform + log spectrogram, overlaid with numbered markers for every shot cut, visual entrance and sound start, plus measured LUFS/true peak. Returns { path, markers, loudness }.",
    input: z.strictObject({ start_ms: msArg.optional(), end_ms: msArg.optional(), output_path: z.string().optional(), spectrogram: z.boolean().optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      return renderWaveform(root, readProject(root), a);
    },
  }),

  def({
    name: "preview_serve",
    description: "Serve the live preview (play/pause, timeline scrubber, shot jump, frame step, mixed audio) on http://127.0.0.1:<port> (default 3456), hot-reloading over WebSocket whenever project.json changes. Keeps running until the process exits.",
    input: z.strictObject({ port: z.number().int().min(1024).max(65535).optional(), project: projectArg }),
    async run(a) {
      const { startPreview } = await import("./preview/server.js");
      const root = projectRoot(a.project);
      readProject(root);
      const s = await startPreview(root, a.port ?? 3456);
      return { url: s.url, port: s.port, root };
    },
  }),

  def({name:"color_tag_and_pts_check",description:"Compare MP4 colr/nclx with AVC SPS VUI and check packet PTS and DTS on every stream.",
    input:z.strictObject({project:projectArg,file:z.string()}),async run(a){return colorTagAndPtsCheck(path.resolve(projectRoot(a.project),a.file));}}),
  def({name:"render_cut_joins",description:"Render one labeled five-frame row per cut. Pass video_path to inspect a finished master.",
    input:z.strictObject({project:projectArg,output_path:z.string().optional(),video_path:z.string().optional(),tile_width:z.number().int().min(128).max(1024).optional()}),
    long_running:true,async run(a){const root=projectRoot(a.project);return renderCutJoins(root,readProject(root),a);}}),
  def({name:"export_slices",description:"Split a panoramic stage into seamless PNG stills or full MP4 panels with shared audio.",input:sliceInput,long_running:true,
    async run(a){const root=projectRoot(a.project);return exportSlices(root,readProject(root),a);}}),
  def({name:"render_range",description:"Render a frame-aligned [start_ms,end_ms) draft MP4 on the global clock.",
    input:z.strictObject({project:projectArg,start_ms:msArg,end_ms:msArg,quality:z.literal("draft").optional(),output_path:z.string().optional(),workers:z.number().int().min(1).max(8).optional()}),long_running:true,
    async run(a){const root=projectRoot(a.project);return exportVideo(root,readProject(root),{...a,output_path:a.output_path??cueDir(root,"renders",`range-${a.start_ms}-${a.end_ms}.mp4`),codec:"h264",quality:"draft"});}}),
  def({
    name: "export_video",
    aliases: ["export_mp4"],
    description: "Render the full deterministic video on a parallel pool of GPU stage workers with the mastered audio mix (-14 LUFS), then verify with ffprobe (resolution, fps, duration, codec, pix_fmt, loudness). codec: h264 / mp4 | h265 | prores | alpha_webm | prores-422-hq | prores-4444 (alpha) | dnxhr-hqx | hevc-10bit | h264-10bit | vp9-10bit. Returns { path, codec, width, height, fps, duration_ms, has_audio, size_bytes, workers, render_fps, verify }.",
    input: z.strictObject({ output_path: z.string(), quality: z.enum(["draft", "final"]).optional(), codec: z.enum(CODECS).optional(),
      refresh_cache:z.boolean().optional().describe("Rebuild video chunks even on cache hits, for fresh render measurements."),
      crf:z.number().int().min(0).max(51).optional(),hardware_accel:z.boolean().optional(),faststart:z.boolean().optional(),
      audio_bitrate:z.string().regex(/^[1-9][0-9]{1,5}k?$/).optional(),workers: z.number().int().min(1).max(8).optional(), normalize_audio: z.boolean().optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      return exportVideo(root, readProject(root), { ...a, progress: process.stderr.isTTY ? (d, t) => process.stderr.write(`\r[export] frame ${d}/${t}`) : undefined });
    },
  }),

  def({
    name: "get_brand",
    description: "Read the project brand kit (name, colors by role, fonts by role, logo, source_url, motion rulebook).",
    input: z.strictObject({ project: projectArg }),
    async run(a) { return readProject(projectRoot(a.project)).brand ?? null; },
  }),

  def({
    name: "reverse_motion",
    description: "Inverse-analyse a reference video: scene cuts + beats/BPM/words + sampled luma/saturation/motion energy + per-shot palettes → { pacing, shots[{ start_ms, duration_ms, cut_on_beat, motion_class, palette }], palette, suggested: { apply_edits ops skeleton, blueprint_slots } } ready to drive apply_edits.",
    input: z.strictObject({ file: z.string(), threshold: z.number().gt(0).lt(1).optional(), sample_fps: z.number().min(1).max(12).optional(), palette_k: z.number().int().min(2).max(10).optional(), project: projectArg }),
    long_running: true,
    async run(a) { return reverseMotion(projectRoot(a.project), a.file, a); },
  }),

  def({
    name: "run_script",
    description: "Run JavaScript `async (api) => …` (or a bare body using api) against the live project with no op or time ceiling. api: project (current draft), args, apply(ops) → { refs, results } (atomic per batch, visible immediately), find(id), shot(id), offsets(), duration(), measure(shot_id, t), still(shot_id, t, path?), probe(src), hear(src), log(...). Everything applied commits as ONE undo step; a throw commits nothing. Returns { value, applied, modified_shots, logs }.",
    input: z.strictObject({ code: z.string().min(1), args: z.unknown().optional(), dry_run: z.boolean().optional(), label: z.string().optional(), measure: z.boolean().optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      const r = await runScript(root, a, oracleFor(root));
      const warnings = r.committed && a.measure !== false && r.modified_shots.length ? await measureShots(root, readProject(root), r.modified_shots) : [];
      return { ...r, warnings };
    },
  }),

  def({
    name: "code_to_layers",
    description: "Convert React TSX/JSX + Tailwind (a default-exported component or a bare JSX expression; lucide-react / tabler / heroicons icons supported) into native cue frames, text (real line breaks + inline style runs), shapes/paths, images and icons, laid out by Chromium at exactly the measured positions. Places the result at x,y (stage px) in a w×h viewport, or inside parent_id. Atomic, one undo step.",
    input: z.strictObject({ shot_id: z.string(), code: z.string().min(1), props: z.record(z.string(), z.unknown()).optional(), x: z.number().optional(), y: z.number().optional(), w: z.number().positive().optional(), h: z.number().positive().optional(), parent_id: z.string().optional(), start_ms: msArg.optional(), prefix: z.string().optional(), dry_run: z.boolean().optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      const { ops, ids, warnings } = await codeToLayers(root, readProject(root), a, oracleFor(root));
      const r = await runEdit(root, ops, { dry_run: a.dry_run, label: "code_to_layers" });
      return { ...r, layer_ids: ids, conversion_warnings: warnings, ops: a.dry_run ? ops : undefined };
    },
  }),

  def({
    name: "extract_brand",
    description: "Open a website URL (or a local .html) in Chromium and extract its brand: name, colors by role (background/text/primary/accent/surface/muted — weighted by painted area, text length and interactive elements), heading/body fonts, logo (saved to assets/brand/), and a motion rulebook (easing, duration_ms, stagger_ms, energy) from its own transitions. apply (default true) writes it to the project brand via update_brand.",
    input: z.strictObject({ url: z.string().min(1), apply: z.boolean().optional(), save_logo: z.boolean().optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      const x = await extractBrand(root, a);
      if (a.apply === false) return x;
      const r = await runEdit(root, [{ op: "update_brand", ...x.brand }], { label: "extract_brand", measure: false });
      return { ...x, applied: true, snapshot: r.snapshot };
    },
  }),
  opTool("bind_signal"),
  opTool("unbind_signal"),
  opTool("create_custom_effect"),
  opTool("update_custom_effect"),
  opTool("update_brand"),
  opTool("search_sounds"),
  opTool("search_icons"),
];

export type ToolName = string;

function jsonInput(schema:z.ZodType) {
  const input = z.toJSONSchema(schema,{target:"draft-7",io:"input",unrepresentable:"any"}) as Record<string,unknown>;
  delete input.$schema;
  return input;
}

export function describeTool(name:string,kind?:"tool"|"op") {
  const tool = kind==="op" ? undefined : findTool(name);
  const op = !tool && kind!=="tool" ? OPS.get(name) : undefined;
  if (!tool && !op) throw new Error("unknown tool or operation " + name);
  const input_schema = jsonInput(studioFamilies.includes(name) ? OPS.get(name)!.schema : tool?.input ?? op!.schema);
  if (tool && studioFamilies.includes(name)) {
    for (const node of (input_schema.oneOf ?? input_schema.anyOf ?? [input_schema]) as {properties:Record<string,unknown>}[])
      Object.assign(node.properties,{project:{type:"string"},dry_run:{type:"boolean"}});
  }
  if(tool&&name==="project_and_export"){
    return {name,kind:"tool",description:tool.description,input_schema:{oneOf:[input_schema,...projectActions.map(action=>{
      const schema=jsonInput(findTool(action)!.input);
      return {...schema,properties:{...schema.properties as object,action:{const:action}},required:[...((schema.required??[]) as string[]),"action"]};
    })]}};
  }
  if (op && /^add_(video|text|frame|image|path|captions|item|shape|sound|animation|camera_move|move)$/.test(name)) {
    const extra = jsonInput(z.object(/sound|animation|move/.test(name) ? anchorFields : {...anchorFields,...stackFields}));
    Object.assign(input_schema.properties as object,extra.properties);
  }
  return {name,kind:tool?"tool":"op",description:tool?.description ?? op!.doc,input_schema};
}

export function compactTool(t:ToolDef) {
  const full = jsonInput(t.input);
  const properties = full.properties as Record<string,unknown>;
  const keep = new Set([...(full.required as string[] ?? []),"project"]);
  const inputSchema = t.name === "extract_matte" || Object.keys(properties??{}).length<=4
    ? full : {type:"object",required:full.required,properties:Object.fromEntries(Object.entries(properties).filter(([k])=>keep.has(k))),additionalProperties:true};
  return {name:t.name,description:t.description.split(". ")[0].slice(0,110),inputSchema:{...inputSchema,type:"object" as const}};
}

export function findTool(name: string): ToolDef | undefined {
  return TOOLS.find((t) => t.name === name || t.aliases?.includes(name))??legacyReuse.find(t=>t.name===name);
}

export async function callTool(name: string, args: unknown): Promise<unknown> {
  const tool = findTool(name);
  if (!tool) throw new Error(`unknown tool "${name}" (have: ${TOOLS.map((t) => t.name).join(", ")})`);
  const parsed = (tool.input as z.ZodType).safeParse(args ?? {});
  if (!parsed.success) throw new Error(`invalid arguments for ${tool.name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  return (tool.run as (a: unknown) => Promise<unknown>)(parsed.data);
}

export async function shutdown(): Promise<void> {
  flushCheckpoints();
  await Renderer.closeShared();
  await closeGlslCompiler();
}

// ───────────────────────────── check_sync ─────────────────────────────

export async function checkSync(root: string, project: Project, shotId: string) {
  const shot = findShot(project, shotId);
  const offs = shotOffsets(project);
  const shotStart = offs[project.shots.indexOf(shot)].start_ms;
  const beats = new Set<number>();
  const words = new Set<number>();
  const sources: string[] = [];
  const vids: VideoItem[] = [];
  walkItems(shot.items, (it) => { if (it.type === "video" && !(it as VideoItem).audio?.muted) vids.push(it as VideoItem); });
  for (const v of vids) {
    const f = assetPath(root, v.src);
    if (!fs.existsSync(f) || !(await probe(f)).has_audio) continue;
    const h = await hear(root, f);
    sources.push(`video:${v.id} (asr: ${h.asr})`);
    for (const b of h.beats_ms) { const t = sourceToTimeline(v, b); if (t !== null && t < shot.duration_ms) beats.add(t); }
    const onsets = h.words.length ? h.words.map((w) => w.start_ms) : h.voiced.map((s) => s.start_ms);
    for (const o of onsets) { const t = sourceToTimeline(v, o); if (t !== null && t < shot.duration_ms) words.add(t); }
  }
  const total = totalDuration(project);
  for (const s of project.sounds) {
    if (s.muted) continue;
    const f = assetPath(root, s.src);
    if (!fs.existsSync(f) || !(await probe(f)).has_audio) continue;
    const h = await hear(root, f);
    sources.push(`sound:${s.id}`);
    const sp = s.speed ?? 1, ts = s.trim_start_ms ?? 0;
    const len = ((s.trim_end_ms ?? h.duration_ms) - ts) / sp;
    const start = soundStart(project, s);
    const reps = s.loop ? Math.ceil((total - start) / Math.max(1, len)) : 1;
    for (let r = 0; r < reps; r++) {
      for (const b of h.beats_ms) {
        if (b < ts || (s.trim_end_ms !== undefined && b >= s.trim_end_ms)) continue;
        const local = start + r * len + (b - ts) / sp - shotStart;
        if (local >= 0 && local < shot.duration_ms) beats.add(Math.round(local));
      }
    }
  }
  const visual: Array<{ kind: string; id: string; time_ms: number }> = [{ kind: "shot_start", id: shot.id, time_ms: 0 }];
  walkItems(shot.items, (it) => {
    if (it.start_ms > 0) visual.push({ kind: "item_start", id: it.id, time_ms: it.start_ms });
    for (const m of it.moves ?? []) visual.push({ kind: `move_start:${m.prop}`, id: m.id, time_ms: m.start_ms });
  });
  for (const m of shot.camera.moves) visual.push({ kind: "camera_move_start", id: m.id, time_ms: m.start_ms });
  for (const c of shot.camera.cuts ?? []) visual.push({ kind: "camera_cut", id: c.id, time_ms: c.at_ms });
  for (const c of shot.speed_cuts ?? []) visual.push({ kind: `speed_cut:${c.side}`, id: c.id, time_ms: c.side === "in" ? 0 : Math.max(0, shot.duration_ms - c.duration_ms) });
  const nearest = (set: Set<number>, t: number) => {
    let best: number | null = null;
    for (const b of set) if (best === null || Math.abs(b - t) < Math.abs(best - t)) best = b;
    return best;
  };
  return {
    shot_id: shotId, audio_sources: sources, audio_beats_ms: [...beats].sort((x, y) => x - y), word_onsets_ms: [...words].sort((x, y) => x - y),
    visual_beats: visual.sort((x, y) => x.time_ms - y.time_ms).map((v) => {
      const b = nearest(beats, v.time_ms), w = nearest(words, v.time_ms);
      return { ...v, nearest_beat_ms: b, beat_delta_ms: b === null ? null : v.time_ms - b, nearest_word_ms: w, word_delta_ms: w === null ? null : v.time_ms - w };
    }),
  };
}

// ───────────────────────────── render_waveform ─────────────────────────────

export async function renderWaveform(root: string, project: Project, a: { start_ms?: number; end_ms?: number; output_path?: string; spectrogram?: boolean }) {
  const total = totalDuration(project);
  const s = a.start_ms ?? 0, e = Math.min(a.end_ms ?? total, total);
  if (e <= s) throw new Error("end_ms must be > start_ms");
  const inputs = await collectAudio(root, project);
  const out = a.output_path ? path.resolve(root, a.output_path) : path.join(cueDir(root, "renders"), `waveform_${s}-${e}ms.png`);
  ensureDir(path.dirname(out));
  const W = 1600, H = 300, SH = a.spectrogram === false ? 0 : 220, top = 72;
  let wave: Buffer, spec: Buffer | null = null;
  let loudness: Awaited<ReturnType<typeof measureLoudness>> | null = null;
  if (inputs.length) {
    const mix = await mixAudio(root, project, { range: { start_ms: s, end_ms: e }, loudnorm: true });
    const tmp = `${mix!.path}.png`;
    await waveformPng(mix!.path, tmp, W, H);
    wave = fs.readFileSync(tmp);
    if (SH) { await spectrogramPng(mix!.path, tmp, W, SH); spec = fs.readFileSync(tmp); }
    loudness = await measureLoudness(mix!.path);
    fs.rmSync(tmp, { force: true });
    fs.rmSync(mix!.path, { force: true });
  } else {
    wave = await sharp({ create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
  }
  const markers: Array<{ n: number; time_ms: number; label: string }> = [];
  const offs = shotOffsets(project);
  offs.forEach((o, i) => {
    if (o.start_ms >= s && o.start_ms < e) markers.push({ n: 0, time_ms: o.start_ms, label: `cut → ${o.id}` });
    walkItems(project.shots[i].items, (it) => {
      const g = o.start_ms + it.start_ms;
      if (it.start_ms > 0 && g >= s && g < e) markers.push({ n: 0, time_ms: g, label: `${it.type} ${it.id} enters` });
    });
  });
  for (const snd of project.sounds) { const g = soundStart(project, snd); if (g > s && g < e) markers.push({ n: 0, time_ms: g, label: `sound ${snd.id}` }); }
  markers.sort((x, y) => x.time_ms - y.time_ms);
  for (let i = markers.length - 1; i > 0; i--) if (markers[i].time_ms === markers[i - 1].time_ms) { markers[i - 1].label += `; ${markers[i].label}`; markers.splice(i, 1); }
  markers.forEach((m, i) => (m.n = i + 1));
  const x = (t: number) => Math.round(((t - s) / (e - s)) * (W - 1));
  const lastInRow = [-1e9, -1e9];
  const bodyH = H + SH;
  const lines = markers.map((m) => {
    const cut = m.label.startsWith("cut"), snd = m.label.startsWith("sound");
    const lx = x(m.time_ms), bx = Math.min(W - 14, Math.max(14, lx));
    const row = bx - lastInRow[0] >= 30 ? 0 : bx - lastInRow[1] >= 30 ? 1 : 0;
    lastInRow[row] = bx;
    const cy = row === 0 ? 18 : 48;
    const col = cut ? "#FF5C7A" : snd ? "#7CFFB2" : "#FFD166";
    return `<line x1="${lx}" y1="${cy + 13}" x2="${lx}" y2="${top + bodyH}" stroke="${col}" stroke-width="${cut ? 3 : 2}" ${cut ? "" : 'stroke-dasharray="6 5"'}/>
      <circle cx="${bx}" cy="${cy}" r="13" fill="${col}"/>
      <text x="${bx}" y="${cy + 5}" text-anchor="middle" font-family="Inter, DejaVu Sans, sans-serif" font-size="14" font-weight="700" fill="#111">${m.n}</text>`;
  }).join("");
  const ticks = [];
  for (let t = Math.ceil(s / 1000) * 1000; t <= e; t += 1000) ticks.push(`<text x="${x(t) + 3}" y="${top + bodyH + 20}" font-family="Inter, DejaVu Sans, sans-serif" font-size="13" fill="#9FB3C8">${t / 1000}s</text><line x1="${x(t)}" y1="${top + bodyH}" x2="${x(t)}" y2="${top + bodyH + 6}" stroke="#9FB3C8"/>`);
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${bodyH + top + 32}">${lines}${ticks.join("")}</svg>`);
  const comps: Array<{ input: Buffer; left: number; top: number }> = [{ input: wave, left: 0, top }];
  if (spec) comps.push({ input: spec, left: 0, top: top + H });
  comps.push({ input: svg, left: 0, top: 0 });
  await sharp({ create: { width: W, height: bodyH + top + 32, channels: 3, background: "#101218" } }).composite(comps).png().toFile(out);
  return { path: out, width: W, height: bodyH + top + 32, start_ms: s, end_ms: e, has_audio: inputs.length > 0, loudness, markers };
}

export { videoSourceMs, readProject, applyOps, OP_NAMES, type Shot };
