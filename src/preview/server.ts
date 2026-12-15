// cue v0.2 — live preview server: background draft renders through the export GPU pipeline, served to a <video>
// element with Range support (smooth, seekable playback with audio); hot reload over WebSocket on every edit.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { shotOffsets, totalDuration } from "../math.js";
import type { Project } from "../schema.js";
import { assetPath, cueDir, ensureDir, projectFile, readProject } from "../store.js";
import { exportVideo } from "../media/export.js";
import { mimeOf } from "../renderer/browser.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREVIEW_HTML = path.join(HERE, "preview.html");

export interface PreviewHandle { url: string; port: number; close(): Promise<void> }

export async function startPreview(root: string, port = 3456): Promise<PreviewHandle> {
  let project: Project = readProject(root);
  let version = 1;
  let lastError: string | null = null;
  // draft renders (same GPU pipeline as export, 720p, parallel workers); newest finished render is served to <video>
  let video: { version: number; file: string } | null = null;
  let rendering: number | null = null;
  let queued = false;
  const notify = (msg: object) => { for (const c of clients) c.send(JSON.stringify(msg)); };
  const renderLatest = async (): Promise<void> => {
    if (rendering !== null) { queued = true; return; }
    const v = version;
    rendering = v;
    try {
      const out = path.join(ensureDir(cueDir(root, "cache", "preview")), `preview_${v}.mp4`);
      await exportVideo(root, project, { output_path: out, quality: "draft", codec: "mp4", normalize_audio: true });
      const old = video?.file;
      video = { version: v, file: out };
      if (old && old !== out) fs.rmSync(old, { force: true });
      lastError = null;
      notify({ type: "reload", version, video_version: v });
    } catch (e) {
      lastError = (e as Error).message;
      notify({ type: "error", message: lastError });
    } finally {
      rendering = null;
      if (queued) { queued = false; void renderLatest(); }
    }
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
        case "/project":
          return send(res, 200, JSON.stringify({ version, video_version: video?.version ?? null, rendering: rendering !== null, error: lastError, stage: project.stage, total_duration_ms: totalDuration(project), shots: shotOffsets(project).map(({ id, start_ms, end_ms }) => ({ id, start_ms, end_ms })) }));
        case "/video": {
          if (!video || !fs.existsSync(video.file)) return send(res, 204, "");
          return sendFile(req, res, video.file);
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
        lastError = null;
        version++;
        for (const c of clients) c.send(JSON.stringify({ type: "reload", version }));
        void renderLatest();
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
  void renderLatest();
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
