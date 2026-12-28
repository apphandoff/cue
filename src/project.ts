import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {checkAbort,fail,type SourceSpan} from "./errors.js";
import {hash,atomic,stable,readJSON,writeJSON,fileDigest} from "./io.js";
import {cmp,literal,rat,type Rat,type Range} from "./clock.js";
import {identifier,type Address,type Definition,type Fields,type Expr} from "./language.js";
import {loadFont,resolveFont,type FontDescriptor,type FontRef,type PartKind} from "./ink/index.js";
import {parseColor} from "./color.js";
import {importMedia,indexPath,type AssetInput,type MediaAsset,type Pair} from "./media/index.js";
import type {TimedToken} from "./sound/index.js";
import type {Kind} from "./catalog.js";

export interface Format {
  size:Pair;fps:Pair;range:Range;audioHz:48000;primaries:"bt709";transfer:"bt709";seed:number;background:string;
}
export interface FormatInput {
  size?:Pair;fps?:Pair;range?:[string|Rat,string|Rat];audioHz?:number;primaries?:string;transfer?:string;
  seed?:number;background?:string;
}
export type Descriptor=AssetInput&FontDescriptor&{kind?:"font"|"video"|"image"|"audio";tokens?:TimedToken[];transcript?:string};
export interface Origin {author:"agent"|"tool"|"inline";span?:SourceSpan;instance?:string;version?:string;localID?:string;slot?:string;owner?:string}
export interface Slot {key:string;ref:string}
export interface Node {
  id:string;kind:Kind;op:string;order:number;p:Fields;origin:Origin;slots?:Slot[];
  memberOp?:string;locals?:Record<string,string>;shared?:Fields;inline?:string[];
}
export interface Part {id:string;owner:string;kind:PartKind;index:number|[number,number];p:Fields}
export interface Artifact {
  digest:string;blob:string;kind:string;source:string;assetDigest:string;stream:number;domain:Range;
  method:string;fingerprint:string;state:string;basis?:string;dependencies:string[];refPTS?:number;
}
export interface Anchor {
  anchor:[occurrence:string,segment:string,artifact:string,token:string,phase:string];
  query:string;start:number;end:number;peak?:number;strength?:number;
}
export interface Project {
  schema:"cue/1";id:string;rev:number;format:Format;font?:string;
  assets:Record<string,MediaAsset & {tokens?:TimedToken[];transcript?:string}>;fonts:Record<string,FontRef>;
  nodes:Record<string,Node>;parts:Record<string,Part>;tools:Record<string,Definition & {digest:string}>;
  bindings:Record<string,string>;artifacts:Record<string,Artifact>;anchors:Record<string,Anchor>;
  overrides:Record<string,Expr>;nextOrder:number;nextPart:number;
}
export interface Receipt {
  base:number|null;op:string;changed:Address[];cue?:string;patch?:unknown;fromRev?:number;time?:string;
  affected?:{nodes:string[];ranges:Range[]};
}
interface Pointer {schema:string;rev:number;blob:string;receipt:Receipt;previous?:string}
export function newProject(input:FormatInput={},font?:string):Project{
  const size=input.size??[1080,1920],rate=input.fps??[30,1];
  if(!Array.isArray(size)||size.length!==2||size.some(n=>!Number.isInteger(n)||n<=0||n>16384))
    fail("format_size","Use a positive integer design size.",{observed:size});
  if(!Array.isArray(rate)||rate.length!==2||rate.some(n=>!Number.isSafeInteger(n)||n<=0)||rate[0]/rate[1]>240)
    fail("format_fps","Use an integer frame-rate rational from zero to 240 fps.",{observed:rate});
  const fps=rat(...rate) as Pair;
  if(input.range&&(!Array.isArray(input.range)||input.range.length!==2))fail("format_range","Expected start and end.");
  const range:Range=[literal(input.range?.[0]??"0s",fps),literal(input.range?.[1]??"10s",fps)];
  if(cmp(range[0],range[1])>=0)fail("format_range","Project range must have positive duration.",{observed:range});
  if((input.audioHz??48000)!==48000||(input.primaries??"bt709")!=="bt709"||(input.transfer??"bt709")!=="bt709")
    fail("profile_unavailable","This release delivers 48 kHz, BT.709 SDR.",{observed:input},3);
  const background=input.background??"#000000",seed=input.seed??0;
  if(!Number.isSafeInteger(seed))fail("invalid_seed","Use a safe integer project seed.");
  try{if(parseColor(background)[3]!==1)throw Error()}catch{fail("background","Use an opaque background color.",{observed:background})}
  return {schema:"cue/1",id:randomUUID(),rev:0,format:{size,fps,range,audioHz:48000,primaries:"bt709",transfer:"bt709",background,seed},
    font,nodes:{},assets:{},fonts:{},bindings:{},parts:{},tools:{},artifacts:{},anchors:{},overrides:{},nextOrder:0,nextPart:0};
}

