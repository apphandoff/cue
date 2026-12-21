// One native-sample solver for the compositor and explicit lossless coverage export.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import { inflateSync } from "node:zlib";
import { mediaClock } from "../renderer/isolate.js";
import { videoSourceMs } from "../math.js";
import type { VideoItem } from "../schema.js";
import { cueDir, ensureDir } from "../store.js";
import { probe, run } from "./ffprobe.js";
import {contentHash} from "./frames.js";
import {recover,stabilize,type Guide} from "./trimap.js";
import {sampleClock,sampleSelection} from "./sampling.js";

export interface MatteBackend {
  /** Stable model + preprocessing revision, part of the cache identity. */
  readonly id: string;
  readonly name: string;
  /** Interleaved RGB bytes in, one [0,1] coverage value per input pixel out. */
  segment(rgb: Uint8Array, width: number, height: number): Promise<Float32Array>;
  dispose?(): Promise<void>;
}

const portraitModel = "Xenova/segformer_b0_clothes";
const revision = "a2489ea8e7ec1ee912190546bad31a4906ccca76";
async function loadPortraitModel() {
  const { AutoModelForSemanticSegmentation, Tensor } = await import("@huggingface/transformers");
  // The pinned ONNX file is 4,384,537 bytes. This parser includes arms and sleeves,
  // which a head-and-shoulders model can discard entirely during a gesture.
  const model = await AutoModelForSemanticSegmentation.from_pretrained(portraitModel, {
    revision, dtype: "q8", device: "cpu",
    session_options: { intraOpNumThreads: Math.min(4, os.availableParallelism()), interOpNumThreads: 1 },
  });
  return { model, Tensor };
}

/** All 17 body/clothing labels are foreground. Interpolate probabilities, not class IDs. */
function bodyConfidence(logits: Float32Array, dims: number[], w: number, h: number) {
  const [, classes, rows, cols] = dims, size = rows * cols;
  const prob = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    let sum = 0;
    for (let c = 1; c < classes; c++) sum += Math.exp(logits[c * size + i] - logits[i]);
    prob[i] = 1 - 1 / (1 + sum); // 1 - softmax(background)
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(rows - 1, Math.max(0, (y + 0.5) * rows / h - 0.5));
    const top = Math.floor(sy) * cols, bottom = Math.ceil(sy) * cols;
    for (let x = 0; x < w; x++) {
      const sx = Math.min(cols - 1, Math.max(0, (x + 0.5) * cols / w - 0.5));
      const l = Math.floor(sx), r = Math.ceil(sx);
      const a = prob[top + l] + (prob[top + r] - prob[top + l]) * (sx - l);
      const b = prob[bottom + l] + (prob[bottom + r] - prob[bottom + l]) * (sx - l);
      out[y * w + x] = a + (b - a) * (sy - Math.floor(sy));
    }
  }
  return out;
}

/** Geodesic matting. Grow confident foreground and background seeds along similar
 * colours so the low-resolution prediction snaps to the actual moving outline. */
function refineEdges(p: Float32Array, rgb: Uint8Array, w: number, h: number) {
  const n = w * h, fg = new Float32Array(n), bg = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    // Interpolated logits can fill a gap with near-certain foreground.
    // In the boundary band a short *uninterrupted* route from background
    // is stronger evidence than that guess. Keep thin features across
    // actual chromatic jumps, where the competing route costs more.
    const x=i%w,y=Math.floor(i/w);
    const span=Math.ceil(Math.max(w,h)/53);
    const lo=Math.min(p[i-Math.min(x,span)],p[i+Math.min(w-1-x,span)],
      p[i-w*Math.min(y,span)],p[i+w*Math.min(h-1-y,span)]);
    const hi=Math.max(p[i-Math.min(x,4)],p[i+Math.min(w-1-x,4)],
      p[i-w*Math.min(y,4)],p[i+w*Math.min(h-1-y,4)]);
    // A limb narrower than the search span sees background on both
    // sides. Bound that penalty by the local foreground evidence.
    fg[i]=Math.max(0,.72-p[i])*420+Math.max(0,.94-Math.max(lo,p[i]*p[i]))*span*2;
    bg[i]=Math.max(0,p[i]-.05)*430+Math.max(0,hi-.12)*7;
  }
  const visit = (i: number, j: number) => {
    const dr = rgb[3 * i] - rgb[3 * j], dg = rgb[3 * i + 1] - rgb[3 * j + 1], db = rgb[3 * i + 2] - rgb[3 * j + 2];
    // A blurred finger can have the same brightness as the wall. Preserve chroma edges too.
    const chroma = (dr - dg) ** 2 + (dg - db) ** 2 + (db - dr) ** 2;
    const cost = 1 + Math.min(180, (dr * dr + dg * dg + db * db + 2 * chroma) / 68);
    fg[i] = Math.min(fg[i], fg[j] + cost);
    bg[i] = Math.min(bg[i], bg[j] + cost);
  };
  // Two pairs of linear sweeps approximate the distance transform without a priority queue.
  for (let lap = 0; lap < 2; lap++) {
    for (let i = 0; i < n; i++) {
      if (i % w) visit(i, i - 1);
      if (i >= w) visit(i, i - w);
    }
    for (let i = n - 1; i >= 0; i--) {
      if (i % w !== w - 1) visit(i, i + 1);
      if (i < n - w) visit(i, i + w);
    }
  }
  for (let i = 0; i < n; i++) {
    // An opaque edge remains opaque regardless of how far it lies from
    // both seeds. Only the difference of the costs is evidence.
    fg[i]=Math.min(1,Math.max(0,.5+(bg[i]-fg[i]-1)/14));
  }
  return fg;
}

