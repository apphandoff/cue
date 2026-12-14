// cue v0.1 — the tool surface. One implementation, shared by the CLI (src/cli.ts) and MCP (src/mcp.ts).
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { explainPose, shotOffsets, totalDuration, videoSourceMs } from "./math.js";
import { EditError, applyOps, editApply, findItem, findShot, validateProject, OP_NAMES } from "./ops.js";
import { ProjectSchema, walkItems, type CaptionsItem, type Item, type Project, type Shot, type VideoItem } from "./schema.js";
import { assetPath, cueDir, ensureDir, projectFile, projectRoot, readProject, snapshot, undo, writeProject } from "./store.js";
import { AUDIO_EXT, FONT_EXT, IMAGE_EXT, VIDEO_EXT, checkBinaries, detectScenes, probe } from "./media/ffprobe.js";
import { cachedHearAny, hear } from "./media/hear.js";
import { collectAudio, mixAudio, waveformPng } from "./media/audio.js";
import { exportMp4 } from "./media/export.js";
import { measureFrame, type LintWarning } from "./renderer/measure.js";
import { renderFilmstrip, renderStill } from "./renderer/filmstrip.js";
import { Renderer } from "./renderer/browser.js";

const projectArg = z.string().optional().describe("Project root directory (or path to project.json). Defaults to $CUE_PROJECT or the current directory.");
const msArg = z.number().int().nonnegative();
const rectArg = z.strictObject({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive() });

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  input: S;
  run: (args: z.infer<S>) => Promise<unknown>;
  long_running?: boolean;
}

function def<S extends z.ZodType>(d: ToolDef<S>): ToolDef<S> { return d; }

// ───────────────────────────── helpers ─────────────────────────────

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

/** Map a source-time span of a video item to shot-local time; null if outside the used range. */
function srcToShot(v: VideoItem, srcMs: number, shotDur: number): number | null {
  const ts = v.trim_start_ms ?? 0, sp = v.speed ?? 1;
  const t = v.start_ms + (srcMs - ts) / sp;
  if (t < v.start_ms || t >= Math.min(v.end_ms, shotDur)) return null;
  return Math.round(t);
}

// ───────────────────────────── tools ─────────────────────────────

