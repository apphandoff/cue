// Verify the rendered coverage, including interactions between independently composited plates.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTool, shutdown } from "../src/tools.js";

const project = fs.mkdtempSync(path.join(os.tmpdir(), "cue-pixels-"));
const width = 480, height = 320;
const cue = (name: string, args: Record<string, unknown>) => callTool(name, { project, ...args });

beforeAll(() => callTool("project_init", { path: project, width, height, fps: 30, background: "#000000" }).then(() => undefined));
afterAll(async () => {
  await shutdown();
  fs.rmSync(project, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
});

async function pixels(shot_id: string, time_ms: number) {
  const output_path = path.join(project, shot_id + time_ms + ".png");
  await cue("render_stills", { shot_id, time_ms, output_path });
  const image = await sharp(output_path).removeAlpha().raw().toBuffer();
  return (x: number, y: number) => image[(y * width + x) * 3];
}

describe("composited pixels", () => {
  it("keeps each reveal mask local when concurrent paths straddle a GPU plate", async () => {
    const shot_id = "strokes";
    const stroke = (id: string, y: number) => [
      { op: "add_path", shot_id, id, d: `M 30 ${y} H 450`, view_box: [0, 0, width, height], x: 0, y: 0, w: width, h: height,
        fill: "transparent", stroke_color: "#ffffff", stroke_width: 8, path_reveal: 0 },
      { op: "add_animation", item_id: id, prop: "path_reveal", start_ms: 0, end_ms: 1000, from: 0, to: 1, ease: "linear" },
    ];
    await cue("apply_edits", { measure: false, ops: [
      { op: "add_shot", ref: shot_id, id: shot_id, duration_ms: 1250 },
      ...stroke("first", 40), ...stroke("second", 80),
      { op: "add_shape", shot_id, kind: "rectangle", id: "separator", x: 0, y: 114, w: width, h: 90, fill: "#303030" },
      { op: "set_effects", item_id: "separator", effects: [{ type: "blur", params: { radius: 3 } }] },
      ...stroke("third", 240), ...stroke("fourth", 280),
    ] });
    for (const t of [300, 700]) {
      const sample = await pixels(shot_id, t);
      const tip = 30 + 420 * t / 1000;
      for (const y of [40, 80, 240, 280]) {
        expect(sample(tip - 4, y)).toBeGreaterThan(240);
        expect(sample(tip + 4, y)).toBeLessThan(10);
      }
    }
  }, 60_000);

  it("moves a normalized power window between two points on a neutral plate", async () => {
    const shot_id = "tracked";
    const track = [{ t: 0, x: 0.25, y: 0.5 }, { t: 1000, x: 0.75, y: 0.5 }];
    const window = { shape: "circle", x: 0.25, y: 0.5, w: 0.25, h: 0.375, softness: 0.2, track };
    const grade = { nodes: [{ primaries: { exposure: 1.5 }, windows: [window] }] };
    await cue("apply_edits", { measure: false, ops: [
      { op: "add_shot", ref: shot_id, id: shot_id, duration_ms: 1250 },
      { op: "add_shape", shot_id, kind: "rectangle", x: 0, y: 0, w: width, h: height, fill: "#656565" },
      { op: "set_effects", shot_id, effects: [{ type: "colorGrade", params: { grade } }] },
    ] });
    for (const t of [0, 500, 1000]) {
      const sample = await pixels(shot_id, t);
      const x = 120 + 240 * t / 1000;
      expect(sample(x, 160)).toBeGreaterThan(sample(x + 100, 160) + 40);
      expect(sample(x, 160)).toBeGreaterThan(sample(x, 80) + 40);
    }
  }, 60_000);

  it("does not count out-of-frame shutter taps as black during a camera settle", async () => {
    const shot_id = "shutter";
    await cue("apply_edits", { measure: false, ops: [
      { op: "add_shot", ref: shot_id, id: shot_id, duration_ms: 500 },
      { op: "add_shape", shot_id, kind: "rectangle", x: 0, y: 0, w: width, h: height, fill: "#ffffff" },
      { op: "set_camera_rest", shot_id, zoom: 1.25 },
      { op: "add_camera_move", shot_id, start_ms: 0, end_ms: 200, mode: "zoom", to_zoom: 1.0, ease: "expo-out" },
      { op: "set_effects", shot_id, effects: [{ type: "motionBlur", params: { shutter_angle: 320, samples: 12, camera: true } }] },
    ] });
    const sample = await pixels(shot_id, 0);
    expect(sample(0, 0)).toBeGreaterThan(250);
    expect(sample(width - 1, height - 1)).toBeGreaterThan(250);
  }, 60_000);

  it("retains half coverage exactly once for both alpha and luma mattes", async () => {
    const shot_id = "matte";
    const pair = (mode: string, y: number, fill: string) => [
      { op: "add_shape", shot_id, id: mode + "_src", kind: "rectangle", x: 120, y, w: 240, h: 100, fill },
      { op: "add_shape", shot_id, id: mode, kind: "rectangle", x: 0, y, w: width, h: 100, fill: "#ffffff" },
      { op: "set_layer_matte", item_id: mode, source_id: mode + "_src", mode },
    ];
    await cue("apply_edits", { measure: false, ops: [
      { op: "add_shot", ref: shot_id, id: shot_id, duration_ms: 1250 },
      ...pair("alpha", 40, "#ffffff80"), ...pair("luma", 180, "#808080"),
    ] });
    const sample = await pixels(shot_id, 500);
    for (const y of [90, 230]) {
      // Half coverage of white on black in the linear working space is sRGB ~188.
      expect(sample(119, y)).toBeLessThan(5);
      expect(Math.abs(sample(120, y) - 188)).toBeLessThan(4);
      expect(Math.abs(sample(240, y) - 188)).toBeLessThan(4);
      expect(sample(360, y)).toBeLessThan(5);
    }
  }, 60_000);
});
