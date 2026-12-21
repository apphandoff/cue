import fs from "node:fs";
import {fileStamp as stamp} from "./file-identity.js";
import {createHash} from "node:crypto";
import {MatteQueue} from "./media/matte.js";
import {sampleKey} from "./media/coverage.js";
import {projectFile} from "./store.js";
import {cameraAt, poseAt,videoSourceAt,shotOffsets} from "./math.js";
import {timeline} from "./renderer/world.js";
import {viewMatrix} from "./optics.js";
import {splicePoints} from "./renderer/splice.js";
import * as M from "./renderer/mat.js";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { allShots, walkItems, type Project, type Item } from "./schema.js";
import { assetPath, cueDir, ensureDir, readProject } from "./store.js";
import { validateProject } from "./ops-core.js";
import { checkTokens, evaluateProject } from "./tokens.js";
import { probe, run, type MediaInfo } from "./media/ffprobe.js";
import { BUNDLED_FONTS, bundledFontFaceCss } from "./renderer/scene.js";

type Entry = {stamp:string;error?:string;info?:MediaInfo;coverage?:number[]};
type Registry = Record<string,Entry>;
const indexPath = (root:string) => cueDir(root,"cache","media-index.json");
function load(root:string): Registry {
  try { return JSON.parse(fs.readFileSync(indexPath(root),"utf8")); } catch { return {}; }
}

function inventory(p:Project) {
  const files = new Map<string,boolean>();
  const fonts = new Set<string>();
  const all = (obj:unknown) => {
    if (!obj || typeof obj !== "object") return;
    const r = obj as Record<string,unknown>;
    for (const [k,v] of Object.entries(r)) {
      if (typeof v === "string") {
        if (["src","rendered_src","font_url","look_lut","custom_cube_lut","texture_image","clean_plate_fill"].includes(k) && !v.startsWith("data:"))
          files.set(v,files.get(v) ?? false);
        if (["font","family","font_family"].includes(k) && !r.font_url) fonts.add(p.brand?.fonts[v] ?? v);
      } else all(v);
    }
  };
  all(p.shots); all(p.comps); all(p.sounds); all(p.components);
  for (const {shot} of allShots(p)) {
    const byId = new Map<string,Item>();
    walkItems(shot.items,it => { byId.set(it.id,it); });
    for (const item of byId.values()) {
      const src = item.matte && byId.get(item.matte.source_id);
      if (src && (src.type==="image" || src.type==="video") && item.matte?.mode.startsWith("luma")) files.set(src.src,true);
    }
  }
  return {files,fonts};
}

async function inspect(file:string, matte:boolean, stamp:string):Promise<Entry> {
  if (!stamp) return {stamp,error:"file missing"};
  try {
    if (/\.cube$/i.test(file)) {
      const body = fs.readFileSync(file,"utf8");
      const size = Number(/LUT_3D_SIZE\s+(\d+)/.exec(body)?.[1]);
      const lines = body.split(/\r?\n/).filter(l=>/^\s*[+-]?[.\d]/.test(l));
      if (!(size>=2) || lines.length!==size**3 || lines.some(l=>l.trim().split(/\s+/).slice(0,3).filter(n=>Number.isFinite(Number(n))).length!==3))
        throw new Error("invalid 3D LUT");
      return {stamp};
    }
    const info = await probe(file);
    if (info.kind === "other") throw new Error("unrecognized media");
    if (info.kind === "font") {
      const bytes = fs.readFileSync(file);
      if (bytes.length<64 || !["wOF2","wOFF","OTTO","true"].includes(bytes.toString("ascii",0,4)) && bytes.readUInt32BE()!==65536) throw new Error("invalid font");
      return {stamp,info};
    }
    const coverage:number[] = [];
    for (const fraction of matte && info.duration_ms>120 ? [0.1,0.5,0.9] : [0]) {
      const audio = info.kind === "audio";
      const {stdout} = await run("ffmpeg",["-v","error","-xerror","-threads","2",...(fraction?["-ss",String(info.duration_ms*fraction/1000)]:[]),"-i",file,
        ...(audio?["-t","0.05","-vn","-f","s16le"]:["-an","-frames:v","1","-vf","scale=96:54:flags=area,format=gray","-f","rawvideo"]),"-"]);
      if (!stdout.length) throw new Error("no decodable samples");
      if (matte) coverage.push(stdout.reduce((s,v)=>s+v,0)/(255*stdout.length));
    }
    return {stamp,info,...(matte?{coverage}:{})};
  } catch(e) {return {stamp,error:(e as Error).message};}
}