export const TOOLS = [
  def({
    name: "project_init",
    description: "Create a valid project.json (default 1080×1920, 30 fps, #0B0D12) plus assets/ and .cue/history/. Refuses to overwrite an existing project unless overwrite: true.",
    input: z.strictObject({
      width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
      fps: z.union([z.literal(24), z.literal(30), z.literal(60)]).optional(), background: z.string().optional(),
      path: z.string().optional(), overwrite: z.boolean().optional(),
    }),
    async run(a) {
      const root = projectRoot(a.path);
      ensureDir(root);
      if (fs.existsSync(projectFile(root)) && !a.overwrite) throw new Error(`project.json already exists at ${root} (pass overwrite: true to replace it; the old one is snapshotted)`);
      if (fs.existsSync(projectFile(root))) snapshot(root, "project_init");
      const project = ProjectSchema.parse({ version: "0.1", stage: { width: a.width ?? 1080, height: a.height ?? 1920, fps: a.fps ?? 30, background: a.background ?? "#0B0D12" }, shots: [], sounds: [] });
      ensureDir(path.join(root, "assets"));
      ensureDir(cueDir(root, "history"));
      writeProject(root, project);
      return { path: projectFile(root), root, project, binaries: await checkBinaries() };
    },
  }),

  def({
    name: "project_read",
    description: "Read project.json: returns { project, total_duration_ms, shot_offsets, assets } with every file in assets/ probed by ffprobe.",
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
      return { project, total_duration_ms: totalDuration(project), shot_offsets: shotOffsets(project).map(({ id, start_ms, end_ms }) => ({ id, start_ms, end_ms })), assets, problems: validateProject(project, root) };
    },
  }),

  def({
    name: "media_hear",
    description: "Word-level transcript { text, start_ms, end_ms }[] (Groq whisper-large-v3-turbo if GROQ_API_KEY is set, else local `whisper` CLI, else none), silent pauses (silencedetect) and beat/transient onsets (RMS energy flux). Cached in .cue/cache/hear/.",
    input: z.strictObject({ file: z.string(), language: z.string().optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      const r = await hear(root, mediaFile(root, a.file), { language: a.language });
      return { ...r, file: a.file, cache: path.relative(root, r.cache) };
    },
  }),

  def({
    name: "media_scenes",
    description: "Scene-cut detection with FFmpeg select='gt(scene,threshold)',showinfo. Returns { cuts_ms, scenes[] }.",
    input: z.strictObject({ file: z.string(), threshold: z.number().gt(0).lt(1).optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      const r = await detectScenes(mediaFile(root, a.file), a.threshold ?? 0.3);
      return { ...r, file: a.file };
    },
  }),

  def({
    name: "edit_apply",
    description: `Atomic batch (≤100) of edit ops: ${OP_NAMES.join(", ")}. Creating ops accept ref: "name"; later ops use "$name" in any id field. Validates with Zod + exclusive-lane overlap + asset existence; any failure rolls back everything and returns the failing op index. On success: snapshot to .cue/history/, write project.json (preview reloads), and return measure_frame lint warnings at the midpoint of every modified shot.`,
    input: z.strictObject({ ops: z.array(z.record(z.string(), z.unknown())).min(1).max(100), project: projectArg, measure: z.boolean().optional() }),
    async run(a) {
      const root = projectRoot(a.project);
      const r = await editApply(root, a.ops, { measure: a.measure === false ? undefined : (p, ids) => measureShots(root, p, ids) });
      if (!r.ok) throw new EditError(r.op_index ?? 0, r.op ?? undefined, r.error.replace(/^op\[\d+\](?: \([^)]*\))?: /, ""));
      return { applied: r.applied, refs: r.refs, modified_shots: r.modified_shots, warnings: r.warnings, snapshot: r.snapshot ? path.relative(root, r.snapshot) : null };
    },
  }),

  def({
    name: "cut_silences",
    description: "Split a video item into tightly trimmed sub-clips that skip pauses longer than min_pause_ms (default 450) while keeping pad_ms (default 80) of breath; ripples later items, moves, camera moves, captions and the shot duration. Uses cached media_hear pauses (computes them if missing).",
    input: z.strictObject({ shot_id: z.string(), item_id: z.string(), min_pause_ms: msArg.optional(), pad_ms: msArg.optional(), project: projectArg }),
    async run(a) {
      const root = projectRoot(a.project);
      const project = readProject(root);
      return cutSilences(root, project, a.shot_id, a.item_id, a.min_pause_ms ?? 450, a.pad_ms ?? 80);
    },
  }),

  def({
    name: "edit_undo",
    description: "Restore project.json from .cue/history/ (steps default 1). Returns the restored summary.",
    input: z.strictObject({ steps: z.number().int().positive().optional(), project: projectArg }),
    async run(a) {
      const root = projectRoot(a.project);
      const r = undo(root, a.steps ?? 1);
      return { restored_from: path.relative(root, r.restored_from), remaining_snapshots: r.remaining, summary: summary(r.project) };
    },
  }),

  def({
    name: "measure_frame",
    description: "Render one exact frame in Chromium and return getBoundingClientRect() for every visible item plus 5 lint checks: off_screen, outside_title_safe, text_overflow, text_overlap, missing_asset.",
    input: z.strictObject({ shot_id: z.string(), time_ms: msArg, project: projectArg }),
    async run(a) {
      const root = projectRoot(a.project);
      return measureFrame(root, readProject(root), a.shot_id, a.time_ms);
    },
  }),

  def({
    name: "explain_pose",
    description: "Pure math readout of an item's lanes at a shot-local time: { rest, lanes: { [prop]: { rest, blocks: [{ id, status, progress, delta_or_pin, before, after }], final } } }.",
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
    name: "check_sync",
    description: "Compare every visual beat in a shot (shot start, item start_ms, move start_ms, camera move start_ms) with the nearest audio beat and spoken-word onset; returns signed delta_ms (visual − audio).",
    input: z.strictObject({ shot_id: z.string(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      return checkSync(root, readProject(root), a.shot_id);
    },
  }),

  def({
    name: "render_still",
    description: "Render a full-resolution PNG of a shot at a shot-local time (optionally cropped to zoom_rect). Saves to .cue/renders/ or output_path. Returns { path, width, height, warnings }.",
    input: z.strictObject({ shot_id: z.string(), time_ms: msArg, output_path: z.string().optional(), zoom_rect: rectArg.optional(), project: projectArg }),
    async run(a) {
      const root = projectRoot(a.project);
      return renderStill(root, readProject(root), a);
    },
  }),

  def({
    name: "render_filmstrip",
    description: "Render count (6 or 9, default 6) evenly spaced frames across start_ms..end_ms, label each tile with its time, and stitch a 3×2 / 3×3 contact sheet PNG. Omit shot_id to sample the whole movie (global ms, transitions included).",
    input: z.strictObject({ shot_id: z.string().optional(), start_ms: msArg.optional(), end_ms: msArg.optional(), count: z.union([z.literal(6), z.literal(9)]).optional(), output_path: z.string().optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      return renderFilmstrip(root, readProject(root), a);
    },
  }),

  def({
    name: "render_waveform",
    description: "Render the mixed-audio waveform for start_ms..end_ms (global ms) with FFmpeg showwavespic, overlaid with numbered markers for every shot cut and visual entrance. Returns { path, markers }.",
    input: z.strictObject({ start_ms: msArg.optional(), end_ms: msArg.optional(), output_path: z.string().optional(), project: projectArg }),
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

  def({
    name: "export_mp4",
    description: "Render the full deterministic MP4 (draft = 720p ultrafast crf 28, final = native res medium crf 18) with mixed AAC audio (+ loudnorm on final), then verify with ffprobe (resolution, fps, duration ±1 frame, AAC present whenever audio exists). Returns { path, width, height, fps, duration_ms, has_audio, size_bytes }.",
    input: z.strictObject({ output_path: z.string(), quality: z.enum(["draft", "final"]).optional(), normalize_audio: z.boolean().optional(), project: projectArg }),
    long_running: true,
    async run(a) {
      const root = projectRoot(a.project);
      return exportMp4(root, readProject(root), { ...a, progress: process.stderr.isTTY ? (d, t) => process.stderr.write(`\r[export] frame ${d}/${t}`) : undefined });
    },
  }),
];

export type ToolName = (typeof TOOLS)[number]["name"];

export async function callTool(name: string, args: unknown): Promise<unknown> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`unknown tool "${name}" (have: ${TOOLS.map((t) => t.name).join(", ")})`);
  const parsed = (tool.input as z.ZodType).safeParse(args ?? {});
  if (!parsed.success) throw new Error(`invalid arguments for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  return (tool.run as (a: unknown) => Promise<unknown>)(parsed.data);
}

export async function shutdown(): Promise<void> {
  await Renderer.closeShared();
}

// ───────────────────────────── cut_silences ─────────────────────────────

export async function cutSilences(root: string, project: Project, shotId: string, itemId: string, minPause: number, pad: number) {
  const shot = findShot(project, shotId);
  const loc = findItem(project, itemId);
  if (!loc || loc.shot.id !== shotId) throw new Error(`item "${itemId}" not found in shot "${shotId}"`);
  if (loc.item.type !== "video") throw new Error(`item "${itemId}" is a ${loc.item.type}, not a video`);
  const v = loc.item;
  if (v.freeze_at_ms !== undefined) throw new Error("cannot cut silences on a frozen clip");
  const file = mediaFile(root, v.src);
  const h = cachedHearAny(root, file) ?? (await hear(root, file));
  const sp = v.speed ?? 1, ts = v.trim_start_ms ?? 0;
  const te = ts + (Math.min(v.end_ms, shot.duration_ms) - v.start_ms) * sp;
  // source-time regions to remove
  const remove = h.pauses
    .filter((p) => p.duration_ms > minPause)
    .map((p) => ({ s: Math.max(ts, p.start_ms + pad), e: Math.min(te, p.end_ms - pad) }))
    .filter((r) => r.e - r.s > 0);
  if (!remove.length) return { changed: false, removed_ms: 0, segments: 1, note: `no pauses longer than ${minPause}ms inside the clip's used range` };
  // keep segments (source time)
  const keep: Array<{ s: number; e: number }> = [];
  let cur = ts;
  for (const r of remove) { if (r.s > cur) keep.push({ s: cur, e: r.s }); cur = Math.max(cur, r.e); }
  if (cur < te) keep.push({ s: cur, e: te });
  // removed regions in shot time
  const cutsShot = remove.map((r) => ({ s: v.start_ms + (r.s - ts) / sp, e: v.start_ms + (r.e - ts) / sp }));
  const remap = (t: number) => {
    let shift = 0;
    for (const c of cutsShot) {
      if (t >= c.e) shift += c.e - c.s;
      else if (t > c.s) { shift += t - c.s; break; }
      else break;
    }
    return Math.round(t - shift);
  };
  const draft = structuredClone(project);
  const dShot = draft.shots.find((s) => s.id === shotId)!;
  const dLoc = findItem(draft, itemId)!;
  const base = dLoc.item as VideoItem;
  const subs: VideoItem[] = [];
  let t = v.start_ms;
  keep.forEach((k, i) => {
    const dur = Math.round((k.e - k.s) / sp);
    subs.push({ ...structuredClone(base), id: i === 0 ? base.id : `${base.id}_s${i + 1}`, start_ms: Math.round(t), end_ms: Math.round(t) + dur, trim_start_ms: Math.round(k.s), trim_end_ms: Math.round(k.e),
      moves: (base.moves ?? []).map((m) => ({ ...m, id: i === 0 ? m.id : `${m.id}_s${i + 1}`, start_ms: remap(m.start_ms), end_ms: Math.max(remap(m.end_ms), remap(m.start_ms) + (m.ease === "hold" ? 0 : 1)) })) });
    t += dur;
  });
  // ripple everything else in the shot
  const ripple = (items: Item[]) => {
    for (const it of items) {
      if (it === base) continue;
      it.start_ms = remap(it.start_ms);
      it.end_ms = Math.max(remap(it.end_ms), it.start_ms + 1);
      for (const m of it.moves ?? []) { m.start_ms = remap(m.start_ms); m.end_ms = Math.max(remap(m.end_ms), m.start_ms + (m.ease === "hold" ? 0 : 1)); }
      if (it.type === "captions") {
        const c = it as CaptionsItem;
        c.words = c.words
          .filter((w) => !cutsShot.some((cs) => w.start_ms >= cs.s && w.end_ms <= cs.e))
          .map((w) => ({ ...w, start_ms: remap(w.start_ms), end_ms: Math.max(remap(w.end_ms), remap(w.start_ms) + 1) }));
      }
      const kids = (it as { children?: Item[] }).children;
      if (kids) ripple(kids);
    }
  };
  ripple(dShot.items);
  for (const m of dShot.camera.moves) { m.start_ms = remap(m.start_ms); m.end_ms = Math.max(remap(m.end_ms), m.start_ms + 1); }
  dLoc.siblings.splice(dLoc.index, 1, ...subs);
  const removed = Math.round(cutsShot.reduce((s, c) => s + (c.e - c.s), 0));
  dShot.duration_ms = Math.max(1, remap(shot.duration_ms));
  // validate atomically through the same path as edit_apply
  const res = applyOps(draft, [{ op: "update_shot", shot_id: shotId, set: { duration_ms: dShot.duration_ms } }], root);
  snapshot(root, "cut_silences");
  writeProject(root, res.project);
  return {
    changed: true, removed_ms: removed, segments: subs.map((s) => ({ id: s.id, start_ms: s.start_ms, end_ms: s.end_ms, trim_start_ms: s.trim_start_ms, trim_end_ms: s.trim_end_ms })),
    new_shot_duration_ms: dShot.duration_ms, pauses_used: remove.length, asr: h.asr,
    note: project.sounds.length ? "project.sounds are on the global clock and were not shifted; re-check their start_ms if they follow this shot" : undefined,
  };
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
  walkItems(shot.items, (it) => { if (it.type === "video" && !it.muted && it.freeze_at_ms === undefined) vids.push(it); });
  for (const v of vids) {
    const f = assetPath(root, v.src);
    if (!fs.existsSync(f) || !(await probe(f)).has_audio) continue;
    const h = await hear(root, f);
    sources.push(`video:${v.id} (asr: ${h.asr})`);
    for (const b of h.beats_ms) { const t = srcToShot(v, b, shot.duration_ms); if (t !== null) beats.add(t); }
    const onsets = h.words.length ? h.words.map((w) => w.start_ms) : h.voiced.map((s) => s.start_ms);
    for (const o of onsets) { const t = srcToShot(v, o, shot.duration_ms); if (t !== null) words.add(t); }
  }
  for (const s of project.sounds) {
    const f = assetPath(root, s.src);
    if (!fs.existsSync(f) || !(await probe(f)).has_audio) continue;
    const h = await hear(root, f);
    sources.push(`sound:${s.id}`);
    const sp = s.speed ?? 1, ts = s.trim_start_ms ?? 0;
    const len = ((s.trim_end_ms ?? h.duration_ms) - ts) / sp;
    const reps = s.loop ? Math.ceil((totalDuration(project) - s.start_ms) / Math.max(1, len)) : 1;
    for (let r = 0; r < reps; r++) {
      for (const b of h.beats_ms) {
        if (b < ts || (s.trim_end_ms !== undefined && b >= s.trim_end_ms)) continue;
        const local = s.start_ms + r * len + (b - ts) / sp - shotStart;
        if (local >= 0 && local < shot.duration_ms) beats.add(Math.round(local));
      }
    }
  }
  const visual: Array<{ kind: string; id: string; time_ms: number }> = [{ kind: "shot_start", id: shot.id, time_ms: 0 }];
  walkItems(shot.items, (it) => {
    visual.push({ kind: "item_start", id: it.id, time_ms: it.start_ms });
    for (const m of it.moves ?? []) visual.push({ kind: `move_start:${m.prop}`, id: m.id, time_ms: m.start_ms });
  });
  for (const m of shot.camera.moves) visual.push({ kind: "camera_move_start", id: m.id, time_ms: m.start_ms });
  const nearest = (set: Set<number>, t: number) => {
    let best: number | null = null;
    for (const b of set) if (best === null || Math.abs(b - t) < Math.abs(best - t)) best = b;
    return best;
  };
  const beatList = [...beats].sort((x, y) => x - y), wordList = [...words].sort((x, y) => x - y);
  return {
    shot_id: shotId, audio_sources: sources, audio_beats_ms: beatList, word_onsets_ms: wordList,
    visual_beats: visual.sort((x, y) => x.time_ms - y.time_ms).map((v) => {
      const b = nearest(beats, v.time_ms), w = nearest(words, v.time_ms);
      return { ...v, nearest_beat_ms: b, beat_delta_ms: b === null ? null : v.time_ms - b, nearest_word_ms: w, word_delta_ms: w === null ? null : v.time_ms - w };
    }),
  };
}

// ───────────────────────────── render_waveform ─────────────────────────────

export async function renderWaveform(root: string, project: Project, a: { start_ms?: number; end_ms?: number; output_path?: string }) {
  const total = totalDuration(project);
  const s = a.start_ms ?? 0, e = Math.min(a.end_ms ?? total, total);
  if (e <= s) throw new Error("end_ms must be > start_ms");
  const inputs = await collectAudio(root, project);
  const out = a.output_path ? path.resolve(root, a.output_path) : path.join(cueDir(root, "renders"), `waveform_${s}-${e}ms.png`);
  ensureDir(path.dirname(out));
  const W = 1600, H = 360, top = 72;
  let wave: Buffer;
  if (inputs.length) {
    const mix = await mixAudio(root, project, { range: { start_ms: s, end_ms: e } });
    const tmp = `${mix!.path}.png`;
    await waveformPng(mix!.path, tmp, W, H);
    wave = fs.readFileSync(tmp);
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
  // one numbered marker per distinct time (entrances that start together share a badge)
  markers.sort((x, y) => x.time_ms - y.time_ms);
  for (let i = markers.length - 1; i > 0; i--) {
    if (markers[i].time_ms === markers[i - 1].time_ms) { markers[i - 1].label += `; ${markers[i].label}`; markers.splice(i, 1); }
  }
  markers.forEach((m, i) => (m.n = i + 1));
  const x = (t: number) => Math.round(((t - s) / (e - s)) * (W - 1));
  // badges that would collide go to a second row; badges stay inside the image
  const lastInRow = [-1e9, -1e9];
  const lines = markers.map((m) => {
    const cut = m.label.startsWith("cut");
    const lx = x(m.time_ms), bx = Math.min(W - 14, Math.max(14, lx));
    const row = bx - lastInRow[0] >= 30 ? 0 : bx - lastInRow[1] >= 30 ? 1 : 0;
    lastInRow[row] = bx;
    const cy = row === 0 ? 18 : 48;
    const col = cut ? "#FF5C7A" : "#FFD166";
    return `<line x1="${lx}" y1="${cy + 13}" x2="${lx}" y2="${top + H}" stroke="${col}" stroke-width="${cut ? 3 : 2}" ${cut ? "" : 'stroke-dasharray="6 5"'}/>
      <circle cx="${bx}" cy="${cy}" r="13" fill="${col}"/>
      <text x="${bx}" y="${cy + 5}" text-anchor="middle" font-family="Inter, DejaVu Sans, sans-serif" font-size="14" font-weight="700" fill="#111">${m.n}</text>`;
  }).join("");
  const ticks = [];
  for (let t = Math.ceil(s / 1000) * 1000; t <= e; t += 1000) ticks.push(`<text x="${x(t) + 3}" y="${top + H + 20}" font-family="Inter, DejaVu Sans, sans-serif" font-size="13" fill="#9FB3C8">${t / 1000}s</text><line x1="${x(t)}" y1="${top + H}" x2="${x(t)}" y2="${top + H + 6}" stroke="#9FB3C8"/>`);
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H + top + 32}">${lines}${ticks.join("")}</svg>`);
  await sharp({ create: { width: W, height: H + top + 32, channels: 3, background: "#101218" } })
    .composite([{ input: wave, left: 0, top }, { input: svg, left: 0, top: 0 }]).png().toFile(out);
  return { path: out, width: W, height: H + top + 32, start_ms: s, end_ms: e, has_audio: inputs.length > 0, markers };
}

export { videoSourceMs, readProject, type Shot };