// Small or distant subjects only occupy a handful of cells in the first
// prediction. Use their support to frame a second view before growing edges.
function subjectWindow(p:Float32Array,w:number,h:number){
  const x=new Uint32Array(w),y=new Uint32Array(h);
  let area=0;
  for(let i=0;i<p.length;i++)if(p[i]>.67){x[i%w]++;y[Math.floor(i/w)]++;area++;}
  if(area<64||area>w*h*.42)return;
  const support=(bins:Uint32Array)=>{
    let a=0,b=bins.length-1,lo=0,hi=0;
    while(a<b&&lo+bins[a]<area*.003)lo+=bins[a++];
    while(b>a&&hi+bins[b]<area*.003)hi+=bins[b--];
    return [a,b+1];
  };
  const [l,r]=support(x),[t,b]=support(y);
  const pad=Math.ceil(Math.max(r-l,b-t)*.128);
  const left=Math.max(0,l-pad),top=Math.max(0,t-pad);
  const width=Math.min(w,r+pad)-left,height=Math.min(h,b+pad)-top;
  if(width*height<w*h*.79)return {left,top,width,height};
}

export class LocalPortrait implements MatteBackend {
  readonly name = "local";
  readonly id = `${portraitModel}@${revision}:q8:dual-scale-v5`;
  private loaded?: ReturnType<typeof loadPortraitModel>;

  private async infer(rgb: Uint8Array, w: number, h: number,region?:{left:number;top:number;width:number;height:number}) {
    const { model, Tensor } = await (this.loaded ??= loadPortraitModel());
    // Give thin limbs enough support along the short axis. Return to the original
    // aspect ratio before edge refinement, temporal filtering and pixel-space choke.
    // Preserve the source aspect ratio. The previous square resize stretched
    // portrait subjects before segmentation, which was visible as shoulder
    // halos and drifting hands after the matte was composited back.
    const rw=region?.width??w,rh=region?.height??h;
    const limit=512;
    const scale=limit/Math.max(rw,rh);
    const rounded=(v:number)=>Math.max(32,Math.round(v*scale/32)*32);
    const width=rounded(rw),height=rounded(rh);
    const image=sharp(rgb,{raw:{width:w,height:h,channels:3}});
    if(region)image.extract(region);
    const input = !region&&width===w&&height===h?rgb:await image.resize(width,height,{fit:"fill"}).raw().toBuffer();
    const n = width * height, pixels = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      pixels[i] = (input[3 * i] / 255 - 0.485) / 0.229;
      pixels[n + i] = (input[3 * i + 1] / 255 - 0.456) / 0.224;
      pixels[2 * n + i] = (input[3 * i + 2] / 255 - 0.406) / 0.225;
    }
    const pixel_values = new Tensor("float32", pixels, [1, 3, height, width]);
    try {
      const { logits } = await model({ pixel_values });
      try { return bodyConfidence(logits.data as Float32Array, logits.dims, rw, rh); }
      finally { logits.dispose(); }
    } finally { pixel_values.dispose(); }
  }

  async segment(rgb: Uint8Array,w:number,h:number){
    const p=await this.infer(rgb,w,h);
    const box=subjectWindow(p,w,h);
    if(box){
      const detail=await this.infer(rgb,w,h,box);
      for(let y=0;y<box.height;y++)for(let x=0;x<box.width;x++){
        const i=(box.top+y)*w+box.left+x;
        // A tight crop may lose the context of an arm or crossed legs.
        // Let the full view keep a confident interior, and use the higher
        // resolution opinion to resolve ambiguous edges and appendages.
        const prior=p[i],close=detail[y*box.width+x];
        // Either view can supply a confident seed. Inside the uncertainty
        // band both views vote equally, without assuming the crop is correct.
        p[i]=Math.max(prior*prior,close*close,(prior+close)/2);
      }
    }
    return refineEdges(p,rgb,w,h);
  }

  async dispose() {
    const loaded = await this.loaded?.catch(() => undefined);
    await loaded?.model.dispose();
  }
}

