// CLI + MCP surfaces, cut_silences/undo, scene detection and the live preview server.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp.js";
import { TOOLS, callTool, findTool, shutdown } from "../src/tools.js";
import { startPreview } from "../src/preview/server.js";
import { REPO, TALK, CAFE, linkAsset } from "./proof-project.js";

const exec = promisify(execFile);
/** Every tool the v0.2 plan names (Part IV §4 + Part II/III entry points). */
const PLAN_TOOLS = [
  "project_init", "project_read", "media_hear", "extract_matte", "media_scenes", "apply_edits", "get_op_reference", "edit_undo", "cut_silences",
  "measure_frame", "explain_pose", "get_shot_details", "check_sync", "render_stills", "render_ab", "render_filmstrip", "render_waveform",
  "preview_serve", "export_video", "get_brand", "update_brand", "extract_brand", "save_space", "clone_space", "bind_slots",
  "reverse_motion", "run_script", "code_to_layers", "bind_signal", "unbind_signal", "create_custom_effect", "update_custom_effect",
  "search_sounds", "search_icons",
];
const TOOL_NAMES = TOOLS.map((t) => t.name);
let root = "";

/* eslint-disable @typescript-eslint/no-explicit-any */
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cue-surface-"));
  await callTool("project_init", { path: root });
  fs.mkdirSync(path.join(root, "assets", "test-onto"), { recursive: true });
  for (const f of [TALK, CAFE]) linkAsset(path.join(REPO, f), path.join(root, f));
});
afterAll(async () => { await shutdown(); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* Windows may still hold a handle; temp dir */ } });

describe("tool surface", () => {
  it("keeps v0.2 reuse calls compatible without advertising a parallel hierarchy",()=>{
    for(const name of ["save_blueprint","list_blueprints","apply_blueprint"]){
      expect(TOOL_NAMES).not.toContain(name);
      expect(findTool(name)?.name).toBe(name);
    }
  });
  it("defines every plan tool exactly once", () => {
    for (const n of PLAN_TOOLS) expect(TOOL_NAMES).toContain(n);
    expect(new Set(TOOL_NAMES).size).toBe(TOOL_NAMES.length);
  });

  it("CLI lists tools and reports an atomic edit failure with its op index", async () => {
    const bin = path.join(REPO, "bin", "cue.js");
    const list = JSON.parse((await exec("node", [bin, "tools"], { cwd: REPO })).stdout);
    expect(list.map((t: any) => t.name)).toEqual(TOOL_NAMES);
    const ops = [
      { op: "add_shot", ref: "s", id: "s", duration_ms: 1000 },
      { op: "add_text", shot_id: "$s", id: "t", x: 0, y: 0, content: "x", size: 40, color: "#fff" },
      { op: "add_text", shot_id: "$nope", id: "t2", x: 0, y: 0, content: "y" },
    ];
    const r = await exec("node", [bin, "apply_edits", "--project", root, "--json", JSON.stringify({ ops })], { cwd: REPO }).catch((e) => e);
    expect(r.code).toBe(1);
    const body = JSON.parse(r.stdout);
    expect(body).toMatchObject({ ok: false, op_index: 2, op: "add_text" });
    const p = JSON.parse(fs.readFileSync(path.join(root, "project.json"), "utf8"));
    expect(p.shots).toEqual([]);
  }, 60_000);

  it("CLI and MCP share the extract_matte schema, real local model and cache", async () => {
    const bin = path.join(REPO, "bin", "cue.js");
    const help = JSON.parse((await exec("node", [bin, "help", "extract_matte"], { cwd: REPO })).stdout);
    expect(help.input_schema.required).toEqual(["project"]);
    expect(help.input_schema.oneOf).toEqual([{ required: ["file"] }, { required: ["item_id"] }]);
    const result = JSON.parse((await exec("node", [bin, "extract_matte", "--project", root, "--file", TALK,
      "--start-ms", "53340", "--end-ms", "53440"], { cwd: REPO })).stdout);
    expect(result).toMatchObject({ width: 1920, height: 1080, fps: 30, frames: 3, duration_ms: 100, cached: false, backend: "local" });
    // The raised hand crosses a dark window in these frames. An all-white matte,
    // a head-only cutout or an empty decode would pass a stream metadata check.
    const { stdout: pixels } = await exec("ffmpeg", ["-v", "error", "-i", path.join(root, result.matte_src),
      "-vf", "scale=512:288", "-pix_fmt", "gray", "-f", "rawvideo", "-"], { encoding: "buffer" });
    expect(pixels.length).toBe(512 * 288 * 3);
    for (let i = 0; i < 3; i++) {
      const luma = (x: number, y: number) => pixels[(i * 288 + y) * 512 + x];
      expect(luma(137, 160)).toBeGreaterThan(235); // hand
      expect(luma(225, 60)).toBeGreaterThan(235); // hair
      expect(luma(130, 60)).toBeLessThan(12); // window
    }
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    const client = new Client({ name: "test", version: "0" });
    await server.connect(a);
    await client.connect(b);
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "extract_matte")!;
      expect(tool.inputSchema.properties).toEqual(help.input_schema.properties);
      expect(tool.inputSchema.required).toEqual(help.input_schema.required);
      const args = { project: root, file: TALK, start_ms: 53340, end_ms: 53440 };
      const hit = await client.callTool({ name: "extract_matte", arguments: args });
      expect(hit.structuredContent).toEqual({ ...result, cached: true });
      expect((await client.callTool({ name: "extract_matte", arguments: { ...args, item_id: "bad" } })).isError).toBe(true);
    } finally { await client.close(); }
  }, 120_000);

  it("MCP server lists the same tools with JSON schemas and calls them", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await server.connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(TOOL_NAMES);
    const ea = tools.find((t) => t.name === "apply_edits")!;
    expect(ea.inputSchema.type).toBe("object");
    expect(Object.keys(ea.inputSchema.properties ?? {})).toContain("ops");
    const read = await client.callTool({ name: "project_read", arguments: { project: root, skip_assets: true } });
    expect(read.isError).toBeFalsy();
    expect(JSON.parse((read.content as any)[0].text).total_duration_ms).toBe(0);
    const bad = await client.callTool({ name: "explain_pose", arguments: { project: root, shot_id: "nope", item_id: "x", time_ms: 0 } });
    expect(bad.isError).toBe(true);
    await client.close();
  });
});

