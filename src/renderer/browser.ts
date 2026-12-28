// A single Chromium owns independent preview and export contexts. Only registered files are served locally.
import {spawn} from "node:child_process";
import type {SourceJob} from "../media/decode.js";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import { walkItems, type Project, type VideoItem } from "../schema.js";
import { assetPath } from "../store.js";
import { probe } from "../media/ffprobe.js";
import { extractStill,fileKey } from "../media/frames.js";
import type { MediaCtx, SceneCtx } from "./scene.js";
import type { EncoderSettings, FrameScene, MeasuredNode } from "./types.js";

export type { MeasuredNode, Rect } from "./types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".json": "application/json", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".avif": "image/avif", ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff", ".woff2": "font/woff2",
  ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
  ".cube": "text/plain",
};
export const mimeOf = (f: string) => MIME[path.extname(f).toLowerCase()] ?? "application/octet-stream";

/** Localhost-only static server: files are reachable only after being registered (no arbitrary path access). Range-capable. */
export class FileServer {
  private server: http.Server | null = null;
  private files = new Map<string, string>();
  private byPath = new Map<string, string>();
  private mem = new Map<string, { body: Buffer | string; type: string }>();
  private decoders=new Map<string,SourceJob["range"]>();
  private wss: WebSocketServer | null = null;
  /** binary frame sinks: stage id → resolver queue (pixels streamed page → node over a local WebSocket) */
  readonly sinks = new Map<string, (b: Buffer) => void>();
  port = 0;

