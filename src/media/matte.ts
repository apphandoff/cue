// A matte is an ordinary, silent luma asset. Neither the project schema nor the compositor needs to know how it was made.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import { pieceLayout } from "../math.js";
import type { VideoItem } from "../schema.js";
import { cueDir, ensureDir } from "../store.js";
import { probe, run, type MediaInfo } from "./ffprobe.js";
import {contentHash} from "./frames.js";
import {fileStamp} from "../file-identity.js";
import {sampleClock} from "./sampling.js";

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
    // Require local support across one logit cell to avoid pinholes at class boundaries.
    const x = i % w, y = Math.floor(i / w);
    const l = p[i - Math.min(x, 4)], r = p[i + Math.min(w - 1 - x, 4)];
    const u = p[i - w * Math.min(y, 4)], d = p[i + w * Math.min(h - 1 - y, 4)];
    const lo = Math.min(p[i], l, r, u, d), hi = Math.max(p[i], l, r, u, d);
    fg[i] = 500 * Math.max(0, 0.62 - 0.9 * p[i] - 0.1 * lo);
    bg[i] = 500 * Math.max(0, 0.78 * p[i] + 0.22 * hi - 0.09);
  }
  const visit = (i: number, j: number) => {
    const dr = rgb[3 * i] - rgb[3 * j], dg = rgb[3 * i + 1] - rgb[3 * j + 1], db = rgb[3 * i + 2] - rgb[3 * j + 2];
    // A blurred finger can have the same brightness as the wall. Preserve chroma edges too.
    const chroma = (dr - dg) ** 2 + (dg - db) ** 2 + (db - dr) ** 2;
    const cost = 1 + Math.min(50, (dr * dr + dg * dg + db * db + 2 * chroma) / 70);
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
    // Choke the uncertain band slightly towards the subject to suppress background spill.
    const confidence = (bg[i] - fg[i]) / (bg[i] + fg[i]);
    fg[i] = Math.min(1, Math.max(0, 0.5 + (confidence - 0.23) / 0.6));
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
  const pad=Math.ceil(Math.max(r-l,b-t)*.092);
  const left=Math.max(0,l-pad),top=Math.max(0,t-pad);
  const width=Math.min(w,r+pad)-left,height=Math.min(h,b+pad)-top;
  if(width*height<w*h*.79)return {left,top,width,height};
}

export class LocalPortrait implements MatteBackend {
  readonly name = "local";
  readonly id = `${portraitModel}@${revision}:q8:detail1`;
  private loaded?: ReturnType<typeof loadPortraitModel>;

