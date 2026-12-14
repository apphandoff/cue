// v0.2 motion physics: springs, multi-knot Béziers with jumps, keyframe fitting, stagger, bindings, camera rig, pieces, signals.
import { describe, expect, it } from "vitest";
import {
  applyBinding, cameraAt, ease, fitKeyframes, knotEase, laneAt, monotoneCubic, poseAt, shakeOffset, springEase, staggerOffsets,
  type SignalSampler,
} from "../src/math.js";
import { analyzePcm, processTrack } from "../src/media/signals.js";
import { migrateProject, ProjectSchema, type Binding, type Item, type Shot } from "../src/schema.js";

describe("springs", () => {
  it("designer springs land exactly and overshoot with bounce", () => {
    const s = { bounce: 0.5, bounces: 2 };
    expect(springEase(s, 0, 600)).toBeCloseTo(0, 6);
    expect(springEase(s, 1, 600)).toBe(1);
    let peak = 0;
    for (let p = 0; p <= 1; p += 0.01) peak = Math.max(peak, springEase(s, p, 600));
    expect(peak).toBeGreaterThan(1.05);
    // side "under" never crosses the target
    for (let p = 0; p < 1; p += 0.01) expect(springEase({ ...s, side: "under" }, p, 600)).toBeLessThanOrEqual(1 + 1e-9);
    // bounce 0 is critically damped: monotone
    let prev = -1;
    for (let p = 0; p <= 1; p += 0.02) { const v = springEase({ bounce: 0 }, p, 600); expect(v).toBeGreaterThanOrEqual(prev - 1e-9); prev = v; }
  });
  it("physics springs follow stiffness/damping/mass in real time", () => {
    const soft = springEase({ stiffness: 60, damping: 8, mass: 1 }, 0.2, 1000);
    const stiff = springEase({ stiffness: 400, damping: 30, mass: 1 }, 0.2, 1000);
    expect(stiff).toBeGreaterThan(soft);
    expect(springEase({ stiffness: 170, damping: 26 }, 1, 800)).toBe(1);
    expect(ease({ spring: { stiffness: 170, damping: 10 } }, 0.5, 800)).not.toBeCloseTo(ease({ spring: { stiffness: 170, damping: 10 } }, 0.5, 2000), 3);
  });
});

describe("multi-knot béziers", () => {
  it("pass through knots and honour jump_y discontinuities", () => {
    const knots = [{ x: 0.5, y: 0.8 }];
    expect(knotEase(knots, 0.5)).toBeCloseTo(0.8, 5);
    expect(knotEase(knots, 0)).toBeCloseTo(0, 6);
    expect(knotEase(knots, 1)).toBeCloseTo(1, 6);
    const jumpy = [{ x: 0, y: 0 }, { x: 0.5, y: 0.2, jump_y: 0.7 }, { x: 1, y: 1 }];
    expect(knotEase(jumpy, 0.4999)).toBeLessThan(0.25);
    expect(knotEase(jumpy, 0.5001)).toBeGreaterThan(0.69);
  });
  it("is reachable through ease() and named presets", () => {
    const presets = { house: [0.2, 0.9, 0.1, 1] as [number, number, number, number] };
    expect(ease({ preset: "house" }, 0.5, 1000, presets)).toBeCloseTo(ease([0.2, 0.9, 0.1, 1], 0.5), 9);
    expect(() => ease({ preset: "nope" }, 0.5, 1000, presets)).toThrow(/unknown easing preset/);
  });
});

describe("set_keyframes fitter", () => {
  it("fits 2..2000 samples within tolerance with far fewer keys", () => {
    const samples = Array.from({ length: 2000 }, (_, i) => ({ t: i * 5, v: 400 + 120 * Math.sin(i / 90) + 30 * Math.sin(i / 17) }));
    const r = fitKeyframes(samples, 1.5);
    expect(r.maxError).toBeLessThanOrEqual(1.5);
    expect(r.keys.length).toBeLessThan(400);
    for (const s of samples.filter((_, i) => i % 37 === 0)) expect(Math.abs(monotoneCubic(r.keys, s.t) - s.v)).toBeLessThanOrEqual(1.5 + 1e-6);
    expect(fitKeyframes([{ t: 0, v: 1 }, { t: 100, v: 2 }], 0.1).keys).toHaveLength(2);
  });
});