  async start(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/favicon.ico") { res.writeHead(204); res.end(); return; }
      const decode=this.decoders.get(url.pathname);
      if(decode){
        // Non-WebCodecs formats stream exactly the selected raw samples.
        // HTTP backpressure goes straight to FFmpeg, with no decoded disk cache.
        const ff=spawn("ffmpeg",decode.args,{stdio:["ignore","pipe","pipe"],windowsHide:true});
        res.writeHead(200,{"content-type":"application/octet-stream","content-length":decode.bytes,"cache-control":"no-store"});
        let n=0,err="";
        ff.stderr.on("data",b=>err=(err+b).slice(-1024));
        ff.stdout.on("data",b=>n+=b.length).pipe(res,{end:false});
        ff.on("error",e=>res.destroy(e));
        ff.on("close",code=>{
          if(code===0&&n===decode.bytes)res.end();
          else res.destroy(Error(err||"incomplete FFmpeg source stream"));
        });
        res.on("close",()=>{if(ff.exitCode===null)ff.kill();});
        return;
      }
      const m = this.mem.get(url.pathname);
      if (m) { res.writeHead(200, { "content-type": m.type, "cache-control": "no-store" }); res.end(m.body); return; }
      const file = this.files.get(url.pathname.split("/")[2] ?? "");
      if (!file || !fs.existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
      const size = fs.statSync(file).size;
      const range = /bytes=(\d*)-(\d*)/.exec(String(req.headers.range ?? ""));
      const head = { "content-type": mimeOf(file), "cache-control": "max-age=3600", "access-control-allow-origin": "*", "accept-ranges": "bytes" };
      if (range) {
        const start = range[1] ? parseInt(range[1], 10) : 0, end = range[2] ? Math.min(size - 1, parseInt(range[2], 10)) : size - 1;
        res.writeHead(206, { ...head, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
        fs.createReadStream(file, { start, end,highWaterMark:512*1024 }).pipe(res);
        return;
      }
      res.writeHead(200, { ...head, "content-length": size });
      fs.createReadStream(file).pipe(res);
    });
    this.wss = new WebSocketServer({ server: this.server, path: "/sink", maxPayload: 512 * 1024 * 1024 });
    this.wss.on("connection", (ws: WebSocket, req) => {
      const id = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("id") ?? "";
      ws.binaryType = "nodebuffer";
      ws.on("message", (data: Buffer) => this.sinks.get(id)?.(data));
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as { port: number }).port;
  }

  serve(pathname: string, body: Buffer | string, type: string): string {
    this.mem.set(pathname, { body, type });
    return `http://127.0.0.1:${this.port}${pathname}`;
  }

  mediaStream(args:SourceJob["range"]){
    const route="/decode/"+crypto.randomUUID();
    this.decoders.set(route,args);
    return `http://127.0.0.1:${this.port}${route}`;
  }
  release(url:string){
    const route=new URL(url).pathname;
    this.mem.delete(route);
    this.decoders.delete(route);
  }

  url(file: string): string {
    const abs = path.resolve(file);
    let tok = this.byPath.get(abs);
    if (!tok) {
      tok = crypto.createHash("sha1").update(abs).digest("hex").slice(0, 20);
      this.files.set(tok, abs);
      this.byPath.set(abs, tok);
    }
    return `http://127.0.0.1:${this.port}/f/${tok}/${encodeURIComponent(path.basename(abs))}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    for (const c of this.wss?.clients ?? []) c.terminate();
    this.wss?.close();
    this.wss = null;
    await new Promise<void>((r) => this.server!.close(() => r()));
    this.server = null;
  }
}

let bundle:Promise<string>|undefined;
/** Bundle the page runtime (page.ts + gl.ts + shaders) once per process. */
export function pageBundle(){
  return bundle??=buildPage().catch(err=>{bundle=undefined;throw err;});
}
async function buildPage(){
  const prebuilt = path.join(HERE, "page.bundle.js");
  const src = fs.existsSync(path.join(HERE, "page.ts")) ? path.join(HERE, "page.ts") : null;
  if (!src && fs.existsSync(prebuilt)) return fs.readFileSync(prebuilt, "utf8");
  const esbuild = await import("esbuild");
  const r = await esbuild.build({ entryPoints: [src ?? path.join(HERE, "page.js")], bundle: true, write: false, format: "iife", platform: "browser", target: "chrome120", external: ["playwright", "node:*"], logLevel: "silent", minify: false });
  return r.outputFiles[0].text;
}

/** Leave native backend selection to Chromium except on platforms with a preferred ANGLE path. */
export function angleArgs(platform: NodeJS.Platform, override?: string): string[] {
  const backend = override?.trim() || (platform === "win32" ? "d3d11" : platform === "darwin" ? "metal" : undefined);
  return backend ? [`--use-angle=${backend}`] : [];
}

export const CHROMIUM_ARGS = [
  "--enable-blink-features=CanvasDrawElement,ExtendedTextMetrics,CanvasTextCluster", ...angleArgs(process.platform, process.env.CUE_ANGLE_BACKEND), "--force_high_performance_gpu", "--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader",
  "--font-render-hinting=none", "--disable-lcd-text", "--force-color-profile=srgb", "--hide-scrollbars", "--disable-background-timer-throttling",
  "--disable-frame-rate-limit", "--disable-gpu-vsync", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
];

/** One stage page (viewport = stage size) running the cue page runtime. */
export class Stage {
  private session?:Promise<CDPSession>;
  cdp(){return this.session??=this.page.context().newCDPSession(this.page);}
  constructor(public page: Page, public w: number, public h: number) {}
  async frame(scene: FrameScene): Promise<{ ms: number; plates: number }> {
    return this.page.evaluate((s) => (window as unknown as { __cueFrame: (x: unknown) => Promise<{ ms: number; plates: number }> }).__cueFrame(s), scene as unknown as Record<string, unknown>);
  }
  async layout(scene: FrameScene): Promise<void> {
    await this.page.evaluate((s) => (window as unknown as { __cueLayout: (x: unknown) => Promise<void> }).__cueLayout(s), scene as unknown as Record<string, unknown>);
  }
  async measure(): Promise<MeasuredNode[]> {
    return this.page.evaluate(() => (window as unknown as { __cueMeasure: () => MeasuredNode[] }).__cueMeasure());
  }
  async jpeg(quality = 92): Promise<Buffer> {
    const s = await (await this.cdp()).send("Page.captureScreenshot", { format: "jpeg", quality, optimizeForSpeed: true, clip: { x: 0, y: 0, width: this.w, height: this.h, scale: 1 } });
    return Buffer.from(s.data, "base64");
  }
  async png(): Promise<Buffer> {
    const s = await (await this.cdp()).send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: this.w, height: this.h, scale: 1 } });
    return Buffer.from(s.data, "base64");
  }
  /** stream the last frame's pixels over the binary sink: 8-bit RGBA, or 16-bit RGB(A) little-endian */
  private sinkQ: ((b: Buffer) => void)[] = [];
  private sinkBuf: Buffer[] = [];
  sinkId = "";
  private rawSink = (b: Buffer): void => { const r = this.sinkQ.shift(); if (r) r(b); else this.sinkBuf.push(b); };
  onSink=this.rawSink;
  nextSink(): Promise<Buffer> {
    const b = this.sinkBuf.shift();
    return b ? Promise.resolve(b) : new Promise((r) => this.sinkQ.push(r));
  }
  // The socket callback consumes one complete encoded access unit. A local
  // file descriptor imposes backpressure without an unbounded write queue.
  private descriptor?: number;
  private sinkError?:Error;
  private encReceived = 0;
  private encWait: (() => void) | null = null;
  private encWant = -1;
  /** start in-page WebCodecs encoding to an Annex-B elementary stream file; false if the GPU encoder is unavailable */
  async encStart(cfg: EncoderSettings, file: string): Promise<boolean> {
    const ok = await this.page.evaluate((c) => (window as unknown as { __cueEncStart: (x: unknown) => Promise<boolean> }).__cueEncStart(c), cfg);
    if(ok){
      this.sinkError=undefined;
      this.encReceived=0;
      this.encWant=-1;
      this.descriptor=fs.openSync(file,"w");
      this.onSink=b=>{
        this.encReceived++;
        if(!this.sinkError)try{
          for(let n=0;n<b.length;){
            const count=fs.writeSync(this.descriptor!,b,n,b.length-n);
            if(!count)throw Error("short encoder file write");
            n+=count;
          }
        }catch(e){this.sinkError=e as Error;}
        if(this.encReceived===this.encWant)this.encWait?.();
      };
    }
    return ok;
  }
  async encEnd(): Promise<number> {
    try{
      const n = await this.page.evaluate(() => (window as unknown as { __cueEncEnd: () => Promise<number> }).__cueEncEnd());
      if(this.encReceived<n)await new Promise<void>((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(new Error(`encoder transport stalled at ${this.encReceived}/${n}`)),15000);
        this.encWant=n;
        this.encWait=()=>{clearTimeout(timeout);resolve();};
      });
      if(this.encReceived!==n)throw new Error("unexpected number of encoder output packets");
      if(this.sinkError)throw this.sinkError;
      return n;
    }finally{
      this.encReceived=0;
      this.onSink=this.rawSink;
      this.encWait=null;
      if(this.descriptor!==undefined)fs.closeSync(this.descriptor);
      this.descriptor=undefined;
    }
  }
  async prepare(effects:string[],out:{width:number;height:number},encoder?:EncoderSettings){
    return this.page.evaluate(args=>(window as unknown as {__cuePrepare:(a:unknown)=>Promise<string>}).__cuePrepare(args),
      {width:this.w,height:this.h,outputWidth:out.width,outputHeight:out.height,effects,encoder});
  }
  async batch(url:string,encode:boolean){
    return this.page.evaluate(([u,e])=>(window as unknown as {__cueBatch:(url:string,encode:boolean)=>Promise<Record<string,number>>}).__cueBatch(u,e),[url,encode] as const);
  }
  async close(): Promise<void> { await this.page.context().close().catch(() => undefined); }
}

let shared: Renderer | null = null;

/** Persistent renderer: one Chromium; a main stage page plus optional worker stages for parallel export. */
export class Renderer {
  private browser?:Promise<Browser>;
  private main: Stage | null = null;
  readonly files = new FileServer();
  private pool:Stage[]=[];
  private queue:Promise<void>=Promise.resolve();
  private warming?:Promise<void>;
  // Start unused pages as soon as the graph identifies misses. Warm cache
  // hits never need a browser. The pool lock still owns all stage mutation.
  reserve(count:number,w:number,h:number,encoder?:EncoderSettings){
    if(this.pool.length||this.warming)return;
    this.warming=this.withStages(count,w,h,async stages=>{
      await Promise.all(stages.map(st=>st.prepare([],encoder??{width:w,height:h},encoder)));
    }).finally(()=>{this.warming=undefined;});
    this.warming.catch(()=>{}); // withStages discards failed pages and retries at use
  }
  /** Exports serialize access to the encoder pool. Preview has its own page. */
  async withStages<T>(count:number,w:number,h:number,fn:(stages:Stage[])=>Promise<T>):Promise<T>{
    const previous=this.queue;
    let release!:()=>void;
    this.queue=new Promise<void>(resolve=>{release=resolve;});
    await previous;
    try{
      if(this.pool.some(s=>s.w!==w||s.h!==h||s.page.isClosed()))
        await Promise.all(this.pool.splice(0).map(s=>s.close()));
      while(this.pool.length>Math.max(count,2))await this.pool.pop()!.close();
      const missing=Math.max(0,count-this.pool.length);
      if(missing){
        const results=await Promise.allSettled(Array.from({length:missing},()=>this.newStage(w,h)));
        for(const result of results)if(result.status==="fulfilled")this.pool.push(result.value);
        for(const result of results)if(result.status==="rejected")throw result.reason;
      }
      return await fn(this.pool.slice(0,count));
    }catch(e){
      await Promise.all(this.pool.splice(0).map(r=>r.close()));
      throw e;
    }finally{release();}
  }
  static async get(): Promise<Renderer> {
    if (!shared) shared = new Renderer();
    return shared;
  }
  static async closeShared(): Promise<void> {
    if (shared) await shared.close();
    shared = null;
  }

  private launch(){
    return this.browser??=this.files.start().then(async()=>{
      const executablePath=process.env.CUE_CHROMIUM_PATH||undefined;
      const instance=await chromium.launch({headless:true,channel:executablePath?undefined:"chromium",executablePath,args:CHROMIUM_ARGS});
      instance.once("disconnected",()=>{this.browser=undefined;this.main=null;});
      return instance;
    }).catch(e=>{this.browser=undefined;throw e;});
  }

  /** A fresh stage page (own context) sized to the stage. */
  async newStage(w: number, h: number, transparent = false): Promise<Stage> {
    const [browser,js]=await Promise.all([this.launch(),pageBundle()]);
    const jsUrl = this.files.serve("/cue-page.js", js, "text/javascript");
    const htmlUrl = this.files.serve("/stage.html", `<!doctype html><html><head><meta charset="utf-8"></head><body><script src="${jsUrl}"></script></body></html>`, "text/html; charset=utf-8");
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => process.stderr.write(`[stage] ${e.message}\n`));
    page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") process.stderr.write(`[stage ${m.type()}] ${m.text()}${m.location()?.url ? ` (${m.location().url})` : ""}\n`); });
    await page.goto(htmlUrl,{waitUntil:"domcontentloaded"});
    const st = new Stage(page, w, h);
    st.sinkId = crypto.randomBytes(8).toString("hex");
    this.files.sinks.set(st.sinkId, (b) => st.onSink(b));
    page.once("close",()=>this.files.sinks.delete(st.sinkId));
    await page.evaluate(([url]) => (window as unknown as { __cueSink: (u: string) => Promise<void> }).__cueSink(url), [`ws://127.0.0.1:${this.files.port}/sink?id=${st.sinkId}`] as const);
    if (transparent) await (await st.cdp()).send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
    return st;
  }

  /** A plain page (own context) for helper work: code_to_layers layout, extract_brand. Close via page.context().close(). */
  async rawPage(w: number, h: number): Promise<Page> {
    const browser = await this.launch();
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
    // functions serialized into page.evaluate may carry esbuild keepNames helpers (tsx); make them no-ops in the page
    await ctx.addInitScript("globalThis.__name = (f) => f;");
    return ctx.newPage();
  }

  async stage(w: number, h: number): Promise<Stage> {
    if (!this.main || this.main.w !== w || this.main.h !== h) {
      if (this.main) await this.main.close();
      this.main = await this.newStage(w, h, true);
    }
    return this.main;
  }

  async renderJpeg(scene: FrameScene, q = 92): Promise<Buffer> {
    const st = await this.stage(scene.w, scene.h);
    await st.frame(scene);
    return st.jpeg(q);
  }
  async renderPng(scene: FrameScene): Promise<Buffer> {
    const st = await this.stage(scene.w, scene.h);
    await st.frame(scene);
    return st.png();
  }
  async measure(scene: FrameScene): Promise<MeasuredNode[]> {
    const st = await this.stage(scene.w, scene.h);
    await st.layout(scene);
    return st.measure();
  }

  async close(): Promise<void> {
    await this.warming?.catch(()=>{});
    await Promise.all(this.pool.splice(0).map(r=>r.close()));
    if(this.browser)await (await this.browser).close();
    await this.files.stop();
  }
}

// ───────────────────────────── media context ─────────────────────────────

/** The probe cache owns both file identity and natural dimensions. */
type VideoSize=(file:string)=>Promise<{w:number;h:number}>;
export async function mediaDims(root: string, project: Project,videoSize?:VideoSize): Promise<Map<string, { w: number; h: number }>> {
  const out = new Map<string, { w: number; h: number }>();
  const videos=new Set<string>();
  const srcs = new Set<string>();
  const add = (s?: string) => { if (s && !/^https?:/.test(s)) srcs.add(s); };
  const visit = (items: Project["shots"][number]["items"]) => walkItems(items, (it) => {
    if (it.type === "video" || it.type === "image") add(it.src);
    if(it.type==="video")videos.add(it.src);
    for (const f of it.fills ?? []) if (f.type === "image") add(f.image?.src);
  });
  for (const s of project.shots) { visit(s.items); if (typeof s.background === "object" && s.background.mode === "image") add(s.background.src); }
  for (const c of project.comps) for (const s of c.shots) visit(s.items);
  for (const c of project.components) visit([c.root]);
  if (typeof project.stage.background === "object") { const b = project.stage.background as { mode?: string; src?: string }; if (b.mode === "image") add(b.src); }
  const queue=[...srcs];
  await Promise.all(Array.from({length:Math.min(4,queue.length)},async()=>{
    for(let src=queue.shift();src;src=queue.shift()){
      const f=assetPath(root,src);
      if(!fs.existsSync(f))continue;
      if(videoSize&&videos.has(src)){
        const {w,h}=await videoSize(f);
        out.set(src,{w,h});continue;
      }
      const info=await probe(f);
      out.set(src,{w:info.width??1,h:info.height??1});
    }
  }));
  return out;
}

/** Base media context (no video frames prepared). */
export async function baseMedia(r: Renderer, root: string, project: Project,videoSize?:VideoSize): Promise<MediaCtx> {
  await r.files.start();
  const dims = await mediaDims(root, project,videoSize);
  return {
    url: (abs) => r.files.url(abs)+"?v="+fileKey(abs),
    asset: (src) => assetPath(root, src),
    dims: (src) => dims.get(src) ?? { w: 1, h: 1 },
    videoFrame: (item) => { throw new Error(`frame not prepared for ${item.id}`); },
  };
}

/**
 * Scene builder for stills: dry-runs the build to learn which exact video frames are visible, extracts them with
 * ffmpeg (cached), then builds again with those frames.
 */
export async function stillScene(r: Renderer, root: string, project: Project, build: (sc: SceneCtx) => FrameScene, extra: Partial<SceneCtx> = {}): Promise<FrameScene> {
  const base = await baseMedia(r, root, project);
  const {MatteQueue}=await import("../media/matte.js");
  const queue=new MatteQueue();
  const reqs: Array<{ item: VideoItem; src_ms: number; piece: number }> = [];
  build({ project, direct:true, media: { ...base, matteFrame:queue.request, videoFrame: (item, src_ms, piece) => { reqs.push({ item, src_ms: Math.round(src_ms), piece }); return "about:blank"; } }, ...extra });
  const frames = new Map<string, string>();
  const maxDim = Math.max(project.stage.width, project.stage.height);
  for (const q of reqs) {
    const f = assetPath(root, q.item.src);
    if (!fs.existsSync(f)) throw new Error(`missing asset for item "${q.item.id}": ${q.item.src}`);
    frames.set(`${q.item.src}@${q.src_ms}`, r.files.url(await extractStill(root, f, q.src_ms, maxDim)));
  }
  const packets=await queue.prepare(root,base.asset);
  const media: MediaCtx = { ...base, matteFrame:(item,ms)=>"packet:"+base.url(packets.get(queue.request(item,ms))!.file), videoFrame: (item, src_ms) => frames.get(`${item.src}@${Math.round(src_ms)}`) ?? "about:blank" };
  return {...build({ project, media, direct:true, ...extra }), compiled:extra.direct!==false};
}