  private async infer(rgb: Uint8Array, w: number, h: number,region?:{left:number;top:number;width:number;height:number}) {
    const { model, Tensor } = await (this.loaded ??= loadPortraitModel());
    // Give thin limbs enough support along the short axis. Return to the original
    // aspect ratio before edge refinement, temporal filtering and pixel-space choke.
    // Preserve the source aspect ratio. The previous square resize stretched
    // portrait subjects before segmentation, which was visible as shoulder
    // halos and drifting hands after the matte was composited back.
    const rw=region?.width??w,rh=region?.height??h;
    const limit=region?768:1024;
    const scale=Math.min(1,limit/Math.max(rw,rh));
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
        p[i]=p[i]*.17+detail[y*box.width+x]*.83;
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
    this.id="box-geodesic-v1:"+box.join(",");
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

const prepared=new Map<string,{stamp:string;result:MatteResult}>();
export async function prepareMatte(root:string,item:VideoItem,fps:number,file:string) {
  const c=item.cutout!;
  const [start_ms,end_ms]=c.time_range?.map(t=>Math.round(t*1000))??[];
  const backend=c.mode==="object"?new LocalObject(c.object_box):new LocalPortrait();
  const opts={fps,start_ms,end_ms,temporal_smooth:c.temporal_smooth,erode_px:0,feather_px:0};
  const key=JSON.stringify([root,file,fileStamp(file),opts,backend.id,item.pieces,item.end_ms-item.start_ms]);
  const prev=prepared.get(key);
  if(prev){
    const stamp=fileStamp(path.join(root,prev.result.matte_src));
    if(stamp&&prev.stamp===stamp)return {...prev.result,cached:true};
  }
  const result=await extractMatte(root,file,opts,item,backend);
  if(prepared.size>=128)prepared.delete(prepared.keys().next().value!);
  prepared.set(key,{stamp:fileStamp(path.join(root,result.matte_src)),result});
  return result;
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
  private history?: Float32Array;
  private readonly tmp: Float32Array;
  private readonly smoothed: Float32Array;
  private readonly weights: number[];
  private readonly radius: number;

  constructor(private w: number, private h: number, scale: number, private opts: Pick<MatteOptions, "erode_px" | "feather_px" | "temporal_smooth">) {
    this.tmp = new Float32Array(w * h);
    this.smoothed = new Float32Array(w * h);
    this.radius = opts.erode_px * scale;
    const sigma = opts.feather_px * scale;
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
    for (let i = 0; i < mask.length; i++) {
      const now = Math.min(1, Math.max(0, mask[i]));
      const diff = this.history ? this.history[i] - now : 0;
      // EMA on small changes, reject stale coverage on disocclusion or fast hand motion.
      const edge = Math.min(1, 8 * now, 8 * (1 - now));
      const retain = this.opts.temporal_smooth * edge * Math.max(0, Math.min(1, (0.6 - Math.abs(diff)) * 2));
      buf[i] = now + retain * diff;
    }
    this.history ??= new Float32Array(buf.length);
    this.history.set(buf); // never accumulate erosion or feathering in the temporal state
    for (const erode of [true, false]) {
      if (erode ? !this.radius : this.weights.length === 1) continue;
      this.pass(buf, this.tmp, 1, this.w, erode);
      this.pass(this.tmp, buf, this.w, this.h, erode);
    }
    const gray = Buffer.allocUnsafe(buf.length);
    for (let i = 0; i < buf.length; i++) gray[i] = Math.round(buf[i] * 255);
    return gray;
  }
}

interface Span { start: number; frames: number; speed: number; reversed: boolean; targets?: number[] }

/** Explicit in/out values are source times. With no overrides, follow the visible edit, including cuts and holds. */
function spansFor(opts: MatteOptions, duration: number, item?: VideoItem): { spans: Span[]; duration_ms: number } {
  const dt = 1000 / opts.fps;
  const n = (ms: number) => Math.max(1, Math.round(ms / dt));
  if (!item || opts.start_ms !== undefined || opts.end_ms !== undefined) {
    const first = item?.pieces[0], last = item?.pieces.at(-1);
    const start = opts.start_ms ?? first?.src_in_ms ?? 0;
    const out = item?.pieces.length === 1 ? Math.min(last?.src_out_ms ?? duration, (first?.src_in_ms ?? 0) + (item.end_ms - item.start_ms) * (first?.speed ?? 1)) : last?.src_out_ms ?? duration;
    const end = opts.end_ms ?? out;
    if (end <= start || end > duration) throw new Error(`expected 0 <= start_ms < end_ms <= ${duration}`);
    return { spans: [{ start, frames: n(end - start), speed: 1, reversed: false }], duration_ms: end - start };
  }
  const duration_ms = item.end_ms - item.start_ms, frames = n(duration_ms);
  const spans: Span[] = [];
  let cursor = 0;
  for (const { piece, index, start, end } of pieceLayout(item)) {
    const stop = index === item.pieces.length - 1 ? frames : Math.min(frames, Math.ceil(end / dt - 1e-8));
    if (stop <= cursor) continue;
    const speed = piece.hold_ms !== undefined ? 0 : piece.speed ?? 1;
    const reversed = !!piece.reversed && !!speed;
    const source = reversed ? (piece.src_out_ms ?? duration) - ((stop - 1) * dt - start) * speed : piece.src_in_ms + (cursor * dt - start) * speed;
    if (source >= duration || source < -0.5) throw new Error("item trim lies outside the source video");
    spans.push({ start: Math.max(0, source), frames: stop - cursor, speed, reversed });
    cursor = stop;
  }
  if(item.pieces.some(p=>p.ramp)){
    const merged:Span[]=[];
    for(const s of spans){
      const times=Array.from({length:s.frames},(_,i)=>s.start+i*dt*s.speed);
      const prev=merged.at(-1);
      if(prev?.targets && prev.reversed===s.reversed &&
        (s.reversed ? times.at(-1)!<=prev.targets[0]&&times.at(-1)!>prev.targets[0]-dt*17 :
          times[0]>=prev.targets.at(-1)!&&times[0]<prev.targets.at(-1)!+dt*17)){
        if(s.reversed)prev.targets.unshift(...times);else prev.targets.push(...times);
        prev.frames+=s.frames;prev.start=prev.targets[0];
      }else merged.push({...s,targets:times});
    }
    return {spans:merged,duration_ms};
  }
  return { spans, duration_ms };
}

function workingSize(width: number, height: number) {
  const scale = Math.min(1, 1024 / Math.max(width, height));
  const round32 = (x: number) => 32 * Math.max(1, Math.round(x * scale / 32));
  return { w: round32(width), h: round32(height), scale };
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

async function* decode(file: string, info: MediaInfo, span: Span, fps: number, w: number, h: number): AsyncGenerator<Buffer> {
  const clock=await sampleClock(file);
  const target = (i: number) => clock.nearest(Math.round(span.targets?.[i] ?? span.start + i * 1000 * span.speed / fps));
  const first = target(0), last = target(span.frames - 1);
  // FFmpeg buffers a reversed span. Split on the source frame count, even at high speeds.
  if (span.reversed && last - first >= 60) {
    const half = Math.floor(span.frames / 2);
    yield* decode(file, info, { ...span, targets:span.targets?.slice(half), start: span.start + half * 1000 * span.speed / fps, frames: span.frames - half }, fps, w, h);
    yield* decode(file, info, { ...span, frames: half }, fps, w, h);
    return;
  }
  const count = last - first + 1;
  const filters = [
    `scale=${w}:${h}:flags=area`, "format=rgb24",
    `tpad=stop_mode=clone:stop=${count}`, `trim=end_frame=${count}`,
    ...(span.reversed ? ["reverse"] : []),
  ];
  const { child, done } = ffmpeg(["-threads", "2", "-ss", clock.seek(first), "-i", file,
    "-an", "-vf", filters.join(","), "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"]);
  child.stdin.end();
  const bytes = w * h * 3;
  let frame = Buffer.allocUnsafe(bytes), used = 0, received = 0, emitted = 0;
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      for (let i = 0; i < chunk.length;) {
        const take = Math.min(bytes - used, chunk.length - i);
        chunk.copy(frame, used, i, i + take);
        used += take; i += take;
        if (used === bytes) {
          const index = span.reversed ? last - received : first + received;
          while (emitted < span.frames && target(span.reversed ? span.frames - 1 - emitted : emitted) === index) {
            emitted++;
            yield frame;
          }
          received++;
          frame = Buffer.allocUnsafe(bytes); used = 0;
        }
      }
    }
    await done;
    if (used || received !== count || emitted !== span.frames) throw new Error(`decoded ${received} of ${count} source frames`);
  } finally {
    if (child.exitCode === null) child.kill();
    await done.catch(() => undefined);
  }
}

async function* maskFrames(file: string, info: MediaInfo, spans: Span[], opts: MatteOptions, backend: MatteBackend) {
  const { w, h, scale } = workingSize(info.width!, info.height!);
  for (const span of spans) {
    const filter = new MatteFilter(w, h, scale, opts);
    let prev: Buffer | undefined, gray: Buffer | undefined;
    for await (const rgb of decode(file, info, span, opts.fps, w, h)) {
      // A held or repeated source frame must retain exactly the same edge, even during a pan.
      if (!gray || !prev?.equals(rgb)) gray = filter.apply(await backend.segment(rgb, w, h));
      prev = rgb;
      yield gray;
    }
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
  return v.width === expected.width && v.height === expected.height && v.pix_fmt === "yuv420p"
    && Number(v.nb_read_packets) === expected.frames && Math.abs(num / den - expected.fps) < 1e-5;
}

const pending = new Map<string, Promise<void>>();

export async function extractMatte(root: string, file: string, opts: MatteOptions, item?: VideoItem, backend: MatteBackend = new LocalPortrait()): Promise<MatteResult> {
  const info = await probe(file);
  const { width, height } = info;
  if (info.kind !== "video" || !width || !height || !info.duration_ms) throw new Error("extract_matte needs a video file");
  if (width % 2 || height % 2) throw new Error("yuv420p matte encoding requires even source dimensions");
  const { spans, duration_ms } = spansFor(opts, info.video_duration_ms ?? info.duration_ms, item);
  const { fps, erode_px, feather_px, temporal_smooth } = opts;
  const frames = spans.reduce((n, s) => n + s.frames, 0);
  const hash = createHash("sha1").update(JSON.stringify([6, backend.id, contentHash(file), spans, duration_ms, fps, erode_px, feather_px, temporal_smooth])).digest("hex");
  const matte_src = `.cue/cache/mattes/${hash}.mp4`;
  const result = { matte_src, width, height, fps, frames, duration_ms, backend: backend.name, cached: true };
  const dest = path.join(ensureDir(cueDir(root, "cache", "mattes")), hash + ".mp4");
  if (await valid(dest, result)) return result;
  const running = pending.get(dest);
  if (running) { await running; return result; }
  const encode = async () => {
    const tmp = `${dest}.${randomUUID()}.tmp.mp4`;
    const { w, h } = workingSize(width, height);
    const { child, done } = ffmpeg(["-f", "rawvideo", "-pixel_format", "gray", "-video_size", `${w}x${h}`,
      "-framerate", String(fps), "-i", "pipe:0", "-vf", `scale=${width}:${height}:flags=bicubic:in_range=full:out_range=tv,setsar=1`,
      "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "10", "-threads", "2", "-pix_fmt", "yuv420p", "-color_range", "tv", tmp]);
    const feed = pipeline(maskFrames(file, info, spans, opts, backend), child.stdin);
    try {
      await Promise.all([done, feed]);
      if (!await valid(tmp, result)) throw new Error("matte stream failed dimension, frame rate or frame count verification");
      fs.renameSync(tmp, dest);
    } finally {
      if (child.exitCode === null) child.kill();
      await Promise.allSettled([done, feed]);
      fs.rmSync(tmp, { force: true });
      await backend.dispose?.();
    }
  };
  pending.set(dest, encode());
  try { await pending.get(dest); return { ...result, cached: false }; }
  finally { pending.delete(dest); }
}
