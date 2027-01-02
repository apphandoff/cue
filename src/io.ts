import {createHash, randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {fail} from "./errors.js";
import {fileStamp} from "./file-identity.js";

export function stable(value:unknown):string {
  return JSON.stringify(value,(_,x)=>{
    if(typeof x==="number"&&!Number.isFinite(x)) fail("nonfinite","A value was not finite.");
    if(!x||typeof x!=="object"||Array.isArray(x)||ArrayBuffer.isView(x))return x;
    return Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]]));
  });
}
export function sha(data:string|ArrayBufferView) {
  return createHash("sha256").update(typeof data==="string"?data:new Uint8Array(data.buffer,data.byteOffset,data.byteLength)).digest("hex");
}
export function hash(x:unknown){return sha(stable(x))}
const stamps=new Map<string,{stamp:string,digest:string}>();
export async function fileDigest(file:string,signal?:AbortSignal):Promise<string> {
  const stamp=fileStamp(file);
  if(!stamp)fail("asset_missing","Cannot find the registered file.",{observed:file,repair:"Relink the alias to a readable copy with identical bytes."},3);
  const cached=stamps.get(file);
  if(cached?.stamp===stamp)return cached.digest;
  const h=createHash("sha256");
  for await(const buf of fs.createReadStream(file,{signal,highWaterMark:1024*1024}))h.update(buf);
  if(fileStamp(file)!==stamp)fail("asset_changed","File changed during import.",{observed:file},3);
  const digest=h.digest("hex");
  if(stamps.size>512)stamps.delete(stamps.keys().next().value!);
  stamps.set(file,{digest,stamp});
  return digest;
}
export const temporary=(file:string)=>path.join(path.dirname(file),"."+path.basename(file)+"."+randomUUID()+".part"+path.extname(file));
export function atomic(file:string,data:string|Uint8Array,flush=true){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp=temporary(file);
  try {
    fs.writeFileSync(temp,data,{flag:"wx",flush});
    fs.renameSync(temp,file);
  }finally{fs.rmSync(temp,{force:true})}
}
export function writeJSON(file:string,data:unknown){atomic(file,stable(data)+"\n")}
export function readJSON<T>(file:string):T {return JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,"")) as T}