describe("stagger", () => {
  it("orders and pacings", () => {
    expect(staggerOffsets(4, 100)).toEqual([0, 100, 200, 300]);
    expect(staggerOffsets(4, 100, "reverse")).toEqual([300, 200, 100, 0]);
    const rnd = staggerOffsets(6, 50, "random", "even", 7);
    expect([...rnd].sort((a, b) => a - b)).toEqual([0, 50, 100, 150, 200, 250]);
    expect(staggerOffsets(6, 50, "random", "even", 7)).toEqual(rnd); // seeded = deterministic
    const slow = staggerOffsets(5, 100, "forward", "slow-down");
    expect(slow[4] - slow[3]).toBeGreaterThan(slow[1] - slow[0]);
  });
});

describe("signal bindings", () => {
  const b = (o: Partial<Binding>): Binding => ({ id: "b", prop: "scale", source: "rms", gain: 1, offset: 0, mode: "add", ...o }) as Binding;
  it("gain/offset/clamp and add|multiply|replace", () => {
    expect(applyBinding(1, b({ gain: 0.5 }), 0.4)).toBeCloseTo(1.2, 9);
    expect(applyBinding(2, b({ mode: "multiply", offset: 1 }), 0.5)).toBeCloseTo(3, 9);
    expect(applyBinding(9, b({ mode: "replace", clamp: [0, 0.3] }), 0.8)).toBeCloseTo(0.3, 9);
  });
  it("laneAt adds bound signals on top of the animated value (global clock)", () => {
    const it = { id: "t", type: "shape", kind: "rectangle", start_ms: 0, end_ms: 2000, x: 0, y: 0, w: 10, h: 10, scale: 1,
      bindings: [b({ id: "beat", prop: "scale", source: "beat_onsets", gain: 0.2 })] } as unknown as Item;
    const signals: SignalSampler = { sample: (_b, tg) => (tg >= 1000 && tg < 1100 ? 1 : 0) };
    expect(laneAt(it, "scale", 100, { signals, shotStart: 0 })).toBe(1);
    expect(laneAt(it, "scale", 50, { signals, shotStart: 1000 })).toBeCloseTo(1.2, 9);
    expect(poseAt(it, 50, { signals, shotStart: 1000 }).scale_x).toBeCloseTo(1.2, 9);
  });
  it("layer_prop bindings follow another layer", () => {
    const leader = { id: "lead", type: "shape", kind: "ellipse", start_ms: 0, end_ms: 1000, x: 100, y: 0, w: 10, h: 10,
      moves: [{ id: "m", prop: "x", start_ms: 0, end_ms: 1000, to_delta: 100, ease: "linear" }] } as unknown as Item;
    const follower = { id: "f", type: "shape", kind: "ellipse", start_ms: 0, end_ms: 1000, x: 0, y: 0, w: 10, h: 10,
      bindings: [b({ prop: "x", source: "layer_prop", source_item_id: "lead", source_prop: "x", mode: "replace", gain: 1 })] } as unknown as Item;
    expect(laneAt(follower, "x", 500, { lookup: (id) => (id === "lead" ? leader : null) })).toBeCloseTo(150, 6);
  });
});

describe("signal analysis", () => {
  it("bands, rms, onsets from PCM; attack/release smoothing", () => {
    const rate = 44100, n = rate * 2, pcm = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / rate, beat = t % 0.5;
      pcm[i] = Math.sin(2 * Math.PI * 50 * t) * Math.exp(-beat * 12) * 0.8 + Math.sin(2 * Math.PI * 6000 * t) * (t > 1 ? 0.2 : 0);
    }
    const a = analyzePcm(pcm, rate);
    expect(a.onsets_ms.length).toBeGreaterThanOrEqual(3);
    const mean = (arr: ArrayLike<number>, s: number, e: number) => { let x = 0; for (let i = s; i < e; i++) x += arr[i]; return x / (e - s); };
    expect(mean(a.high, 120, 190)).toBeGreaterThan(mean(a.high, 10, 90) + 0.1);
    expect(mean(a.sub, 0, 190)).toBeGreaterThan(0.1);
    const step = new Float32Array(100); step.fill(1, 50);
    const slow = processTrack(step, { smooth_ms: 0, attack_ms: 200, release_ms: 50 });
    expect(slow[55]).toBeLessThan(0.5);
    expect(slow[99]).toBeGreaterThan(0.9);
  });
});

