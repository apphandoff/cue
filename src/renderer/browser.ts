// cue v0.2 — persistent headless Chromium with HTML-in-Canvas + WebGL2, a token-gated localhost file server, the
// esbuild-bundled page runtime, CDP frame capture, and the media context (asset URLs, probed dims, exact video frames).
import {AvcGop} from "../media/gop.js";
import {serveRange,type SourceRange} from "../media/range-stream.js";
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
  private decoders=new Map<string,SourceRange>();
  private wss: WebSocketServer | null = null;
  /** binary frame sinks: stage id → resolver queue (pixels streamed page → node over a local WebSocket) */
  readonly sinks = new Map<string, (b: Buffer) => void>();
  port = 0;

  async start(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/favicon.ico") { res.writeHead(204); res.end(); return; }
      if (req.method === "POST" && url.pathname === "/sink") {
        const parts: Buffer[] = [];
        req.on("data", (d: Buffer) => parts.push(d));
        req.on("end", () => { res.writeHead(204, { "access-control-allow-origin": "*" }); res.end(); this.sinks.get(url.searchParams.get("id") ?? "")?.(Buffer.concat(parts)); });
        return;
      }
      const decode=this.decoders.get(url.pathname);
      if(decode)return serveRange(res,decode);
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

  mediaStream(args:SourceRange){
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

let bundle: string | null = null;
/** Bundle the page runtime (page.ts + gl.ts + shaders) once per process. */
export async function pageBundle(): Promise<string> {
  if (bundle) return bundle;
  const prebuilt = path.join(HERE, "page.bundle.js");
  const src = fs.existsSync(path.join(HERE, "page.ts")) ? path.join(HERE, "page.ts") : null;
  if (!src && fs.existsSync(prebuilt)) return (bundle = fs.readFileSync(prebuilt, "utf8"));
  const esbuild = await import("esbuild");
  const r = await esbuild.build({ entryPoints: [src ?? path.join(HERE, "page.js")], bundle: true, write: false, format: "iife", platform: "browser", target: "chrome120", external: ["playwright", "node:*"], logLevel: "silent", minify: false });
  bundle = r.outputFiles[0].text;
  return bundle;
}

/** Leave native backend selection to Chromium except on platforms with a preferred ANGLE path. */
export function angleArgs(platform: NodeJS.Platform, override?: string): string[] {
  const backend = override?.trim() || (platform === "win32" ? "d3d11" : platform === "darwin" ? "metal" : undefined);
  return backend ? [`--use-angle=${backend}`] : [];
}

export const CHROMIUM_ARGS = [
  "--enable-blink-features=CanvasDrawElement", ...angleArgs(process.platform, process.env.CUE_ANGLE_BACKEND), "--force_high_performance_gpu", "--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader",
  "--font-render-hinting=none", "--disable-lcd-text", "--force-color-profile=srgb", "--hide-scrollbars", "--disable-background-timer-throttling",
  "--disable-frame-rate-limit", "--disable-gpu-vsync", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
];

/** One stage page (viewport = stage size) running the cue page runtime. */
export class Stage {
  cdp!: CDPSession;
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
    const s = await this.cdp.send("Page.captureScreenshot", { format: "jpeg", quality, optimizeForSpeed: true, clip: { x: 0, y: 0, width: this.w, height: this.h, scale: 1 } });
    return Buffer.from(s.data, "base64");
  }
  async png(): Promise<Buffer> {
    const s = await this.cdp.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: this.w, height: this.h, scale: 1 } });
    return Buffer.from(s.data, "base64");
  }
  /** 16-bit RGB (or RGBA) little-endian of the last frame (float pipeline, no 8-bit quantization). */
  async read16(alpha: boolean): Promise<Buffer> {
    const b64 = await this.page.evaluate(([a, wa]) => (window as unknown as { __cueRead16: (a: boolean, w: boolean) => string }).__cueRead16(a, wa), [alpha, alpha] as const);
    return Buffer.from(b64, "base64");
  }
  async read8(): Promise<Buffer> {
    const b64 = await this.page.evaluate(() => (window as unknown as { __cueRead8: () => string }).__cueRead8());
    return Buffer.from(b64, "base64");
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
  /** raw RGBA8 of the last frame (top row first), via GPU readPixels + binary WebSocket */
  async rgba8(): Promise<Buffer> {
    const got = this.nextSink();
    await this.page.evaluate(() => (window as unknown as { __cuePush: (k: number) => void }).__cuePush(8));
    return got;
  }
  /** raw 16-bit RGB (or RGBA) little-endian of the last frame (float pipeline, no 8-bit quantization) */
  async raw16(alpha: boolean): Promise<Buffer> {
    const got = this.nextSink();
    await this.page.evaluate((a) => (window as unknown as { __cuePush: (k: number) => void }).__cuePush(a ? 64 : 48), alpha);
    return got;
  }
  // The socket callback consumes one complete encoded access unit. A local
  // file descriptor imposes backpressure without an unbounded write queue.
  private descriptor?: number;
  private avc?:AvcGop;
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
      this.avc=cfg.kind==="avc"?new AvcGop(this.descriptor,cfg.width,cfg.height,cfg.fps):undefined;
      this.onSink=b=>{
        this.encReceived++;
        if(!this.sinkError)try{
          if(this.avc)this.avc.push(b);
          else for(let n=0;n<b.length;){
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
  async frameEnc(scene: FrameScene): Promise<void> {
    await this.page.evaluate((s) => (window as unknown as { __cueFrameEnc: (x: unknown) => Promise<unknown> }).__cueFrameEnc(s), scene as unknown as Record<string, unknown>);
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
      this.avc?.finish();
      return n;
    }finally{
      this.encReceived=0;
      this.onSink=this.rawSink;
      this.encWait=null;
      if(this.descriptor!==undefined)fs.closeSync(this.descriptor);
      this.descriptor=undefined;
      this.avc=undefined;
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
  private browser: Browser | null = null;
  private main: Stage | null = null;
  readonly files: FileServer;
  private ownFiles: boolean;
  private pool:Renderer[]=[];
  private queue:Promise<void>=Promise.resolve();
  /** Exports serialize access to the encoder pool. Preview has its own page. */
  async withStages<T>(count:number,w:number,h:number,fn:(stages:Stage[])=>Promise<T>):Promise<T>{
    const previous=this.queue;
    let release!:()=>void;
    this.queue=new Promise<void>(resolve=>{release=resolve;});
    await previous;
    try{
      while(this.pool.length<count)this.pool.push(new Renderer(this.files));
      while(this.pool.length>Math.max(count,2))await this.pool.pop()!.close();
      const stages=await Promise.all(this.pool.slice(0,count).map(b=>b.stage(w,h)));
      return await fn(stages);
    }catch(e){
      await Promise.all(this.pool.splice(0).map(r=>r.close()));
      throw e;
    }finally{release();}
  }
  /** pass a FileServer to share one asset/sink server between several browser processes (parallel export) */
  constructor(files?: FileServer) { this.files = files ?? new FileServer(); this.ownFiles = !files; }

  static async get(): Promise<Renderer> {
    if (!shared) shared = new Renderer();
    return shared;
  }
  static async closeShared(): Promise<void> {
    if (shared) await shared.close();
    shared = null;
  }

  private async launch(): Promise<Browser> {
    await this.files.start();
    if (this.browser) return this.browser;
    const executablePath = process.env.CUE_CHROMIUM_PATH || undefined;
    try {
      this.browser = await chromium.launch({ headless: true, channel: executablePath ? undefined : "chromium", executablePath, args: CHROMIUM_ARGS });
    } catch (e) {
      throw new Error(`could not launch Chromium (run \`npx playwright install chromium\` or set CUE_CHROMIUM_PATH): ${(e as Error).message.split("\n")[0]}`);
    }
    return this.browser;
  }

  /** A fresh stage page (own context) sized to the stage. */
  async newStage(w: number, h: number, transparent = false): Promise<Stage> {
    const browser = await this.launch();
    const js = await pageBundle();
    const jsUrl = this.files.serve("/cue-page.js", js, "text/javascript");
    const htmlUrl = this.files.serve("/stage.html", `<!doctype html><html><head><meta charset="utf-8"></head><body><script src="${jsUrl}"></script></body></html>`, "text/html; charset=utf-8");
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => process.stderr.write(`[stage] ${e.message}\n`));
    page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") process.stderr.write(`[stage ${m.type()}] ${m.text()}${m.location()?.url ? ` (${m.location().url})` : ""}\n`); });
    await page.goto(htmlUrl);
    await page.waitForFunction(() => (window as unknown as { __cueReady?: boolean }).__cueReady === true);
    const st = new Stage(page, w, h);
    st.sinkId = crypto.randomBytes(8).toString("hex");
    this.files.sinks.set(st.sinkId, (b) => st.onSink(b));
    page.once("close",()=>this.files.sinks.delete(st.sinkId));
    await page.evaluate(([url]) => (window as unknown as { __cueSink: (u: string) => Promise<void> }).__cueSink(url), [`ws://127.0.0.1:${this.files.port}/sink?id=${st.sinkId}`] as const);
    st.cdp = await ctx.newCDPSession(page);
    if (transparent) await st.cdp.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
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
    await Promise.all(this.pool.splice(0).map(r=>r.close()));
    await this.browser?.close().catch(() => undefined);
    this.browser = null; this.main = null;
    if (this.ownFiles) await this.files.stop();
  }
}

// ───────────────────────────── media context ─────────────────────────────

/** The probe cache owns both file identity and natural dimensions. */
export async function mediaDims(root: string, project: Project): Promise<Map<string, { w: number; h: number }>> {
  const out = new Map<string, { w: number; h: number }>();
  const srcs = new Set<string>();
  const add = (s?: string) => { if (s && !/^https?:/.test(s)) srcs.add(s); };
  const visit = (items: Project["shots"][number]["items"]) => walkItems(items, (it) => {
    const a = it as unknown as Record<string, unknown>;
    if (it.type === "video" || it.type === "image") add(it.src);
    for (const f of it.fills ?? []) if (f.type === "image") add(f.image?.src);
    void a;
  });
  for (const s of project.shots) { visit(s.items); if (typeof s.background === "object" && s.background.mode === "image") add(s.background.src); }
  for (const c of project.comps) for (const s of c.shots) visit(s.items);
  for (const c of project.components) visit([c.root]);
  if (typeof project.stage.background === "object") { const b = project.stage.background as { mode?: string; src?: string }; if (b.mode === "image") add(b.src); }
  for (const src of srcs) {
    const f = assetPath(root, src);
    if (!fs.existsSync(f)) continue;
    const info = await probe(f);
    const d = { w: info.width ?? 1, h: info.height ?? 1 };
    out.set(src, d);
  }
  return out;
}

/** Base media context (no video frames prepared). */
export async function baseMedia(r: Renderer, root: string, project: Project,layoutOnly=false): Promise<MediaCtx> {
  await r.files.start();
  const dims = await mediaDims(root, project);
  const masks=new Map<string,string>();
  const sources:VideoItem[]=[];
  for(const s of [...project.shots,...project.comps.flatMap(c=>c.shots)])walkItems(s.items,it=>{
    if(it.type==="video"&&(it.cutout?.mode==="person"||it.cutout?.mode==="object")&&!it.hidden)sources.push(it);
  });
  if(!layoutOnly&&sources.length){
    const {prepareMatte}=await import("../media/matte.js");
    for(const item of sources) {
      const result=await prepareMatte(root,item,project.stage.fps,assetPath(root,item.src));
      masks.set(item.id,result.matte_src);
    }
  }
  return {
    masks,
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
  if (extra.signals === undefined) extra = { ...extra, signals: await signalBus(r, root, project) };
  const reqs: Array<{ item: VideoItem; src_ms: number; piece: number }> = [];
  build({ project, direct:true, media: { ...base, videoFrame: (item, src_ms, piece) => { reqs.push({ item, src_ms: Math.round(src_ms), piece }); return "about:blank"; } }, ...extra });
  const frames = new Map<string, string>();
  const maxDim = Math.max(project.stage.width, project.stage.height);
  for (const q of reqs) {
    const f = assetPath(root, q.item.src);
    if (!fs.existsSync(f)) throw new Error(`missing asset for item "${q.item.id}": ${q.item.src}`);
    frames.set(`${q.item.src}@${q.src_ms}`, r.files.url(await extractStill(root, f, q.src_ms, maxDim)));
  }
  const media: MediaCtx = { ...base, videoFrame: (item, src_ms) => frames.get(`${item.src}@${Math.round(src_ms)}`) ?? "about:blank" };
  return {...build({ project, media, direct:true, ...extra }), compiled:extra.direct!==false};
}

/** The project's signal bus (bind_signal + spectrum layers), loaded for rendering; null when nothing is bound. */
export async function signalBus(r: Renderer, root: string, project: Project): Promise<import("../media/signals.js").SignalBus | null> {
  void r;
  const { SignalBus } = await import("../media/signals.js");
  const hasSpectrum = JSON.stringify(project.shots).includes('"spectrum"') || JSON.stringify(project.comps).includes('"spectrum"');
  if (!SignalBus.bindingsOf(project).length && !hasSpectrum) return null;
  const bus = new SignalBus(root, project, (src) => assetPath(root, src));
  let mix: Promise<string | null> | null = null;
  const getMix = () => (mix ??= import("../media/audio.js").then((a) => a.mixAudio(root, project, { codec: "pcm" })).then((m) => m?.path ?? null));
  await bus.load(getMix);
  await bus.loadSpectra(getMix);
  return bus;
}