// Box-seeded object segmentation: contrast the quantized color density of the
// central patch with an exterior ring. Use geodesic refinement for the uncertain
// band. This needs no general-purpose object detector or network service.
export class LocalObject implements MatteBackend {
  readonly name="object";
  readonly id:string;
  constructor(readonly box:[number,number,number,number]=[.03,.03,.94,.94]){
    this.id="box-geodesic-v3:"+box.join(",");
    if(box[2]<=0||box[3]<=0||box[0]+box[2]>1||box[1]+box[3]>1)throw new Error("object_box uses normalized x,y,width,height");
  }
  async segment(rgb:Uint8Array,w:number,h:number){
    const [x,y,bw,bh]=this.box;
    const fg=new Float32Array(4096),bg=new Float32Array(4096);
    const radius=new Float32Array(w*h),key=new Uint16Array(w*h);
    let nf=0,nb=0;
    for(let i=0;i<w*h;i++){
      const u=((i%w+.5)/w-x)/bw,v=((Math.floor(i/w)+.5)/h-y)/bh;
      const r=radius[i]=Math.max(Math.abs(u-.5),Math.abs(v-.5))*2;
      const k=key[i]=(rgb[i*3]>>4)*256+(rgb[i*3+1]>>4)*16+(rgb[i*3+2]>>4);
      if(r<.56){fg[k]++;nf++;}
      if(r>.91&&r<1.36){bg[k]++;nb++;}
    }
    const prob=new Float32Array(w*h);
    for(let i=0;i<w*h;i++){
      const r=radius[i],k=key[i],inside=(fg[k]+.4)/(nf+1),outside=(bg[k]+.4)/(nb+1);
      prob[i]=r>=1?0:Math.min(1,inside/(inside+3*outside)*1.18+Math.max(0,.10-r*.16));
    }
    return refineEdges(prob,rgb,w,h);
  }
}

export interface MatteOptions {
  start_ms?: number;
  end_ms?: number;
  fps: number;
  erode_px: number;
  feather_px: number;
  temporal_smooth: number;
}

export interface MatteResult {
  matte_src: string;
  width: number;
  height: number;
  fps: number;
  frames: number;
  duration_ms: number;
  backend: string;
  cached: boolean;
}

/** Separable grayscale morphology and Gaussian filtering. Distances are in source pixels. */
export class MatteFilter {
  private readonly tmp: Float32Array;
  private readonly smoothed: Float32Array;
  private readonly weights: number[];
  private readonly radius: number;

  constructor(private w: number, private h: number, opts: Pick<MatteOptions, "erode_px" | "feather_px">) {
    this.tmp = new Float32Array(w * h);
    this.smoothed = new Float32Array(w * h);
    this.radius = opts.erode_px;
    const sigma = opts.feather_px;
    const weights = [1];
    for (let i = 1; i <= Math.ceil(3 * sigma); i++) weights.push(Math.exp(-0.5 * (i / sigma) ** 2));
    // A point-sampled subpixel Gaussian collapses to a delta. Preserve its variance instead.
    if (sigma > 0 && sigma < 0.5) weights.splice(1, weights.length - 1, sigma ** 2 / (2 * (1 - sigma ** 2)));
    const norm = 2 * weights.reduce((a, b) => a + b) - 1;
    this.weights = weights.map((x) => x / norm);
  }

