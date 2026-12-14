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
import { TOOLS, callTool, shutdown } from "../src/tools.js";
import { startPreview } from "../src/preview/server.js";
import { REPO, TALK, CAFE } from "./proof-project.js";

const exec = promisify(execFile);
const TOOL_NAMES = [
  "project_init", "project_read", "media_hear", "media_scenes", "edit_apply", "cut_silences", "edit_undo",
  "measure_frame", "explain_pose", "check_sync", "render_still", "render_filmstrip", "render_waveform", "preview_serve", "export_mp4",
];
let root = "";

/* eslint-disable @typescript-eslint/no-explicit-any */
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cue-surface-"));
  await callTool("project_init", { path: root });
  fs.mkdirSync(path.join(root, "assets", "test-onto"), { recursive: true });
  for (const f of [TALK, CAFE]) fs.symlinkSync(path.join(REPO, f), path.join(root, f));
});
afterAll(async () => { await shutdown(); fs.rmSync(root, { recursive: true, force: true }); });

describe("tool surface", () => {
  it("defines every plan.md tool exactly once", () => {
    expect(TOOLS.map((t) => t.name)).toEqual(TOOL_NAMES);
  });

  it("CLI lists tools and reports an atomic edit failure with its op index", async () => {
    const bin = path.join(REPO, "bin", "cue.js");
    const list = JSON.parse((await exec("node", [bin, "tools"], { cwd: REPO })).stdout);
    expect(list.map((t: any) => t.name)).toEqual(TOOL_NAMES);
    const ops = [
      { op: "add_shot", ref: "s", shot: { id: "s", duration_ms: 1000 } },
      { op: "add_item", shot_id: "$s", item: { id: "t", type: "text", start_ms: 0, end_ms: 1000, x: 0, y: 0, content: "x", size: 40, color: "#fff" } },
      { op: "add_item", shot_id: "$nope", item: { id: "t2", type: "box", start_ms: 0, end_ms: 1000, x: 0, y: 0 } },
    ];
    const r = await exec("node", [bin, "edit_apply", "--project", root, "--json", JSON.stringify({ ops })], { cwd: REPO }).catch((e) => e);
    expect(r.code).toBe(1);
    const body = JSON.parse(r.stdout);
    expect(body).toMatchObject({ ok: false, op_index: 2, op: "add_item", rolled_back: true });
    const p = JSON.parse(fs.readFileSync(path.join(root, "project.json"), "utf8"));
    expect(p.shots).toEqual([]);
  }, 60_000);

  it("MCP server lists the same tools with JSON schemas and calls them", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await server.connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(TOOL_NAMES);
    const ea = tools.find((t) => t.name === "edit_apply")!;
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
    await callTool("edit_apply", { project: root, measure: false, ops: [
      { op: "add_shot", ref: "s", shot: { id: "talk", duration_ms: 8000 } },
      { op: "add_item", shot_id: "$s", item: { id: "v", type: "video", src: TALK, start_ms: 0, end_ms: 8000, x: 0, y: 0, w: 1080, h: 1920, trim_start_ms: 4000 } },
      { op: "add_item", shot_id: "$s", item: { id: "late", type: "text", start_ms: 7000, end_ms: 8000, x: 200, y: 400, content: "late", size: 50, color: "#fff" } },
    ] });
    const r = (await callTool("cut_silences", { project: root, shot_id: "talk", item_id: "v", min_pause_ms: 400, pad_ms: 60 })) as any;
    expect(r.changed).toBe(true);
    expect(r.segments.length).toBeGreaterThan(2);
    expect(r.new_shot_duration_ms).toBe(8000 - r.removed_ms);
    // segments are back-to-back on the shot clock and skip the pauses on the source clock
    for (let i = 1; i < r.segments.length; i++) {
      expect(r.segments[i].start_ms).toBe(r.segments[i - 1].end_ms);
      expect(r.segments[i].trim_start_ms).toBeGreaterThan(r.segments[i - 1].trim_end_ms);
    }
    const p = ((await callTool("project_read", { project: root, skip_assets: true })) as any).project;
    // "late" started at shot 7000 ms = source 11000 ms; it must land where that source moment now plays
    const seg = r.segments.find((g: any) => g.trim_start_ms <= 11000 && 11000 < g.trim_end_ms);
    const late = p.shots[0].items.find((i: any) => i.id === "late");
    if (seg) expect(late.start_ms).toBe(seg.start_ms + (11000 - seg.trim_start_ms));
    expect(late.start_ms).toBeLessThan(7000);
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
  it("serves stage + scene JSON + frames and hot-reloads on project.json change", async () => {
    const pv = await startPreview(root, 0);
    try {
      const meta = await (await fetch(`${pv.url}project`)).json();
      expect(meta.total_duration_ms).toBe(8000);
      expect((await fetch(`${pv.url}stage.html`)).status).toBe(200);
      expect((await fetch(`${pv.url}`)).headers.get("content-type")).toContain("text/html");
      const scene = await (await fetch(`${pv.url}scene?t=1000`)).json();
      const vid = scene.layers[0].items.find((n: any) => n.id === "v");
      const frame = await fetch(new URL(vid.url, pv.url));
      expect(frame.status).toBe(200);
      expect(frame.headers.get("content-type")).toBe("image/jpeg");
      const ws = new WebSocket(`ws://127.0.0.1:${pv.port}/ws`);
      const reload = new Promise<any>((resolve) => ws.on("message", (d) => { const m = JSON.parse(String(d)); if (m.type === "reload") resolve(m); }));
      await new Promise((r) => ws.on("open", r));
      await callTool("edit_apply", { project: root, measure: false, ops: [{ op: "update_shot", shot_id: "talk", set: { duration_ms: 6000 } }] });
      const msg = await reload;
      expect(msg.version).toBeGreaterThan(meta.version);
      expect((await (await fetch(`${pv.url}project`)).json()).total_duration_ms).toBe(6000);
      ws.close();
    } finally {
      await pv.close();
    }
  }, 60_000);
});
