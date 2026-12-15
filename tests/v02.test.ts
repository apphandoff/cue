// v0.2 surface: WebGL2 compilation of every program + cx_* validation, the power tools (run_script, code_to_layers,
// blueprints, extract_brand, reverse_motion, render_stills px, render_ab), bind_signal, the FFmpeg DSP rack with
// two-pass loudnorm, and pro-codec export verification.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTool, shutdown } from "../src/tools.js";
import { allPrograms } from "../src/renderer/shaders.js";
import { validateCustomGlsl, webglCompiler } from "../src/renderer/glsl.js";
import { measureLoudness, mixAudio } from "../src/media/audio.js";
import { readProject } from "../src/store.js";
import { run } from "../src/media/ffprobe.js";
import { CAFE, REPO, STUDIO, TALK, linkAsset } from "./proof-project.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let root = "";
const P = (a: Record<string, unknown>) => ({ project: root, ...a });

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cue-v02-"));
  await callTool("project_init", { path: root });
  for (const f of [TALK, CAFE, STUDIO]) linkAsset(path.join(REPO, f), path.join(root, f));
  await callTool("apply_edits", P({ measure: false, ops: [
    { op: "add_shot", ref: "s", id: "s1", duration_ms: 2000 },
    { op: "set_background", shot_id: "s1", background: { mode: "shader", preset: "silk" } },
    { op: "add_text", shot_id: "s1", id: "title", content: "Hello cue", x: 140, y: 700, w: 800, size: 110, weight: 800, color: "#ffffff", font: "Fraunces" },
  ] }));
});
afterAll(async () => { await shutdown(); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* Windows handle */ } });

describe("GPU programs", () => {
  it("compiles all built-in WebGL2 programs (16 backdrops, 34 effects, grade, core)", async () => {
    const { compile } = await webglCompiler();
    const progs = Object.entries(allPrograms());
    expect(progs.length).toBeGreaterThanOrEqual(80);
    const bad: string[] = [];
    for (const [k, src] of progs) { const e = await compile(src); if (e) bad.push(`${k}: ${e.slice(0, 200)}`); }
    expect(bad).toEqual([]);
    expect(progs.filter(([k]) => k.startsWith("bg.")).length).toBe(16);
  }, 120_000);

  it("live-validates custom GLSL ES 3.00 effects (cx_*)", async () => {
    expect(await validateCustomGlsl({ glsl: "vec4 effect(vec4 c, vec2 uv){ return vec4(c.rgb * u_amount, c.a); }", controls: [{ name: "amount", type: "float", default: 1, min: 0, max: 2 }] as never, maps: [] })).toBeNull();
    const err = await validateCustomGlsl({ glsl: "vec4 effect(vec4 c, vec2 uv){ return c * undefinedThing; }", controls: [] as never, maps: [] });
    expect(err).toMatch(/undefinedThing/);
    const r = (await callTool("create_custom_effect", P({ id: "cx_warmwash", name: "Warm wash", glsl: "vec4 effect(vec4 c, vec2 uv){ return vec4(mix(c.rgb, c.rgb * vec3(1.0, 0.8, 0.6), u_amount), c.a); }", controls: [{ name: "amount", type: "float", default: 0.5, min: 0, max: 1 }] }))) as any;
    expect(r.ok).toBe(true);
    await expect(callTool("update_custom_effect", P({ id: "cx_warmwash", glsl: "vec4 effect(vec4 c, vec2 uv){ return nope; }" }))).rejects.toThrow(/nope/);
  }, 60_000);
});