// Decode on first ingest. A changed file invalidates its whole entry, including
// matte samples. Cache persists across CLI processes. No subprocess for warm checks.
async function inspectFiles(root:string,files:Map<string,boolean>) {
  const index = load(root);
  const queue = [...files].map(([src,matte]) => ({file:assetPath(root,src),matte}));
  let dirty = false;
  async function worker() {
    while (queue.length) {
      const {file,matte} = queue.shift()!;
      const s = stamp(file);
      const prev = index[file];
      if (prev && prev.stamp === s && (!matte || prev.coverage || prev.error)) continue;
      index[file] = await inspect(file,matte,s);
      dirty = true;
    }
  }
  await Promise.all([worker(),worker()]);
  if (dirty) {
    const f = indexPath(root);
    ensureDir(path.dirname(f));
    const tmp = f+"."+process.pid+".tmp";
    fs.writeFileSync(tmp,JSON.stringify(index)); fs.renameSync(tmp,f);
  }
  return index;
}

let installed: Set<string> | undefined;
function knownFont(family:string) {
  const name = family.split(",")[0].toLowerCase().replace(/['"]/g,"").trim();
  if (["sans-serif","serif","monospace","system-ui","cursive","fantasy"].includes(name)) return true;
  if (BUNDLED_FONTS.some(f=>f.toLowerCase()===name)) return true;
  if (!installed) {
    installed = new Set();
    try {
      const win = process.platform==="win32";
      const raw = win ? execFileSync("reg",["query","HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts"],{windowsHide:true,encoding:"utf8"}) :
        execFileSync("fc-list",[":","family"],{encoding:"utf8"});
      for (const row of raw.split(/\r?\n/)) {
        const s = row.trim().toLowerCase().split(/\s+reg_sz/)[0].replace(/\s+\(.*\)$/,"");
        for (const n of s.split(/,| & /)) installed.add(n.trim());
      }
    } catch { /* explicit font URLs remain available on systems without a font database */ }
  }
  return installed.has(name);
}

type Issue={check:string;id:string;message:string};
interface CheckIndex {digest:string;issues:Issue[];files:[string,string][]}
// Undo, redo and checkpoint restores must be just as fast as the most recent edit.
const checkPath=(root:string,hash:string)=>cueDir(root,"cache","preflight",hash+".json");
const digest=(root:string)=>createHash("sha256").update("preflight-world").update(fs.readFileSync(projectFile(root))).digest("hex");

// Ingest computes the structural checks against immutable, token-resolved JSON.
// Other processes can reuse them only while project bytes and dependency identities agree.
export async function indexMedia(root:string,raw:Project,hash=digest(root)){
  const issues:Issue[]=[];
  const dependencies=new Map<string,string>();
  const issue = (check:string,id:string,message:string) => issues.push({check,id,message});
  try {
    checkTokens(raw.tokens);
    const p = evaluateProject(raw);
    for (const message of validateProject(p)) issue("bounds_and_trim_check","project",message);
    if (p.space?.unbound.length) issue("bounds_and_trim_check","space","unbound slots "+p.space.unbound.join(", "));
    splicePoints(p);
    const {files,fonts} = inventory(p);
    const css=bundledFontFaceCss(f=>f);
    for(const family of fonts) {
      const name=family.split(",")[0].replace(/['"]/g,"").trim().toLowerCase();
      if(!BUNDLED_FONTS.some(n=>n.toLowerCase()===name))continue;
      const faces=[...css.matchAll(/font-family:"([^"]+)";src:url\("([^"]+)"\)/g)].filter(m=>m[1].toLowerCase()===name);
      if(!faces.length)issue("media_and_font_check",name,"bundled font missing");
      for(const face of faces)files.set(face[2],false);
    }
    const cuts:Extract<Item,{type:"image"|"video"}>[]=[];
    for(const {shot} of allShots(p))walkItems(shot.items,it=>{
      if((it.type==="video"||it.type==="image")&&it.cutout&&!it.hidden&&!it.cutout.echo_index)cuts.push(it);
    });
    for(const it of cuts){
      const c=it.cutout!,file=assetPath(root,it.src);
      if(!stamp(file))continue;
      try{
        if(it.type==="video"&&(c.mode==="person"||c.mode==="object")){
          const queue=new MatteQueue();
          for(const u of [.1,.5,.9]){
            const ms=c.time_range?(c.time_range[0]+u*(c.time_range[1]-c.time_range[0]))*1000:
              videoSourceAt(it,it.start_ms+u*(it.end_ms-it.start_ms)).src_ms;
            queue.request(it,ms);
          }
          const masks=await queue.prepare(root,src=>assetPath(root,src));
          const values=[...masks.values()].map(p=>p.coverage);
          if(values.every(n=>n<.0001)||values.every(n=>n>.9999))
            issue("matte_coverage_check",it.id,"degenerate segmentation coverage");
        }else{
          const coverage=await sampleKey(root,file,stamp(file),it);
          if(coverage.every(n=>n<.0001)||coverage.every(n=>n>.9999))issue("matte_coverage_check",it.id,"key is entirely "+(coverage[0]<.5?"empty":"opaque"));
        }
      }catch(e){issue("matte_coverage_check",it.id,(e as Error).message);}
    }
    const index=await inspectFiles(root,files);
    const entry = (src:string)=>index[assetPath(root,src)];
    for (const [src,matte] of files) {
      const e=entry(src);
      dependencies.set(assetPath(root,src),e?.stamp??"");
      if (e?.error || !e) issue("media_and_font_check",src,e?.error ?? "file missing");
      if (matte && e?.coverage && (e.coverage.every(c=>c<=0.0001)||e.coverage.every(c=>c>=0.9999)))
        issue("matte_coverage_check",src,"matte is entirely " + (e.coverage[0]<0.5?"empty":"opaque"));
    }
    for (const f of fonts) if (!knownFont(f)) issue("media_and_font_check",f,"unknown font family");
    const trim = (id:string,src:string,a:number,b?:number) => {
      const d = entry(src)?.info?.duration_ms;
      if ((b!==undefined && a>=b) || (d && (a>=d || (b??0)>d))) issue("bounds_and_trim_check",id,"invalid source trim "+a+".."+(b??"end")+" of "+d+" ms");
    };
    const clock=timeline(p),starts=new Map(shotOffsets(p).map(s=>[s.id,s.start_ms]));
    for (const {shot,comp} of allShots(p)) {
      const {width,height} = comp ?? p.stage;
      const origins = new Map<Item,{matrix:M.M4;dynamic:boolean}>();
      const ctx={presets:p.easing_presets};
      const start=starts.get(shot.id)??0;
      const cam=comp?cameraAt(shot,0,comp,ctx):clock.camera(shot,0,start,ctx);
      const lens=viewMatrix(cam,width,height);
      const moving=(!comp&&((clock.lens?.length??0)>1||!!p.world?.aim))||shot.camera.moves.length>0||shot.camera.cuts.length>0||
        Object.keys(shot.camera.optics??{}).some(k=>k!=="overscan_clamp"&&k!=="log_zoom"&&k!=="camera_motion_blur");
      walkItems(shot.items,(it,parent)=>{
        if (it.type === "video") for (const pc of it.pieces) trim(it.id,it.src,pc.src_in_ms,pc.src_out_ms);
        const base = parent && origins.get(parent);
        const pinned=it.pinned||it.layer_depth_z===0;
        const root=!comp&&!parent?clock.roots.get(it.id):undefined,track=root?.track;
        const dynamic = !!(track?.birth||track?.release||track?.carry||track?.drift||track?.receive||
          (track?.attach&&!Array.isArray(track.attach))||clock.stacks.has(it.id)||(track?.path?.length??0)>1||base?.dynamic || (!pinned&&moving) || it.motions?.length || it.moves?.some(m=>["x","y","position","scale","rotation_deg"].includes(m.prop)) || it.hidden || it.opacity===0 || it.entrance || it.exit);
        if(dynamic){origins.set(it,{matrix:M.ident(),dynamic});return;}
        const pose=root?clock.pose(it,it.start_ms,root.first,cam,ctx):poseAt(it,it.start_ms,ctx);
        const w=pose.w??0,h=pose.h??0;
        const matrix=M.mul(base?.matrix??(pinned?M.ident():lens),M.localMatrix(pose,w,h));
        origins.set(it,{matrix,dynamic});
        const xy=[[0,0],[w,0],[w,h],[0,h]].map(([x,y])=>M.project(matrix,x,y));
        if (xy.every(([x])=>x>=width)||xy.every(([,y])=>y>=height)||(w&&xy.every(([x])=>x<=0))||(h&&xy.every(([,y])=>y<=0)))
          issue("canvas_clip_check",it.id,"layer entirely outside canvas");
      });
    }
    for (const s of p.sounds) trim(s.id,s.src,s.trim_start_ms??0,s.trim_end_ms);
  } catch (e) {
    issue("bounds_and_trim_check","project",(e as Error).message);
    return issues;
  }
  const dst=checkPath(root,hash);
  ensureDir(path.dirname(dst));
  const record:CheckIndex={digest:hash,issues,files:[...dependencies]};
  const tmp=dst+"."+process.pid+".tmp";
  fs.writeFileSync(tmp,JSON.stringify(record));fs.renameSync(tmp,dst);
  return issues;
}

export async function preflight(root:string) {
  const start=performance.now();
  let issues:Issue[],reused=false;
  try {
    const hash=digest(root);
    let prev:CheckIndex|undefined;
    try{prev=JSON.parse(fs.readFileSync(checkPath(root,hash),"utf8"));}catch{/* first ingest */}
    if(prev?.digest===hash&&prev.files.every(([file,id])=>stamp(file)===id)){
      issues=prev.issues;reused=true;
    }else issues=await indexMedia(root,readProject(root),hash);
  }catch(e){issues=[{check:"bounds_and_trim_check",id:"project",message:(e as Error).message}];}
  return {ok:!issues.length,issues,reused,elapsed_ms:Math.round((performance.now()-start)*1000)/1000};
}