describe("cut_silences, undo, scenes", () => {
  it("removes long pauses from a clip, ripples the shot, and edit_undo restores it", async () => {
    await callTool("apply_edits", { project: root, measure: false, ops: [
      { op: "add_shot", ref: "s", id: "talk", duration_ms: 8000 },
      { op: "add_video", shot_id: "$s", id: "v", src: TALK, x: 0, y: 0, w: 1080, h: 1920, fit: "cover", src_in_ms: 4000 },
      { op: "add_text", shot_id: "$s", id: "late", start_ms: 7000, x: 200, y: 400, content: "late", size: 50, color: "#fff" },
    ] });
    const r = (await callTool("cut_silences", { project: root, shot_id: "talk", item_id: "v", min_pause_ms: 400, pad_ms: 60 })) as any;
    expect(r.ok).toBe(true);
    expect(r.removed_ms).toBeGreaterThan(0);
    expect(r.new_shot_duration_ms).toBe(8000 - r.removed_ms);
    const p = ((await callTool("project_read", { project: root, skip_assets: true })) as any).project;
    const v = p.shots[0].items.find((i: any) => i.id === "v");
    expect(v.pieces.length).toBeGreaterThan(1);
    const late = p.shots[0].items.find((i: any) => i.id === "late");
    expect(late.start_ms).toBeLessThan(7000); // rippled with the cut
    const u = (await callTool("edit_undo", { project: root })) as any;
    expect(u.summary.total_duration_ms).toBe(8000);
  }, 120_000);

  it("detects scene cuts in footage", async () => {
    const r = (await callTool("media_scenes", { project: root, file: CAFE, threshold: 0.3 })) as any;
    expect(Array.isArray(r.cuts_ms)).toBe(true);
    expect(r.scenes.length).toBe(r.cuts_ms.length + 1);
  }, 120_000);
});

describe("live preview", () => {
  it("renders the project to a seekable <video> (HTTP Range) and hot-reloads on project.json change", async () => {
    const pv = await startPreview(root, 0);
    try {
      const meta = await (await fetch(`${pv.url}project`)).json();
      expect(meta.total_duration_ms).toBe(8000);
      expect((await fetch(`${pv.url}`)).headers.get("content-type")).toContain("text/html");
      // wait for the background draft render
      let m = meta;
      for (let i = 0; i < 240 && (m.video_version === null || m.rendering); i++) { await new Promise((r) => setTimeout(r, 500)); m = await (await fetch(`${pv.url}project`)).json(); }
      expect(m.error).toBeNull();
      const part = await fetch(`${pv.url}video`, { headers: { range: "bytes=0-1023" } });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toMatch(/^bytes 0-1023\//);
      expect((await part.arrayBuffer()).byteLength).toBe(1024);
      const ws = new WebSocket(`ws://127.0.0.1:${pv.port}/ws`);
      const reload = new Promise<any>((resolve) => ws.on("message", (d) => { const x = JSON.parse(String(d)); if (x.type === "reload") resolve(x); }));
      await new Promise((r) => ws.on("open", r));
      await callTool("apply_edits", { project: root, measure: false, ops: [{ op: "update_shot", shot_id: "talk", set: { duration_ms: 6000 } }] });
      const msg = await reload;
      expect(msg.version).toBeGreaterThan(meta.version);
      expect((await (await fetch(`${pv.url}project`)).json()).total_duration_ms).toBe(6000);
      ws.close();
    } finally {
      await pv.close();
    }
  }, 240_000);
});