  private pass(src: Float32Array, dst: Float32Array, stride: number, size: number, erode: boolean) {
    const r = this.radius, nearest = Math.floor(r), rem = r - nearest;
    const count = erode ? Math.ceil(r) : this.weights.length - 1;
    for (let i = 0; i < src.length; i++) {
      const pos = Math.floor(i / stride) % size;
      let value = erode ? src[i] : src[i] * this.weights[0];
      for (let j = 1; j <= count; j++) {
        const left = src[i - stride * Math.min(j, pos)];
        const right = src[i + stride * Math.min(j, size - pos - 1)];
        if (erode) value += (Math.min(value, left, right) - value) * (j > nearest ? rem : 1);
        else value += this.weights[j] * (left + right);
      }
      dst[i] = value;
    }
  }

  apply(mask: Float32Array): Buffer {
    if (mask.length !== this.w * this.h) throw new Error("matte backend returned an incorrectly sized mask");
    const buf = this.smoothed;
    buf.set(mask);
    for (const erode of [true, false]) {
      if (erode ? !this.radius : this.weights.length === 1) continue;
      this.pass(buf, this.tmp, 1, this.w, erode);
      this.pass(this.tmp, buf, this.w, this.h, erode);
    }
    const gray=new Uint16Array(buf.length);
    for(let i=0;i<buf.length;i++)gray[i]=Math.round(buf[i]*65535);
    return Buffer.from(gray.buffer);
  }
}

function workingSize(width:number,height:number,detail:boolean) {
  // The second view must sample more source pixels than the proposal.
  // Cropping an already 512px thumbnail made small limbs disappear.
  const scale=Math.min(1,(detail?1024:512)/Math.max(width,height));
  const round32 = (x: number) => 32 * Math.max(1, Math.round(x * scale / 32));
  return { w: round32(width), h: round32(height) };
}

function ffmpeg(args: string[]) {
  const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", ...args], { windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (buf) => { stderr = (stderr + buf).slice(-1200); });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${stderr.trim()}`)));
  });
  // A process can exit while inference is in flight. Its failure is awaited during teardown.
  void done.catch(() => undefined);
  return { child, done };
}

async function* decode(file:string,indices:number[],w:number,h:number){
  const clock=await sampleClock(file);
  const filter=sampleSelection(indices,indices[0])+",format=rgb24";
  const {child,done}=ffmpeg(["-threads","3","-ss",clock.seek(indices[0]),"-i",file,"-an",
    "-vf",filter,"-frames:v",String(indices.length),"-fps_mode","passthrough","-f","rawvideo","pipe:1"]);
  child.stdin.end();
  const bytes = w * h * 3;
  let frame = Buffer.allocUnsafe(bytes), used = 0, received = 0;
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      for (let i = 0; i < chunk.length;) {
        const take = Math.min(bytes - used, chunk.length - i);
        chunk.copy(frame, used, i, i + take);
        used += take; i += take;
        if (used === bytes) {
          yield frame;
          received++;
          frame = Buffer.allocUnsafe(bytes); used = 0;
        }
      }
    }
    await done;
    if(used||received!==indices.length)throw Error("incomplete matte source frames");
  } finally {
    if (child.exitCode === null) child.kill();
    await done.catch(() => undefined);
  }
}

// Explicit luma export reads the very same sparse alpha samples used by the
// relighting shader. The only post-processing here is the user's pixel filter.
async function* maskFrames(files:string[],width:number,height:number,opts:MatteOptions){
  const filter=new MatteFilter(width,height,opts);
  let previous:string|undefined,gray:Buffer|undefined;
  for(const file of files){
    if(file!==previous){
      const bytes=inflateSync(await fs.promises.readFile(file));
      const mask=new Float32Array(width*height);
      const n=bytes.readUInt32LE(12);
      for(let pos=20;pos<20+n*8;pos+=8){
        const start=bytes.readUInt32LE(pos);
        mask.fill(1,start,start+bytes.readUInt32LE(pos+4));
      }
      for(let pos=20+n*8;pos<bytes.length;pos+=20)mask[bytes.readUInt32LE(pos)]=bytes.readUInt16LE(pos+4)/65535;
      gray=filter.apply(mask);
      previous=file;
    }
    yield gray!;
  }
}

