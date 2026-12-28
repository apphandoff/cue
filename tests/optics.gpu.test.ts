import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "esbuild";
import { diskSamples } from "../src/optics/index.js";
import type * as DeviceTests from "./optics.device.js";

type Tests = typeof DeviceTests;
async function probe<T extends keyof Tests>(name: T): Promise<ReturnType<Tests[T]>> {
  const source = await build({
    entryPoints: [fileURLToPath(new URL("./optics.device.ts", import.meta.url))], write: false,
    bundle: true, globalName: "cueProbe", target: "es2022", platform: "browser", format: "iife",
  });
  const executablePath = process.env.CUE_CHROMIUM_PATH;
  const angle = process.env.CUE_ANGLE_BACKEND ?? (process.platform === "win32" ? "d3d11" : undefined);
  const browser = await chromium.launch({
    executablePath, headless: true, channel: executablePath ? undefined : "chromium",
    args: ["--enable-gpu", "--ignore-gpu-blocklist", "--force_high_performance_gpu", ...(angle ? ["--use-angle=" + angle] : [])],
  });
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: source.outputFiles[0].text });
    return await page.evaluate(id => {
      try {
        return (globalThis as unknown as { cueProbe: Tests }).cueProbe[id]();
      } catch (e) {
        throw new Error(e instanceof Error ? e.message + " " + JSON.stringify(e) + " " + e.stack : String(e));
      }
    }, name) as ReturnType<Tests[T]>;
  } finally {
    await browser.close();
  }
}

function close(a: number, b: number, tolerance = 0.001) {
  assert.ok(Math.abs(a - b) < tolerance, `${a} differs from ${b}`);
}

test("WebGL2 projects separate real-valued materials through the aperture and refuses unknown rays", async t => {
  const r = await probe("focusProbe");
  t.diagnostic(r.renderer);
  assert.equal(r.report.samples, 24);
  assert.equal(r.report.missingPixels, 0);
  assert.deepEqual(r.radii, [-6, 12]);
  assert.deepEqual(r.disks, diskSamples(24));
  assert.deepEqual(r.callback, [0, 0, 1, 1]);
  assert.deepEqual(r.sharp, r.source);
  close(r.mixed[0], 0.2);
  close(r.mixed[1], 0.375);
  close(r.mixed[3], 1);
  for (let i = 0; i < 18; i++) {
    const [red, green, blue, alpha] = r.red.slice(i * 4, i * 4 + 4);
    const expected = r.disks.filter(([dx]) => i - 8.5 < -6 * dx).length / 24;
    close(red, expected);
    close(green, 0);
    close(blue, 1 - expected);
    close(alpha, 1);
  }
  assert.equal(r.hole.code, "missing_background");
  assert.ok(r.hole.uv![0] > 0.35 && r.hole.uv![2] < 0.65);
  assert.equal(r.overscan.code, "missing_background");
  assert.equal(r.depth.code, "depth_missing");
  assert.equal(r.focus.code, "focus_uncertain");
});

test("WebGL2 lights only the additional irradiance and exposes supported and unknown rays separately", async t => {
  const r = await probe("lightProbe");
  t.diagnostic(r.renderer);
  assert.deepEqual(r.normal.map(v => v + 0), [0, 0, -1, 1]);
  assert.deepEqual(r.printedNormal, r.normal, "printed color must never emboss a planar wall");
  assert.deepEqual(r.off, [1, 0, 1, 1]);
  assert.equal(r.support, 67 * 49);
  close(r.frontal[0], 0.5 + 1 / Math.PI);
  assert.deepEqual(r.total, r.frontal);
  assert.deepEqual(r.unchanged, r.source);
  assert.equal(r.blocked[0], 0);
  assert.equal(r.clear[0], 1);
  assert.deepEqual(r.shaded, [0.5, 0.5, 0.5, 1]);
  assert.ok(r.unknown > 0 && r.unknown < 0.1);
  assert.equal(r.certain, 0);
  assert.ok(r.contact[2] > 0 && r.contact[2] < 1);
  assert.ok(r.ambient[0] > 0.5 && r.ambient[0] < r.frontal[0]);
  assert.ok(r.near[0] > r.far[0]);
  close(r.near[0] - 0.5, 2 * (r.near[1] - 0.5));
  close(r.far[0], r.moved[0]);
  assert.deepEqual(r.near, r.doubled);
  assert.equal(r.conflict.code, "normal_disagreement");
  assert.equal(r.depth.code, "depth_missing");
  assert.equal(r.cropped.missingDepth, 0);
  assert.equal(r.coincident.code, "light_coincident");
  assert.equal(r.unsupported.code, "shadow_unknown");
});

test("prepared signed half residuals preserve both edge colors and restore the renderer state even on errors", async t => {
  const r = await probe("evidenceProbe");
  t.diagnostic(r.renderer);
  for (const field of ["original", "uploaded", "splitOK", "lightOK", "focusOK", "rejectedOK"] as const) assert.equal(r[field], true, field);
  assert.equal(r.sizeError.code, "plane_extent");
  assert.equal(r.missing.code, "missing_background");
  assert.deepEqual(r.person, [0.125, 0.0625, 0.1875, 0.25]);
  assert.deepEqual(r.background, [0.125, 0.4375, 0.5625, 0.75]);
  assert.deepEqual(r.reconstructed, [0.25, 0.5, 0.75, 1]);
  assert.equal(r.depth, 1.125);
  assert.equal(r.valid, 1);
  assert.ok(r.lit[1] > r.person[1]);
});
