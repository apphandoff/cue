// cue v0.1 — live preview server: same stage.html + scene resolver as export, hot reload over WebSocket.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { shotOffsets, totalDuration } from "../math.js";
import type { ImageItem, Project, VideoItem } from "../schema.js";
import { assetPath, cueDir, ensureDir, projectFile, readProject } from "../store.js";
import { extractStill } from "../media/frames.js";
import { mixAudio } from "../media/audio.js";
import { mediaDims, mimeOf, STAGE_HTML } from "../renderer/browser.js";
import { sceneAtGlobal, type MediaCtx } from "../renderer/scene.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREVIEW_HTML = path.join(HERE, "preview.html");
/** Preview frames are extracted at this max dimension (export always uses native resolution). */
const PREVIEW_MAX_DIM = 960;

export interface PreviewHandle { url: string; port: number; close(): Promise<void> }

export async function startPreview(root: string, port = 3456): Promise<PreviewHandle> {
  let project: Project = readProject(root);
  let version = 1;
  let lastError: string | null = null;
  let dims = await mediaDims(root, project);
  let audio: { version: number; file: string | null; pending?: Promise<string | null> } = { version: 0, file: null };

  const enc = (s: string) => Buffer.from(s).toString("base64url");
  const dec = (s: string) => Buffer.from(s, "base64url").toString();
  const ctx: MediaCtx = {
    frameUrl(item: VideoItem | ImageItem, srcMs: number) {
      return item.type === "video" ? `/vframe?src=${enc(item.src)}&ms=${Math.round(srcMs)}` : `/asset?src=${enc(item.src)}`;
    },
    dims: (src) => dims.get(src) ?? { w: 1, h: 1 },
    fontUrl: (src) => `/asset?src=${enc(src)}`,
  };

  const mixFor = (v: number): Promise<string | null> => {
    if (audio.version === v && audio.pending) return audio.pending;
    const out = path.join(ensureDir(cueDir(root, "cache", "preview")), `mix_${v}.m4a`);
    const pending = mixAudio(root, project, { out }).then((m) => m?.path ?? null);
    audio = { version: v, file: null, pending };
    pending.then((f) => { if (audio.version === v) audio.file = f; }).catch(() => undefined);
    return pending;
  };

  const send = (res: http.ServerResponse, code: number, body: string | Buffer, type = "application/json") => {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
    res.end(body);
  };
  const sendFile = (req: http.IncomingMessage, res: http.ServerResponse, file: string) => {
    const size = fs.statSync(file).size;
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? "");
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Number(range[2]) : size - 1;
      res.writeHead(206, { "content-type": mimeOf(file), "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes", "content-length": end - start + 1, "cache-control": "no-store" });
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { "content-type": mimeOf(file), "content-length": size, "accept-ranges": "bytes", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(res);
  };
  /** Only files the project references may be served. */
  const referenced = (src: string) => {
    const json = JSON.stringify(project);
    return json.includes(JSON.stringify(src));
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      switch (url.pathname) {
        case "/":
        case "/preview.html": return sendFile(req, res, PREVIEW_HTML);
        case "/stage.html": return sendFile(req, res, STAGE_HTML);
        case "/project":
          return send(res, 200, JSON.stringify({ version, error: lastError, stage: project.stage, total_duration_ms: totalDuration(project), shots: shotOffsets(project).map(({ id, start_ms, end_ms }) => ({ id, start_ms, end_ms })) }));
        case "/scene": {
          const t = Math.max(0, Math.min(Number(url.searchParams.get("t") ?? 0), Math.max(0, totalDuration(project) - 1)));
          return send(res, 200, JSON.stringify(sceneAtGlobal(project, t, ctx)));
        }
        case "/vframe": {
          const src = dec(url.searchParams.get("src") ?? "");
          if (!referenced(src)) return send(res, 403, "not referenced by project", "text/plain");
          const file = await extractStill(root, assetPath(root, src), Number(url.searchParams.get("ms") ?? 0), PREVIEW_MAX_DIM);
          return sendFile(req, res, file);
        }
        case "/asset": {
          const src = dec(url.searchParams.get("src") ?? "");
          if (!referenced(src)) return send(res, 403, "not referenced by project", "text/plain");
          const f = assetPath(root, src);
          if (!fs.existsSync(f)) return send(res, 404, "missing", "text/plain");
          return sendFile(req, res, f);
        }
        case "/audio": {
          const f = await mixFor(version);
          if (!f || !fs.existsSync(f)) return send(res, 204, "");
          return sendFile(req, res, f);
        }
        default: return send(res, 404, "not found", "text/plain");
      }
    } catch (e) {
      send(res, 500, JSON.stringify({ error: (e as Error).message }));
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();
  server.on("upgrade", (req, sock, head) => {
    if (!req.url?.startsWith("/ws")) { sock.destroy(); return; }
    wss.handleUpgrade(req, sock, head, (ws) => {
      clients.add(ws);
      ws.on("close", () => clients.delete(ws));
      ws.send(JSON.stringify({ type: "hello", version }));
    });
  });

  let lastHash = "";
  const hashNow = () => { try { return crypto.createHash("sha1").update(fs.readFileSync(projectFile(root))).digest("hex"); } catch { return ""; } };
  lastHash = hashNow();
  let timer: NodeJS.Timeout | null = null;
  const onChange = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      const h = hashNow();
      if (!h || h === lastHash) return;
      lastHash = h;
      try {
        project = readProject(root);
        dims = await mediaDims(root, project);
        lastError = null;
        version++;
        audio = { version: 0, file: null };
        for (const c of clients) c.send(JSON.stringify({ type: "reload", version }));
      } catch (e) {
        lastError = (e as Error).message;
        for (const c of clients) c.send(JSON.stringify({ type: "error", message: lastError }));
      }
    }, 60);
  };
  // watch the directory: writeProject renames a tmp file over project.json, which drops file watchers.
  const watcher = fs.watch(root, (_ev, name) => { if (name === "project.json") onChange(); });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const actual = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${actual}/`,
    port: actual,
    async close() {
      watcher.close();
      for (const c of clients) c.terminate();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