async function valid(file: string, expected: MatteResult): Promise<boolean> {
  if (!fs.existsSync(file)) return false;
  const r = await run("ffprobe", ["-v", "error", "-count_packets", "-show_entries",
    "stream=codec_type,width,height,avg_frame_rate,nb_read_packets,pix_fmt", "-of", "json", file], { allowFail: true });
  if (r.code !== 0) return false;
  const streams = JSON.parse(r.stdout.toString()).streams;
  if (streams?.length !== 1 || streams[0].codec_type !== "video") return false;
  const v = streams[0], [num, den] = v.avg_frame_rate.split("/").map(Number);
  return v.width === expected.width && v.height === expected.height && v.pix_fmt === "gray16le"
    && Number(v.nb_read_packets) === expected.frames && Math.abs(num / den - expected.fps) < 1e-5;
}

const pending = new Map<string, Promise<void>>();

export async function extractMatte(root: string, file: string, opts: MatteOptions, item?: VideoItem, backend: MatteBackend = new LocalPortrait()): Promise<MatteResult> {
  const info = await probe(file);
  const { width, height } = info;
  if (info.kind !== "video" || !width || !height || !info.duration_ms) throw new Error("extract_matte needs a video file");
  const duration=info.video_duration_ms??info.duration_ms;
  const {fps,temporal_smooth}=opts;
  const edited=!!item&&opts.start_ms===undefined&&opts.end_ms===undefined;
  const start=opts.start_ms??item?.pieces[0]?.src_in_ms??0;
  const end=opts.end_ms??item?.pieces.at(-1)?.src_out_ms??duration;
  if(!edited&&(start<0||end<=start||end>duration))throw Error("invalid source matte range");
  const duration_ms=edited?item.end_ms-item.start_ms:end-start;
  const frames=Math.max(1,Math.round(duration_ms*fps/1000));
  const times=Array.from({length:frames},(_,i)=>{
    const time=i*1000/fps;
    return Math.round(edited?videoSourceMs(item,mediaClock(item,item.start_ms+time,fps)):start+time);
  });
  if(times.some(t=>t<0||t>duration))throw Error("matte samples outside source");
  const source=contentHash(file);
  const hash=sha(JSON.stringify([solver,backend.id,source,times,duration_ms,fps,opts.erode_px,opts.feather_px,temporal_smooth]));
  const matte_src=".cue/cache/mattes/"+hash+".mkv";
  const result = { matte_src, width, height, fps, frames, duration_ms, backend: backend.name, cached: true };
  const dest = path.join(ensureDir(cueDir(root, "cache", "mattes")), hash + ".mkv");
  if (await valid(dest, result)) return result;
  const running = pending.get(dest);
  if (running) { await running; return result; }
  const encode = async () => {
    const temp=new MatteQueue();
    const input={src:file,id:"mask",cutout:{mode:"person" as const,temporal_smooth}};
    const ids=times.map(t=>temp.request(input,t));
    const masks=await temp.prepare(root,src=>src,()=>source,backend);
    const files=ids.map(id=>masks.get(id)!.file);
    const tmp=dest+"."+randomUUID()+".tmp.mkv";
    const {child,done}=ffmpeg(["-f","rawvideo","-pixel_format","gray16le","-video_size",width+"x"+height,
      "-framerate",String(fps),"-i","pipe:0","-an","-c:v","ffv1","-threads","2","-color_range","pc",tmp]);
    const feed=pipeline(maskFrames(files,width,height,opts),child.stdin);
    try {
      await Promise.all([done, feed]);
      if (!await valid(tmp, result)) throw new Error("matte stream failed dimension, frame rate or frame count verification");
      fs.renameSync(tmp, dest);
    } finally {
      if (child.exitCode === null) child.kill();
      await Promise.allSettled([done, feed]);
      fs.rmSync(tmp, { force: true });
    }
  };
  pending.set(dest, encode());
  try { await pending.get(dest); return { ...result, cached: false }; }
  finally { pending.delete(dest); }
}

const solver="linear16-v3";
type Subject=Pick<VideoItem,"src"|"id">&{cutout?:Pick<NonNullable<VideoItem["cutout"]>,"mode"|"object_box"|"temporal_smooth"|"drop_shadow">};
type Request={item:Subject;ms:number};
type RelightPacket={file:string;checksum:string;coverage:number;contact:number[];unknown:number;sample:number;
  shadow:{caster:boolean;receiver:string;direction:number[];opacity:number;penumbra:number}};
const sha=(data:Buffer|string)=>createHash("sha256").update(data).digest("hex");