describe("power tools", () => {
  it("run_script applies batches atomically, measures the draft, and commits one undo step (or nothing on throw)", async () => {
    const before = readProject(root);
    await expect(callTool("run_script", P({ code: `async (api) => { await api.apply([{ op: "update_item", item_id: "title", set: { y: 600 } }]); throw new Error("boom"); }` }))).rejects.toThrow(/nothing committed.*boom/);
    expect(readProject(root)).toEqual(before);
    const r = (await callTool("run_script", P({ code: `const a = await api.apply([{ op: "add_text", ref: "t", shot_id: "s1", content: "Two", x: 140, y: 1000, size: 80, color: "#fff" }]); const m = await api.measure("s1", 1000); return { id: a.refs.t, n: m.items.length };`, measure: false }))) as any;
    expect(r.committed).toBe(true);
    expect(r.value.n).toBe(2);
    const u = (await callTool("edit_undo", P({}))) as any;
    expect(JSON.stringify(u.project ?? readProject(root))).not.toContain(r.value.id);
  }, 60_000);

  it("code_to_layers rebuilds Tailwind JSX as native, correctly placed layers", async () => {
    const code = `export default () => (<div className="rounded-3xl bg-indigo-600 p-8 w-[600px]"><h2 className="text-5xl font-bold text-white">Ship <em className="text-yellow-300">fast</em></h2><p className="mt-3 text-2xl text-indigo-100">Measured by Chromium.</p></div>);`;
    const r = (await callTool("code_to_layers", P({ shot_id: "s1", code, x: 240, y: 1200, w: 700, h: 400 }))) as any;
    expect(r.ok).toBe(true);
    expect(r.layer_ids.filter((x: string) => x.includes("text")).length).toBe(2);
    const p = readProject(root);
    const items = p.shots[0].items as any[];
    const frame = items.find((i) => i.id === r.layer_ids[0]);
    expect(frame).toMatchObject({ type: "box", x: 240, y: 1200, w: 600, radius: 24, fill: "#4f39f6" });
    const h2 = frame.children.find((c: any) => c.type === "text" && c.content.startsWith("Ship"));
    expect(h2.styles[0].style.color).toBe("#ffdf20");
    const m = (await callTool("render_stills", P({ shot_id: "s1", times_ms: [1500], region: { x: 200, y: 1150, w: 700, h: 400 }, layers: [frame.id] }))) as any;
    expect(m.layers[0].px).toEqual({ x: 40, y: 50, w: 600, h: m.layers[0].stage_rect.h });
    expect(m.warnings).toEqual([]);
    const ab = (await callTool("render_ab", P({ shot_id: "s1", time_ms: 1500 }))) as any;
    expect(ab.identical).toBe(false);
    expect(ab.changed_bbox.x).toBeGreaterThanOrEqual(230);
  }, 90_000);

  it("save_blueprint → list_blueprints → apply_blueprint with typed slots", async () => {
    const s = (await callTool("save_blueprint", P({ shot_id: "s1", slug: "hello-card" }))) as any;
    expect(s.slots.map((x: any) => x.type)).toContain("text");
    const list = (await callTool("list_blueprints", P({}))) as any[];
    expect(list.map((b) => b.slug)).toContain("hello-card");
    const r = (await callTool("apply_blueprint", P({ slug: "hello-card", slots: { text_1: "Hi again", duration_ms: 3000 } }))) as any;
    const p = readProject(root);
    const shot = p.shots.find((x) => x.id === r.results[0].id)!;
    expect(shot.duration_ms).toBe(3000);
    expect(JSON.stringify(shot.items)).toContain("Hi again");
    await expect(callTool("apply_blueprint", P({ slug: "hello-card", slots: { nope: 1 } }))).rejects.toThrow(/no slot "nope"/);
  }, 60_000);

  it("extract_brand reads colors, fonts, logo and a motion rulebook from a page", async () => {
    fs.writeFileSync(path.join(root, "site.html"), `<html><head><title>Acme — go</title><style>body{margin:0;background:#fbf7f2;color:#14213d;font-family:"Space Grotesk"} h1{font-family:Fraunces} a{background:#ff5a1f;color:#fff;padding:12px;transition:transform 200ms cubic-bezier(.2,.8,.2,1)}</style></head><body><header><svg class="logo" width="100" height="30"><rect width="100" height="30" fill="#ff5a1f"/></svg></header><h1>Go</h1><a href="#">Start</a><p>${"word ".repeat(200)}</p></body></html>`);
    const r = (await callTool("extract_brand", P({ url: "site.html" }))) as any;
    expect(r.brand.colors).toMatchObject({ background: "#fbf7f2", text: "#14213d", primary: "#ff5a1f" });
    expect(r.brand.fonts).toEqual({ heading: "Fraunces", body: "Space Grotesk" });
    expect(r.brand.motion).toMatchObject({ easing: [0.2, 0.8, 0.2, 1], duration_ms: 200, energy: "snappy" });
    expect(fs.existsSync(path.join(root, r.brand.logo))).toBe(true);
    expect(readProject(root).brand?.colors.primary).toBe("#ff5a1f");
  }, 60_000);

  it("reverse_motion returns cuts, pacing, palettes and runnable ops", async () => {
    const r = (await callTool("reverse_motion", P({ file: CAFE }))) as any;
    expect(r.shots.length).toBeGreaterThanOrEqual(1);
    expect(r.palette.length).toBeGreaterThan(2);
    expect(r.pacing.shot_count).toBe(r.shots.length);
    const ok = (await callTool("apply_edits", P({ ops: r.suggested.apply_edits, dry_run: true }))) as any;
    expect(ok.ok).toBe(true);
  }, 120_000);
});