export async function register(dir:string,p:Project,inputs:Record<string,Descriptor>,root:string,signal?:AbortSignal){
  const changed:Address[]=[];
  for(const [name,d] of Object.entries(inputs)){
    checkAbort(signal);identifier(name);
    if(!d||typeof d!=="object"||(!d.path&&!d.fontPackage))fail("asset_path","Register a file path or a pinned font package.",{node:name});
    const file=d.path&&path.resolve(root,d.path);
    const old=p.assets[name]??p.fonts[name];
    if(old){
      if(file&&await fileDigest(file,signal)===old.digest){
        if(old.path!==file){
          if(fs.existsSync(old.path))fail("alias_exists","An imported alias is immutable. Use a different name.",{node:name});
          old.path=file;changed.push([name,null,"path"]);
        }
        continue;
      }
      fail("alias_exists","An imported alias cannot be rebound to different bytes.",{node:name,repair:"Use a new alias or relink the missing file by matching digest."});
    }
    if(d.fontPackage||d.kind==="font"||file&&/\.(woff2?|otf|tt[fc])$/i.test(file)){
      const {path:locator,fontPackage,style,weight,variations,subset,face,fallback}=d;
      p.fonts[name]=await resolveFont({path:locator,fontPackage,style,weight,variations,subset,face,fallback},root);
    }else{
      if(!file)fail("asset_path","Missing input file.",{node:name});
      const media=await importMedia(dir,name,file,d,signal);
      if(d.kind&&media.kind!==d.kind)fail("asset_kind","Wrong input kind.",{node:name,required:d.kind,observed:media.kind});
      p.assets[name]={...media,tokens:d.tokens,transcript:d.transcript};
    }
    changed.push([name,null]);
  }
  if(p.font&&!Object.hasOwn(p.fonts,p.font))fail("font_missing","The project font must name a registered face.",{node:p.font});
  for(const font of Object.values(p.fonts))for(const id of font.fallback??[])
    if(!Object.hasOwn(p.fonts,id))fail("font_missing","Unknown fallback font.",{node:id});
  return changed;
}
export async function verifyAssets(p:Project,signal?:AbortSignal,only?:Set<string>){
  for(const [id,a] of Object.entries({...p.assets,...p.fonts})){
    if(only&&!only.has(id))continue;
    checkAbort(signal);
    const found=await fileDigest(a.path,signal);
    if(found!==a.digest)fail("asset_changed","The registered bytes changed.",{node:id,required:a.digest,observed:found,
      repair:"Restore the original file or register the changed bytes under a new alias."},3);
    if(p.fonts[id])await loadFont(p.fonts[id]);
  }
}
export function writeBlob(dir:string,data:unknown){
  const digest=hash(data),dest=indexPath(dir,digest);
  if(!fs.existsSync(dest))writeJSON(dest,data);
  return digest;
}
export function readBlob<T>(dir:string,digest:string):T {
  if(!/^[0-9a-f]{64}$/.test(digest))fail("invalid_digest","Invalid content digest.",{},4);
  const file=indexPath(dir,digest);
  if(!fs.existsSync(file))fail("blob_missing","Missing pinned content.",{observed:digest,repair:"Restore the matching immutable blob."},3);
  const data=readJSON<T>(file);
  if(hash(data)!==digest)fail("blob_changed","A saved blob failed its content check.",{observed:digest},3);
  return data;
}
function headPath(dir:string){return path.join(dir,"HEAD")}
function pointerPath(dir:string,rev:number){return path.join(dir,"revisions",String(rev)+".json")}
export function head(dir:string):Pointer|undefined{
  return fs.existsSync(headPath(dir))?readJSON<Pointer>(headPath(dir)):undefined;
}
export function readProject(dir:string,revision?:number):Project{
  const current=head(dir);
  if(!current)fail("project_missing","Create a Cue project in this directory first.");
  if(current.schema!=="cue/1")fail("schema_unsupported","Unsupported project version.",{required:"cue/1",observed:current.schema},3);
  const rev=revision??current.rev;
  if(!Number.isSafeInteger(rev)||rev<0||rev>current.rev)fail("revision_missing","Unknown project revision.",{observed:rev,required:{max:current.rev}});
  const ptr=rev===current.rev?current:readJSON<Pointer>(pointerPath(dir,rev));
  const p=readBlob<Project>(dir,ptr.blob);
  if(p.schema!=="cue/1"||p.rev!==rev)fail("revision_invalid","Invalid saved project.",{observed:p.schema,required:"cue/1"},4);
  return p;
}
export function checkBase(dir:string,base:number|null){
  const current=head(dir);
  if(base===null&&current)fail("project_exists","A Cue project already exists here.",{observed:current.rev},5);
  if(base!==null&&(!Number.isSafeInteger(base)||base<0))fail("base_required","Supply an explicit base revision.");
  if(base!==null&&current?.rev!==base)fail("revision_conflict","The supplied base is no longer HEAD.",{
    observed:base,required:current?.rev,repair:"Inspect HEAD and apply the intended change to its revision."},5);
  return current;
}

