// cue v0.1 — persistent headless Chromium + localhost static server for stage.html, assets and frame caches.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { activeAt } from "../math.js";
import { walkItems, type ImageItem, type Project, type Shot, type VideoItem } from "../schema.js";
import { assetPath } from "../store.js";
import { probe } from "../media/ffprobe.js";
import { extractStill } from "../media/frames.js";
import { visibleMedia, type FrameScene, type MediaCtx } from "./scene.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const STAGE_HTML = path.join(HERE, "stage.html");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".json": "application/json", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".avif": "image/avif", ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff", ".woff2": "font/woff2",
  ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4",
};
export const mimeOf = (f: string) => MIME[path.extname(f).toLowerCase()] ?? "application/octet-stream";

/** Localhost-only static server: files are reachable only after being registered (no arbitrary path access). */
export class FileServer {
  private server: http.Server | null = null;
  private files = new Map<string, string>();
  private byPath = new Map<string, string>();
  port = 0;

  async start(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const file = url.pathname === "/stage.html" ? STAGE_HTML : this.files.get(url.pathname.split("/")[2] ?? "");
      if (!file || !fs.existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
      res.writeHead(200, { "content-type": mimeOf(file), "cache-control": "no-store", "access-control-allow-origin": "*" });
      fs.createReadStream(file).pipe(res);
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as { port: number }).port;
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
    await new Promise<void>((r) => this.server!.close(() => r()));
    this.server = null;
  }
}

let shared: Renderer | null = null;

/** Persistent renderer: one Chromium + one page sized exactly to the stage (deviceScaleFactor 1). */
export class Renderer {
  private browser: Browser | null = null;
  private page: Page | null = null;
  private size = "";
  readonly files = new FileServer();

  static async get(): Promise<Renderer> {
    if (!shared) shared = new Renderer();
    return shared;
  }

  static async closeShared(): Promise<void> {
    if (shared) await shared.close();
    shared = null;
  }

  async pageFor(width: number, height: number): Promise<Page> {
    await this.files.start();
    if (!this.browser) {
      const executablePath = process.env.CUE_CHROMIUM_PATH || undefined;
      try {
        this.browser = await chromium.launch({ headless: true, executablePath, args: ["--font-render-hinting=none", "--disable-lcd-text", "--force-color-profile=srgb", "--hide-scrollbars"] });
      } catch (e) {
        throw new Error(`could not launch Chromium (run \`npx playwright install chromium\` or set CUE_CHROMIUM_PATH): ${(e as Error).message.split("\n")[0]}`);
      }
    }
    const key = `${width}x${height}`;
    if (!this.page || this.size !== key) {
      if (this.page) await this.page.close();
      const ctx = await this.browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
      this.page = await ctx.newPage();
      this.page.on("pageerror", (e) => process.stderr.write(`[stage] ${e.message}\n`));
      await this.page.goto(`http://127.0.0.1:${this.files.port}/stage.html`);
      await this.page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true);
      this.size = key;
    }
    return this.page;
  }

  async render(scene: FrameScene): Promise<Page> {
    const page = await this.pageFor(scene.stage.width, scene.stage.height);
    await page.evaluate(async (s) => {
      await (window as unknown as { __renderFrame: (x: unknown) => Promise<unknown> }).__renderFrame(s);
    }, scene as unknown as Record<string, unknown>);
    return page;
  }

  async renderPng(scene: FrameScene): Promise<Buffer> {
    const page = await this.render(scene);
    return page.screenshot({ type: "png", clip: { x: 0, y: 0, width: scene.stage.width, height: scene.stage.height }, animations: "disabled", caret: "hide", scale: "css" });
  }

  async measure(scene: FrameScene): Promise<MeasuredNode[]> {
    const page = await this.render(scene);
    return page.evaluate(() => (window as unknown as { __measure: () => MeasuredNode[] }).__measure());
  }

  async close(): Promise<void> {
    await this.browser?.close().catch(() => undefined);
    this.browser = null; this.page = null; this.size = "";
    await this.files.stop();
  }
}

export interface Rect { x: number; y: number; w: number; h: number }
export interface MeasuredNode {
  id: string; type: string; rect: Rect; line_count?: number; fit_size?: number; text_rect?: Rect;
  scroll_h?: number; client_h?: number; shot: string | null; moving?: boolean;
  clip_by?: { id: string; rect: Rect };
  parent_box?: { id: string; clip: boolean; rect: Rect };
}

/** Natural dims for every media src in the project (probed once). */
export async function mediaDims(root: string, project: Project): Promise<Map<string, { w: number; h: number }>> {
  const out = new Map<string, { w: number; h: number }>();
  const srcs = new Set<string>();
  for (const s of project.shots) walkItems(s.items, (it) => { if (it.type === "video" || it.type === "image") srcs.add(it.src); });
  for (const src of srcs) {
    const f = assetPath(root, src);
    if (!fs.existsSync(f)) continue;
    const info = await probe(f);
    out.set(src, { w: info.width ?? 1, h: info.height ?? 1 });
  }
  return out;
}

/**
 * MediaCtx for stills: extracts the exact source frame of every visible video item via ffmpeg seek
 * (cached), and serves images / fonts directly.
 */
export async function stillCtx(r: Renderer, root: string, project: Project, layers: Array<{ shot: Shot; local_ms: number }>): Promise<MediaCtx> {
  await r.files.start();
  const dims = await mediaDims(root, project);
  const frames = new Map<string, string>();
  const maxDim = Math.max(project.stage.width, project.stage.height);
  const { videoSourceMs } = await import("../math.js");
  for (const l of layers) {
    for (const it of visibleMedia(l.shot, l.local_ms)) {
      const f = assetPath(root, it.src);
      if (!fs.existsSync(f)) throw new Error(`missing asset for item "${it.id}": ${it.src}`);
      if (it.type === "video") {
        const ms = Math.round(videoSourceMs(it, l.local_ms));
        frames.set(`${it.id}@${ms}`, r.files.url(await extractStill(root, f, ms, maxDim)));
      } else {
        frames.set(`${it.id}@0`, r.files.url(f));
      }
    }
  }
  return {
    frameUrl(item: VideoItem | ImageItem, srcMs: number) {
      const u = frames.get(`${item.id}@${Math.round(srcMs)}`);
      if (!u) throw new Error(`frame not prepared for ${item.id}@${Math.round(srcMs)}`);
      return u;
    },
    dims: (src) => dims.get(src) ?? { w: 1, h: 1 },
    fontUrl: (src) => r.files.url(assetPath(root, src)),
  };
}

export function layersAtGlobal(project: Project, T: number) {
  return activeAt(project, T).layers;
}