describe("signals + DSP", () => {
  it("bind_signal drives an fx param from the audio bus; unbind removes it", async () => {
    await callTool("apply_edits", P({ measure: false, ops: [
      { op: "add_sound", ref: "m", id: "amb", src: CAFE, start_ms: 0 },
      { op: "set_effects", shot_id: "s1", effects: [{ id: "b1", type: "bloom", params: { intensity: 0.4 } }] },
    ] }));
    const b = (await callTool("bind_signal", P({ id: "beat_bloom", shot_id: "s1", prop: "fx:bloom.intensity:b1", source: "rms", gain: 1.5, offset: 0.2, clamp: [0, 2], smooth_ms: 60 }))) as any;
    expect(b.ok).toBe(true);
    expect(JSON.stringify(readProject(root))).toContain("beat_bloom");
    await callTool("unbind_signal", P({ binding_id: "beat_bloom" }));
    expect(JSON.stringify(readProject(root))).not.toContain("beat_bloom");
  }, 60_000);

  it("mixes through EQ / sidechain compressor / delay / reverb / automated lowpass to -14 LUFS", async () => {
    await callTool("apply_edits", P({ measure: false, ops: [
      { op: "add_sound", id: "voice", src: TALK, start_ms: 0, trim_start_ms: 5000, trim_end_ms: 9000 },
      { op: "set_audio_effects", sound_id: "amb", eq: [{ type: "highpass", freq: 80 }, { type: "peak", freq: 2500, gain_db: -3, q: 1 }], compressor: { threshold_db: -24, ratio: 4, sidechain_asset_id: "voice" }, delay: { bpm: 120, note: "1/8", feedback: 0.3, mix: 0.15, ping_pong: true }, reverb: { space: "hall", mix: 0.2 } },
      { op: "automate_audio", sound_id: "amb", lane: "filterLowpass", keys: [{ t: 0, v: 18000 }, { t: 1800, v: 600, ease: "ease-in" }] },
      { op: "set_audio_effects", sound_id: "voice", voice: { preset: "podcast", amount: 0.8 } },
    ] }));
    const mix = (await mixAudio(root, readProject(root), { loudnorm: true, codec: "pcm" }))!;
    expect(mix.filter).toMatch(/sidechaincompress/);
    expect(mix.filter).toMatch(/afir|aecho/);
    const l = await measureLoudness(mix.path);
    expect(Math.abs(l.lufs + 14)).toBeLessThanOrEqual(1);
    expect(l.true_peak_db).toBeLessThanOrEqual(-1);
    fs.rmSync(mix.path, { force: true });
  }, 120_000);
});

describe("pro codecs", () => {
  it("exports mp4 (GPU H.264) and 10-bit / alpha masters that ffprobe verifies", async () => {
    await callTool("apply_edits", P({ measure: false, ops: [{ op: "remove_sound", sound_id: "amb" }, { op: "remove_sound", sound_id: "voice" }] })).catch(() => undefined);
    for (const codec of ["mp4", "hevc-10bit", "prores-4444"]) {
      const out = path.join(root, `out_${codec}`);
      const r = (await callTool("export_video", P({ output_path: out, codec, quality: "draft" }))) as any;
      expect(r.verify.ok).toBe(true);
      const pr = JSON.parse((await run("ffprobe", ["-v", "error", "-show_streams", "-of", "json", r.path])).stdout.toString());
      const v = pr.streams.find((s: any) => s.codec_type === "video");
      expect(v.codec_name).toBe({ mp4: "h264", "hevc-10bit": "hevc", "prores-4444": "prores" }[codec]);
      if (codec !== "mp4") expect(v.pix_fmt).toMatch(/10le|12le/);
    }
  }, 300_000);
});