/** A hard link publishes a fully written PID claim atomically. Never evict a live writer on a timeout. */
async function acquire(dir:string,signal?:AbortSignal){
  const lock=path.join(dir,"writer.lock"),own=path.join(dir,".claim-"+randomUUID());
  fs.writeFileSync(own,String(process.pid),{flag:"wx",flush:true});
  try{
    for(let attempt=0;attempt<500;attempt++){
      checkAbort(signal);
      try{fs.linkSync(own,lock);return ()=>fs.unlinkSync(lock)}
      catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e}
      try{
        const pid=Number(fs.readFileSync(lock,"utf8"));
        if(Number.isSafeInteger(pid)&&pid>0){
          try{process.kill(pid,0)}catch(e){
            if((e as NodeJS.ErrnoException).code==="ESRCH"&&Number(fs.readFileSync(lock,"utf8"))===pid)fs.unlinkSync(lock);
          }
        }
      }catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e}
      await delay(10,undefined,{signal});
    }
    fail("writer_busy","Another writer holds the project.",{repair:"Retry the same base after the writer completes."},5);
  }finally{fs.rmSync(own,{force:true})}
}
export async function publish(dir:string,project:Project,receipt:Receipt,signal?:AbortSignal){
  fs.mkdirSync(dir,{recursive:true});
  const unlock=await acquire(dir,signal);
  try{
    const prior=checkBase(dir,receipt.base);
    checkAbort(signal);
    if(prior&&receipt.op!=="restore"&&hash(project)===prior.blob)return prior.rev;
    project.rev=(prior?.rev??-1)+1;
    const blob=writeBlob(dir,project);
    const pointer:Pointer={schema:"cue/1",rev:project.rev,blob,receipt:{...receipt,time:new Date().toISOString()},previous:prior?.blob};
    const bytes=stable(pointer)+"\n";
    atomic(pointerPath(dir,project.rev),bytes);
    checkAbort(signal);
    atomic(headPath(dir),bytes);
    return project.rev;
  }finally{unlock()}
}