export class MatteQueue{
  private requests=new Map<string,Request>();
  request=(item:Subject,ms:number)=>{
    const key="matte:"+encodeURIComponent(item.id)+":"+Math.round(ms);
    this.requests.set(key,{item,ms:Math.round(ms)});
    return key;
  };
  get size(){return this.requests.size;}
  async prepare(root:string,asset:(src:string)=>string,digest:(file:string)=>string=contentHash,model?:MatteBackend){
    const result=new Map<string,RelightPacket>();
    if(!this.size)return result;
    const dir=ensureDir(cueDir(root,"cache","relight"));
    const groups=new Map<string,Map<string,Request>>();
    for(const [name,req] of this.requests){
      const c=req.item.cutout!;
      const key=JSON.stringify([req.item.src,c.mode,c.object_box,c.temporal_smooth]);
      if(!groups.has(key))groups.set(key,new Map());
      groups.get(key)!.set(name,req);
    }
    for(const group of groups.values()){
      const item=group.values().next().value!.item;
      const c=item.cutout!,file=asset(item.src),hash=digest(file);
      const backend:MatteBackend=model??(c.mode==="object"?new LocalObject(c.object_box):new LocalPortrait());
      const info=await probe(file),clock=await sampleClock(file,{dir:cueDir(root,"cache","indexes"),digest:hash});
      const width=info.width!,height=info.height!,{w,h}=workingSize(width,height,backend instanceof LocalPortrait);
      const addresses=new Map<number,string[]>();
      for(const [key,{ms}] of group){
        const index=clock.nearest(ms);
        if(!addresses.has(index))addresses.set(index,[]);
        addresses.get(index)!.push(key);
      }
      const filename=(i:number)=>path.join(dir,sha(JSON.stringify([solver,backend.id,hash,i,c.temporal_smooth]))+".matte");
      const store=(i:number,packet:RelightPacket)=>{
        for(const key of addresses.get(i)!){
          const shade=group.get(key)!.item.cutout?.drop_shadow;
          const angle=(shade?.angle??55)*Math.PI/180;
          result.set(key,{...packet,shadow:{caster:true,receiver:"receiving_plane",
            direction:[Math.cos(angle),Math.sin(angle)],opacity:shade?.opacity??.32,penumbra:shade?.blur_px??9}});
        }
      };
      const missing=new Set<number>();
      for(const index of addresses.keys()){
        const dest=filename(index);
        try{
          const meta:RelightPacket=JSON.parse(fs.readFileSync(dest+".json","utf8"));
          if(contentHash(dest)!==meta.checksum||meta.sample!==index)throw Error("stale matte");
          store(index,{...meta,file:dest});
        }catch{missing.add(index);}
      }
      if(!missing.size)continue;
      const needed=new Set(missing);
      if(c.temporal_smooth)for(const i of missing)if(i>0)needed.add(i-1);
      const indices=[...needed].sort((a,b)=>a-b);
      try{
        for(let a=0,b;a<indices.length;a=b){
          b=a+1;
          while(b<indices.length&&indices[b]-indices[b-1]<=4)b++;
          const list=indices.slice(a,b);
          let prev:Guide|undefined,j=0;
          for await(const frame of decode(file,list,width,height)){
            const index=list[j++];
            const rgb=await sharp(frame,{raw:{width,height,channels:3}}).resize(w,h,{fit:"fill"}).raw().toBuffer();
            const guide={w,h,rgb,mask:await backend.segment(rgb,w,h)};
            if(guide.mask.length!==w*h)throw Error("matte model returned the wrong resolution");
            if(missing.has(index)){
              const {data,...stats}=recover(frame,width,height,prev&&c.temporal_smooth?
                stabilize(guide,prev,c.temporal_smooth):guide);
              const dest=filename(index),tmp=dest+"."+randomUUID();
              const packet={...stats,file:dest,width,height,sample:index,checksum:sha(data),
                shadow:{caster:true,receiver:"receiving_plane",direction:[.5,.7],opacity:.32,penumbra:9}};
              store(index,packet);
              fs.writeFileSync(tmp,data);
              fs.writeFileSync(tmp+".json",JSON.stringify(result.get(addresses.get(index)![0])));
              fs.renameSync(tmp,dest);fs.renameSync(tmp+".json",dest+".json");
            }
            prev=guide;
          }
        }
      }finally{await backend.dispose?.();}
    }
    return result;
  }
}
