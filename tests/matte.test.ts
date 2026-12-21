import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { run } from "../src/media/ffprobe.js";
import { extractStill } from "../src/media/frames.js";
import { extractMatte, MatteFilter, type MatteBackend } from "../src/media/matte.js";
import { angleArgs } from "../src/renderer/browser.js";
import type { VideoItem } from "../src/schema.js";
import { callTool } from "../src/tools.js";

const raw = { temporal_smooth: 0, erode_px: 0, feather_px: 0 };

describe("ANGLE selection", () => {
  it("prefers native D3D11/Metal and leaves Linux and other platforms on auto", () => {
    expect(angleArgs("win32")).toEqual(["--use-angle=d3d11"]);
    expect(angleArgs("darwin")).toEqual(["--use-angle=metal"]);
    expect(angleArgs("linux")).toEqual([]);
    expect(angleArgs("freebsd")).toEqual([]);
    expect(angleArgs("win32", " swiftshader ")).toEqual(["--use-angle=swiftshader"]);
    expect(angleArgs("linux", " ")).toEqual([]);
  });
});

describe("portrait matte", () => {
  it("requires one source and validates all edge dials before loading any model", async () => {
    const project = "never-created";
    for (const a of [{}, { file: "f", item_id: "i" }, { file: "f", fps: 0 }, { file: "f", start_ms: -1 },
      { item_id: "i", temporal_smooth: 1 }, { item_id: "i", erode_px: 4.1 }, { file: "f", feather_px: -0.1 }]) {
      await expect(callTool("extract_matte", { project, ...a })).rejects.toThrow();
    }
    await expect(callTool("extract_matte", { project, backend: "api", file: "f" })).rejects.toThrow(/backend/);
  });

  it("filters the native alpha without accumulating erosion between repeated samples", () => {
    const values=(buf:Buffer)=>Array.from(new Uint16Array(buf.buffer,buf.byteOffset,buf.length/2));
    const edge = Float32Array.of(0, 1, 1, 1, 0);
    const choke = new MatteFilter(5, 1, { ...raw, erode_px: 0.5 });
    expect(values(choke.apply(edge))).toEqual([0, 32768, 65535, 32768, 0]);
    expect(values(choke.apply(edge))).toEqual([0, 32768, 65535, 32768, 0]);
    const soft = values(new MatteFilter(5, 1, { ...raw, feather_px: 1 }).apply(edge));
    expect(soft[0]).toBeGreaterThan(0);
    expect(soft[0]).toBeLessThan(soft[1]);
    expect(soft[1]).toBeLessThan(soft[2]);
    expect(soft[0]).toEqual(soft[4]);
  });

  it("keeps stills, exports and masks on the same native frame through a non-grid trim, a hold and reversal", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cue-matte-"));
    try {
      // Every native frame has its own grey level. A one-frame error changes it by at least 8.
      const src = path.join(root, "clock.mp4");
      await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=128x64:d=1:r=25,geq=lum=16+8*N:cb=128:cr=128",
        "-an", "-c:v", "libx264", "-crf", "1", "-pix_fmt", "yuv420p", src]);
      const backend: MatteBackend = {
        id: "grey-v1", name: "grey",
        async segment(rgb, w, h) { return new Float32Array(w * h).fill(rgb[0] / 255); },
      };
      const opts = { ...raw, fps: 30, start_ms: 53, end_ms: 453 };
      const m = await extractMatte(root, src, opts, undefined, backend);
      expect(m).toMatchObject({ width: 128, height: 64, fps: 30, frames: 12, duration_ms: 400, cached: false, backend: "grey" });
      expect(m.matte_src).toMatch(/^\.cue\/cache\/mattes\/[0-9a-f]{64}\.mkv$/);
      const file = path.join(root, m.matte_src);
      const levels = async (f: string) => (await run("ffmpeg", ["-v", "error", "-i", f, "-vf", "scale=1:1", "-pix_fmt", "gray", "-f", "rawvideo", "-"])).stdout;
      const pixels = await levels(file);
      expect(pixels).toHaveLength(12);
      const luma = async (image: string) => (await sharp(image).greyscale().raw().toBuffer())[0];
      for (let i = 0; i < pixels.length; i++) {
        const t = Math.round(i * 1000 / 30);
        const still = await luma(await extractStill(root, src, opts.start_ms + t));
        expect(Math.abs(still - pixels[i])).toBeLessThan(4);
      }
      const item = { id: "clip", type: "video", src, x: 0, y: 0, start_ms: 700, end_ms: 1100,
        pieces: [{ src_in_ms: 53, src_out_ms: 453 }] } as VideoItem;
      const aligned = await extractMatte(root, src, { ...raw, fps: 30 }, item, backend);
      expect(aligned).toEqual({ ...m, cached: true });
      // A one-ms trim can have the same rounded frame count. The precise span still belongs in the key.
      const trimmed = await extractMatte(root, src, { ...opts, end_ms: 454 }, undefined, backend);
      expect(trimmed).toMatchObject({ frames: 12, duration_ms: 401, cached: false });
      expect(trimmed.matte_src).not.toBe(m.matte_src);
      const revised = { ...backend, id: "grey-v2" };
      const changed = await extractMatte(root, src, opts, undefined, revised);
      expect(changed.matte_src).not.toBe(m.matte_src);
      expect(changed.cached).toBe(false);
      expect(await extractMatte(root, src, opts, undefined, revised)).toEqual({ ...changed, cached: true });
      item.pieces = [{ src_in_ms: 80, hold_ms: 100 }, { src_in_ms: 160, src_out_ms: 760, reversed: true, speed: 2 }];
      const edit = await extractMatte(root, src, { ...raw, fps: 30 }, item, backend);
      const p = await levels(path.join(root, edit.matte_src));
      expect(p).toHaveLength(12);
      expect([...p.subarray(0, 3)]).toEqual([p[0], p[0], p[0]]);
      for (let i = 4; i < 12; i++) expect(p[i]).toBeLessThan(p[i - 1]);
      fs.writeFileSync(file, "truncated");
      expect((await extractMatte(root, src, opts, undefined, backend)).cached).toBe(false);
      const bad = { ...backend, id: "bad", async segment(): Promise<Float32Array> { throw new Error("inference failed"); } };
      await expect(extractMatte(root, src, opts, undefined, bad)).rejects.toThrow(/inference failed/);
      expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".tmp."))).toEqual([]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 60_000);
});