describe("camera rig", () => {
  const st = { width: 1080, height: 1920, fps: 30 };
  const shot = (camera: unknown) => ({ id: "s", duration_ms: 3000, items: [], camera: { rest: {}, moves: [], cuts: [], ...(camera as object) } }) as unknown as Shot;
  it("per-channel timing, orbit/pan/tilt/roll/fov channels and cuts", () => {
    const s = shot({
      moves: [{ id: "m", start_ms: 0, end_ms: 1000, ease: "linear", to_orbit_y_deg: 30, to_fov_deg: 60, channels: { fov_deg: { start_ms: 500, end_ms: 1000 } } }],
      cuts: [{ id: "c", at_ms: 2000, zoom: 1.5, roll_deg: 4 }],
    });
    expect(cameraAt(s, 500, st).orbit_y_deg).toBeCloseTo(15, 6);
    expect(cameraAt(s, 500, st).fov_deg).toBeCloseTo(40, 6);
    expect(cameraAt(s, 750, st).fov_deg).toBeCloseTo(50, 6);
    expect(cameraAt(s, 1999, st).zoom).toBeCloseTo(1, 6);
    expect(cameraAt(s, 2000, st)).toMatchObject({ zoom: 1.5, roll_deg: 4 });
  });
  it("dolly / zoom / dollyzoom optics", () => {
    const at = (rest: object) => cameraAt(shot({ rest }), 0, st);
    const dolly = at({ mode: "dolly", dolly: 0.5 }), dz = at({ mode: "dollyzoom", dolly: 0.5 }), zm = at({ mode: "zoom", dolly: 0.5 }), base = at({});
    expect(dolly.perspective / dolly.distance).toBeCloseTo(4 / 3, 6); // focal plane grows as the camera moves in
    expect(dz.perspective / dz.distance).toBeCloseTo(1, 9); // focal plane keeps its size…
    expect(dz.fov_deg).toBeGreaterThan(base.fov_deg); // …while the lens widens (background stretches)
    expect(zm.distance).toBeCloseTo(base.distance, 6);
    expect(zm.zoom).toBeCloseTo(4 / 3, 6);
  });
  it("shake is deterministic, seeded and variant-specific", () => {
    const h1 = shakeOffset("handheld", 1, 1, 1234, 1, 1080), h2 = shakeOffset("handheld", 1, 1, 1234, 1, 1080);
    expect(h1).toEqual(h2);
    expect(shakeOffset("handheld", 1, 1, 1234, 2, 1080)).not.toEqual(h1);
    expect(shakeOffset("rumble", 1, 1, 1234, 1, 1080)).not.toEqual(h1);
    expect(shakeOffset("handheld", 0, 1, 1234, 1, 1080)).toMatchObject({ x: 0, y: 0 });
  });
});

describe("v0.1 migration", () => {
  it("upgrades a v0.1 project (trim/speed/freeze → pieces, version 0.2)", () => {
    const v1 = {
      version: "0.1", stage: { width: 1080, height: 1920, fps: 30, background: "#000" },
      shots: [{ id: "s", duration_ms: 2000, camera: { rest: { x: 0, y: 0, zoom: 1, rotation_deg: 0 }, moves: [] }, items: [
        { id: "v", type: "video", src: "assets/a.mp4", start_ms: 0, end_ms: 2000, x: 0, y: 0, trim_start_ms: 500, speed: 2, muted: true },
      ] }],
      sounds: [],
    };
    const p = ProjectSchema.parse(migrateProject(v1));
    expect(p.version).toBe("0.2");
    const v = p.shots[0].items[0] as { pieces: Array<{ src_in_ms: number; speed?: number }>; audio?: { muted?: boolean } };
    expect(v.pieces[0]).toMatchObject({ src_in_ms: 500, speed: 2 });
    expect(v.audio?.muted).toBe(true);
  });
});
