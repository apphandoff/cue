// cue v0.2 — project.json I/O (auto-migrates v0.1) + .cue/history/ undo snapshots.
import fs from "node:fs";
import path from "node:path";
import { ProjectSchema, formatZodError, migrateProject, type Project } from "./schema.js";

export const PROJECT_FILE = "project.json";

/** Resolve the project root: explicit path (dir or project.json) → CUE_PROJECT env → cwd. */
export function projectRoot(p?: string): string {
  const raw = p ?? process.env.CUE_PROJECT ?? process.cwd();
  const abs = path.resolve(raw);
  return abs.endsWith(".json") ? path.dirname(abs) : abs;
}

export const projectFile = (root: string) => path.join(root, PROJECT_FILE);
export const cueDir = (root: string, ...sub: string[]) => path.join(root, ".cue", ...sub);
export const historyDir = (root: string) => cueDir(root, "history");

export function ensureDir(d: string): string {
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function parseProject(data: unknown): Project {
  const r = ProjectSchema.safeParse(migrateProject(data));
  if (!r.success) throw new Error(`invalid project: ${formatZodError(r.error)}`);
  return r.data;
}

export function readProject(root: string): Project {
  const f = projectFile(root);
  if (!fs.existsSync(f)) throw new Error(`no project.json at ${root} (run project_init first)`);
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(f, "utf8"));
  } catch (e) {
    throw new Error(`project.json is not valid JSON: ${(e as Error).message}`);
  }
  return parseProject(data);
}

/** Atomic write (tmp + rename) so a crash never leaves a half-written project. */
export function writeProject(root: string, project: Project): void {
  const f = projectFile(root);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(project, null, 2) + "\n");
  fs.renameSync(tmp, f);
}

let seq = 0;
/** Snapshot the CURRENT on-disk project.json into .cue/history/ before it is overwritten. */
export function snapshot(root: string, label = "edit"): string | null {
  const f = projectFile(root);
  if (!fs.existsSync(f)) return null;
  const dir = ensureDir(historyDir(root));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const name = `${stamp}_${String(process.pid).padStart(6, "0")}_${String(seq++).padStart(4, "0")}_${label.replace(/[^a-z0-9_-]/gi, "")}.json`;
  const dest = path.join(dir, name);
  fs.copyFileSync(f, dest);
  return dest;
}

export function listHistory(root: string): string[] {
  const dir = historyDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort().map((n) => path.join(dir, n));
}

/** Restore the snapshot `steps` back; consumed snapshots are removed so repeated undo walks further back. */
export function undo(root: string, steps = 1): { restored_from: string; remaining: number; project: Project } {
  if (!Number.isInteger(steps) || steps < 1) throw new Error("steps must be an integer >= 1");
  const hist = listHistory(root);
  if (hist.length < steps) throw new Error(`cannot undo ${steps} step(s): only ${hist.length} snapshot(s) in .cue/history/`);
  const target = hist[hist.length - steps];
  const project = parseProject(JSON.parse(fs.readFileSync(target, "utf8")));
  writeProject(root, project);
  for (const f of hist.slice(hist.length - steps)) fs.rmSync(f);
  return { restored_from: target, remaining: hist.length - steps, project };
}

/** Resolve a project-relative asset path (absolute paths and http(s) URLs pass through). */
export function assetPath(root: string, src: string): string {
  if (/^https?:\/\//.test(src) || path.isAbsolute(src)) return src;
  return path.join(root, src);
}
