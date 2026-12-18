// Keep only the software-decoded samples the compositor actually used.
// One lossless stream per request, including alpha. No proxy pass, no stills.
import {spawn} from "node:child_process";
import {randomUUID,createHash} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {ServerResponse} from "node:http";
import {pipeline} from "node:stream/promises";
import zlib from "node:zlib";
import {fileStamp} from "../file-identity.js";

export interface SourceRange {
  args:string[];
  bytes:number;
  cache?:string;
}

const MB=1024*1024;
// Different workers can request overlapping trims. Reserve space for streams
// still compressing and never evict a stream with an active consumer.
const writing=new Map<string,number>();
const readers=new Map<string,number>();
function canStore(file:string,bytes:number){
  if(!zlib.createZstdCompress||bytes>768*MB||writing.has(file)||readers.has(file))return false;
  try{
    const dir=path.dirname(file);
    fs.mkdirSync(dir,{recursive:true});
    const {bavail,bsize}=fs.statfsSync(dir);
    const reserved=[...writing].reduce((n,[p,len])=>n+(path.dirname(p)===dir?len:0),0);
    if(bavail*bsize<bytes+reserved+2048*MB)return false;
    const existing=fs.readdirSync(dir).filter(n=>/^[a-f0-9]{64}\.zst$/.test(n))
      .map(n=>({n,st:fs.statSync(path.join(dir,n))}));
    let size=existing.reduce((sum,f)=>sum+f.st.size,reserved);
    if(size+bytes>1536*MB){
      for(const {n,st} of existing.sort((a,b)=>a.st.mtimeMs-b.st.mtimeMs)){
        if(size+bytes<=1536*MB)break;
        const target=path.join(dir,n);
        if(readers.has(target)||writing.has(target))continue;
        fs.unlinkSync(target);
        fs.rmSync(target+".stamp",{force:true});
        size-=st.size;
      }
    }
    if(size+bytes>1536*MB)return false;
    writing.set(file,bytes);
    return true;
  }catch{return false;}
}

export function sourceRange(dir:string,id:string,args:string[],bytes:number):SourceRange{
  const key=createHash("sha256").update(JSON.stringify([id,args,bytes])).digest("hex");
  const cache=path.join(dir,key+".zst");
  return {args,bytes,cache};
}

function reusable(cache:string){
  try{
    const stamp=fileStamp(cache);
    return !!stamp&&stamp===fs.readFileSync(cache+".stamp","utf8");
  }catch{return false;}
}

/** Fetch only exact samples without a WebCodecs path. This runs while the
 * browser starts and compiles programs. The lookahead is capped in raw bytes,
 * so longer films continue using the streaming path rather than churning disk. */
export async function prepareRanges(ranges:SourceRange[]){
  const start=performance.now();
  const unique=new Map(ranges.map(r=>[r.cache,r]));
  let remaining=1536*MB,cached=0,decoded=0;
  const queue:SourceRange[]=[];
  for(const [file,r] of unique){
    if(!file||!zlib.createZstdCompress)continue;
    if(reusable(file)){cached++;continue;}
    if(r.bytes>remaining||r.bytes>768*MB)continue;
    remaining-=r.bytes;
    queue.push(r);
  }
  async function consume(){
    for(let r=queue.shift();r;r=queue.shift()){
      if(await decodeRange(r))decoded++;
    }
  }
  await Promise.all([consume(),consume()]);
  return {cached,decoded,streamed:unique.size-cached-decoded,prepare_ms:Math.round(performance.now()-start)};
}

export function serveRange(res:ServerResponse,job:SourceRange){
  const {bytes,cache}=job;
  const headers={"content-type":"application/octet-stream","cache-control":"no-store"};
  if(cache&&zlib.createZstdDecompress&&reusable(cache)){
    // A torn write, truncation or external replacement must miss *before*
    // sending headers, even if Chromium handles Zstd itself.
    try{
        const fd=fs.openSync(cache,"r");
        const passthrough=res.req.headers["accept-encoding"]?.split(",").some(s=>s.trim()==="zstd");
        readers.set(cache,(readers.get(cache)??0)+1);
        const input=fs.createReadStream(cache,{fd,highWaterMark:512*1024});
        res.writeHead(200,passthrough?{...headers,"content-encoding":"zstd","content-length":fs.fstatSync(fd).size}:
          {...headers,"content-length":bytes});
        const transfer=passthrough?pipeline(input,res):pipeline(input,zlib.createZstdDecompress({chunkSize:256*1024}),res);
        void transfer.catch(e=>{
          if(e.code!=="ERR_STREAM_PREMATURE_CLOSE")fs.rm(cache+".stamp",{force:true},()=>{});
          res.destroy(e);
        }).finally(()=>{
          const n=readers.get(cache)!-1;
          if(n)readers.set(cache,n);else readers.delete(cache);
        });
        return;
    }catch{ /* A concurrent cache miss can evict the file before open. */ }
  }
  res.writeHead(200,{...headers,"content-length":bytes});
  void decodeRange(job,res).catch(e=>res.destroy(e));
}

async function decodeRange({args,bytes,cache}:SourceRange,res?:ServerResponse){
  const store=cache&&canStore(cache,bytes);
  if(!store&&!res)return false;
  const ff=spawn("ffmpeg",args,{stdio:["ignore","pipe","pipe"],windowsHide:true});
  let err="",received=0;
  ff.stderr.on("data",s=>err=(err+s).slice(-2048));
  ff.stdout.on("data",(data:Buffer)=>{received+=data.byteLength;});
  const done=new Promise<boolean>(resolve=>{
    ff.on("error",e=>{res?.destroy(e);resolve(false);});
    ff.on("close",code=>{
      const valid=code===0&&received===bytes;
      if(res&&!res.destroyed){
        if(valid)res.end();
        else res.destroy(new Error(err||"incomplete source range"));
      }
      resolve(valid);
    });
  });
  if(res){
    res.on("close",()=>{if(received<bytes&&ff.exitCode===null)ff.kill();});
    ff.stdout.pipe(res,{end:false});
  }
  if(cache&&store){
    const tmp=cache+"."+randomUUID()+".tmp";
    const zip=zlib.createZstdCompress({chunkSize:256*1024,params:{
      [zlib.constants.ZSTD_c_compressionLevel]:1,[zlib.constants.ZSTD_c_checksumFlag]:1
    }});
    // Persist opportunistically. A full disk must never corrupt an export.
    const write=pipeline(zip,fs.createWriteStream(tmp));
    ff.stdout.pipe(zip);
    try{
      const [,valid]=await Promise.all([write,done]);
      if(valid){
        await fs.promises.rename(tmp,cache);
        await fs.promises.writeFile(cache+".stamp",fileStamp(cache));
      }else await fs.promises.rm(tmp,{force:true});
      return valid;
    }catch{
      if(!res&&ff.exitCode===null)ff.kill();
      await fs.promises.rm(tmp,{force:true}).catch(()=>{});
      return false;
    }finally{writing.delete(cache);}
  }
  return false;
}
