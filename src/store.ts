// cue v0.2 — project.json I/O (auto-migrates v0.1) + .cue/history/ undo snapshots.
import fs from "node:fs";
import path from "node:path";
import { ProjectSchema, formatZodError, migrateProject, type Project } from "./schema.js";
import { palette, parseStyled } from "./tokens.js";
import { rippleAnchors } from "./anchors.js";
import { z } from "zod";
import { safeName } from "./recipe.js";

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
  try {
    const raw = migrateProject(data) as Project;
    const p = parseStyled(ProjectSchema, raw, palette(raw?.tokens));
    rippleAnchors(p);
    return p;
  } catch (e) {
    throw new Error("invalid project: " + (e instanceof z.ZodError ? formatZodError(e) : (e as Error).message));
  }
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
  const log = journal(root);
  log.stamp = identity(f); log.body = JSON.stringify(project);
}

let seq = 0;
/** Snapshot the CURRENT on-disk project.json into .cue/history/ before it is overwritten. */
export function snapshot(root: string, label = "edit"): string | null {
  const f = projectFile(root);
  if (!fs.existsSync(f)) return null;
  const redoDir = cueDir(root,"redo");
  if (fs.existsSync(redoDir)) for (const file of fs.readdirSync(redoDir)) if (file.endsWith(".json")) fs.unlinkSync(path.join(redoDir,file));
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

function historyStep(root: string, steps: number, back: boolean) {
  if (!Number.isInteger(steps) || steps < 1) throw new Error("steps must be an integer >= 1");
  const redoDir = ensureDir(cueDir(root, "redo"));
  const hist = back ? listHistory(root) : fs.readdirSync(redoDir).filter(f=>f.endsWith(".json")).sort().map(f=>path.join(redoDir,f));
  if (hist.length < steps) throw new Error(`cannot ${back?"undo":"redo"} ${steps} step(s): only ${hist.length} snapshot(s)`);
  const target = hist[hist.length - steps];
  const project = parseProject(JSON.parse(fs.readFileSync(target, "utf8")));
  const dir = back ? redoDir : ensureDir(historyDir(root));
  for (let i=0; i<steps; i++) {
    const file = i === 0 ? projectFile(root) : hist[hist.length-i];
    const name = new Date().toISOString().replace(/[:.]/g,"-")+"_"+String(process.pid).padStart(6,"0")+"_"+String(seq++).padStart(4,"0")+"_history.json";
    fs.copyFileSync(file,path.join(dir,name));
  }
  writeProject(root, project);
  for (const f of hist.slice(hist.length - steps)) fs.rmSync(f);
  return { restored_from: target, remaining: hist.length - steps, project };
}

export const undo = (root:string,steps=1) => historyStep(root,steps,true);
export const redo = (root:string,steps=1) => historyStep(root,steps,false);

function checkpointFile(root:string,name:string) {
  return cueDir(root,"checkpoints",safeName.parse(name)+".json");
}
type Journal = {fd:number;stamp:string;body:string;waiting:Map<string,string>};
const journals = new Map<string,Journal>();
function identity(file:string) {
  const s = fs.statSync(file);
  return [s.ino,s.mtimeMs,s.size].join("/");
}
// One synchronous append is the commit point. Materialize human-readable
// JSON files at the end of the turn. An interrupted flush is replayed on open.
function journal(root:string) {
  let j=journals.get(root);
  if (j) return j;
  const dir=ensureDir(cueDir(root,"checkpoints"));
  const file=path.join(dir,"pending.ndjson");
  if (journals.size >= 8) flushCheckpoints();
  const fd=fs.openSync(file,fs.constants.O_CREAT|fs.constants.O_RDWR);
  j={fd,stamp:"",body:"",waiting:new Map()};
  for (const row of fs.readFileSync(fd,"utf8").split("\n")) {
    if (!row) continue;
    const at=row.indexOf("\t");
    if (at<0) throw new Error("corrupt checkpoint journal");
    j.waiting.set(checkpointFile(root,row.slice(0,at)),row.slice(at+1));
  }
  journals.set(root,j);
  return j;
}
export function flushCheckpoints() {
  for (const [root,j] of journals) {
    try {
      if (j.waiting.size && fs.existsSync(root)) {
        for (const [file,body] of j.waiting) {
          const tmp=file+"."+process.pid+".tmp";
          fs.writeFileSync(tmp,body+"\n");
          fs.renameSync(tmp,file);
        }
        fs.ftruncateSync(j.fd);
      }
    } finally {
      fs.closeSync(j.fd);
      journals.delete(root);
    }
  }
}
process.once("beforeExit",flushCheckpoints);
export function saveCheckpoint(root:string,name:string) {
  const src = projectFile(root), dest = checkpointFile(root,name);
  const stamp=identity(src), j=journal(root);
  if (stamp!==j.stamp) {
    j.body=JSON.stringify(JSON.parse(fs.readFileSync(src,"utf8"))); j.stamp=stamp;
  }
  const bytes=Buffer.from(name+"\t"+j.body+"\n");
  for (let i=0;i<bytes.length;) i+=fs.writeSync(j.fd,bytes,i,bytes.length-i);
  j.waiting.set(dest,j.body);
  if (j.waiting.size===1) setImmediate(flushCheckpoints);
  return {name,path:dest};
}
export function readCheckpoint(root:string,name:string) {
  const dest = checkpointFile(root,name);
  const j=journal(root);
  const p=parseProject(JSON.parse(j.waiting.get(dest) ?? fs.readFileSync(dest,"utf8")));
  setImmediate(flushCheckpoints);
  return p;
}
export function revertCheckpoint(root:string,name:string) {
  const p = readCheckpoint(root,name);
  snapshot(root,"revert");
  writeProject(root,p);
  return {name,project:p};
}
export function diffCheckpoints(root:string,from:string,to:string) {
  const changes: {path:string;before:unknown;after:unknown;kind:string}[] = [];
  const rec = (v:unknown): v is Record<string,unknown> => !!v && typeof v==="object";
  function compare(a:unknown,b:unknown,key:string) {
    if (Object.is(a,b)) return;
    if (Array.isArray(a) && Array.isArray(b) && [...a,...b].every(x=>rec(x) && typeof x.id==="string")) {
      const ids = (list:{id:string}[])=>list.map(x=>x.id);
      const map = (list:{id:string}[])=>Object.fromEntries(list.map(x=>[x.id,x]));
      if (ids(a).join() !== ids(b).join()) changes.push({kind:"order",path:key,before:ids(a),after:ids(b)});
      compare(map(a),map(b),key); return;
    }
    if (rec(a) && rec(b)) {
      for (const k of new Set([...Object.keys(a),...Object.keys(b)])) compare(a[k],b[k],key?key+"."+k:k);
    } else changes.push({kind:key.startsWith("tokens.")?"token":rec(a)||rec(b)?"layer":"dial",path:key,before:a??null,after:b??null});
  }
  compare(readCheckpoint(root,from),readCheckpoint(root,to),"");
  return {from,to,changes};
}

/** Resolve a project-relative asset path (absolute paths and http(s) URLs pass through). */
export function assetPath(root: string, src: string): string {
  if (/^https?:\/\//.test(src) || path.isAbsolute(src)) return src;
  return path.join(root, src);
}
