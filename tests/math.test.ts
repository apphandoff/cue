import { describe, expect, it } from "vitest";
import {
  EASING_BEZIERS, activeAt, cameraAt, cubicBezier, ease, evalLane, explainPose, findLaneOverlaps,
  poseAt, shotOffsets, totalDuration, videoSourceMs,
} from "../src/math.js";
import { ProjectSchema, type Item, type Move, type Shot } from "../src/schema.js";
import {fitRect} from "../src/renderer/scene.js";
import {apertures,sourceWindow} from "../src/media/decode.js";

it("unions shared samples and keeps an even chroma apron at native density",()=>{
  const key="a".repeat(64),url="cue-frame://"+key+"/0/";
    const windows=apertures([[{url:url+"left",size:3300,visible:[.25,.25,.5,.75]},
      {url:url+"right",size:500,visible:[.5,.25,.75,.75]},
      {url:url+"hold:print",size:600,visible:[0,0,1,1]}]],1920);
    expect(windows.get(key+"/hold")!.bounds).toEqual([0,0,1,1]);
    const region=windows.get(key)!;
  expect(region.size).toBe(1920);
  const win=sourceWindow(region.bounds,3840,2160)!;
  expect(win.filter).toBe("crop=1928:1088:956:536,");
  expect(win.crop).toEqual([956/3840,536/2160,1928/3840,1088/2160]);
  expect(sourceWindow([0,0,1,1],3840,2160)).toBeUndefined();
});

it("matches a source landmark across apertures without revealing trimmed pixels",()=>{
  for(const [w,h] of [[1080,1920],[1920,1080],[900,900]]){
    const r=fitRect(2000,1000,w,h,"cover",{left:.1,right:.1},{focus_x:.375,focus_y:.5,screen:[.42,.36],zoom:2});
    expect(r.left+.4*r.width).toBeCloseTo(.42*w);
    expect(r.top+.5*r.height).toBeCloseTo(.36*h);
  }
  const edge=fitRect(2000,1000,500,1000,"cover",{left:.1},{focus_x:0,focus_y:.5,screen:[1,.5],zoom:1});
  expect(edge.left).toBe(-200);
  expect(fitRect(2000,1000,500,1000,"contain",{},{focus_x:.5,focus_y:1,screen:[0,0],zoom:1}).top).toBe(0);
});

const mv = (m: Partial<Move> & Pick<Move, "id" | "prop" | "start_ms" | "end_ms">): Move => ({ ease: "linear", ...m }) as Move;

describe("easing curves", () => {
  it("defines the 12 bezier presets (19 presets with the 7 function curves)", () => {
    expect(Object.keys(EASING_BEZIERS)).toHaveLength(12);
    for (const e of ["hold", "smooth", "expo-in", "expo-out", "expo-in-out", "bounce", "elastic"]) { expect(ease(e as never, 0)).toBe(0); expect(ease(e as never, 1)).toBe(1); }
    expect(EASING_BEZIERS).toMatchObject({
      linear: [0, 0, 1, 1],
      "ease-in": [0.42, 0, 1, 1],
      "ease-out": [0, 0, 0.58, 1],
      "ease-in-out": [0.42, 0, 0.58, 1],
      snap: [0.16, 1, 0.3, 1],
      "snap-in": [0.7, 0, 0.84, 0],
      "snap-out": [0.22, 1, 0.36, 1],
      overshoot: [0.34, 1.45, 0.64, 1],
    });
  });

  const all = ["linear", "ease-in", "ease-out", "ease-in-out", "snap", "snap-in", "snap-out", "overshoot", "hold"] as const;
  it.each(all)("%s hits exact endpoints and clamps outside 0..1", (e) => {
    expect(ease(e, 0)).toBe(0);
    expect(ease(e, 1)).toBe(1);
    expect(ease(e, -3)).toBe(0);
    expect(ease(e, 7)).toBe(1);
  });

  it("linear is identity", () => {
    for (const p of [0.1, 0.25, 0.5, 0.9]) expect(ease("linear", p)).toBeCloseTo(p, 6);
  });
  it("ease-in is slow then fast, ease-out the reverse, ease-in-out symmetric", () => {
    expect(ease("ease-in", 0.5)).toBeCloseTo(0.3153, 3);
    expect(ease("ease-out", 0.5)).toBeCloseTo(0.6847, 3);
    expect(ease("ease-in-out", 0.5)).toBeCloseTo(0.5, 5);
    expect(ease("ease-in-out", 0.25) + ease("ease-in-out", 0.75)).toBeCloseTo(1, 5);
  });
  it("snap / snap-out launch fast (>80% done at 30% time)", () => {
    expect(ease("snap", 0.3)).toBeGreaterThan(0.8);
    expect(ease("snap-out", 0.3)).toBeGreaterThan(0.8);
  });
  it("snap-in accelerates sharply into the cut (<10% done at half time)", () => {
    expect(ease("snap-in", 0.5)).toBeLessThan(0.1);
  });
  it("overshoot goes past 1 then settles", () => {
    let peak = 0;
    for (let p = 0; p <= 1; p += 0.01) peak = Math.max(peak, ease("overshoot", p));
    expect(peak).toBeGreaterThan(1.05);
    expect(peak).toBeLessThan(1.2);
  });
  it("hold is a step function (0 until the end)", () => {
    expect(ease("hold", 0.999)).toBe(0);
    expect(ease("hold", 1)).toBe(1);
  });
  it("custom cubic-bezier matches the solver and is monotonic for monotonic curves", () => {
    const c: [number, number, number, number] = [0.25, 0.1, 0.25, 1];
    let prev = 0;
    for (let p = 0; p <= 1.0001; p += 0.05) {
      const v = ease(c, p);
      expect(v).toBeCloseTo(cubicBezier(...c, Math.min(1, p)), 9);
      expect(v).toBeGreaterThanOrEqual(prev - 1e-9);
      prev = v;
    }
  });
});

describe("delta / pin lanes", () => {
  it("rest value when there are no blocks", () => {
    expect(evalLane(540, [], 999).final).toBe(540);
  });
  it("delta entrance: holds start before the block, eases to rest, holds after", () => {
    const b = [mv({ id: "in", prop: "y", start_ms: 200, end_ms: 600, from_delta: 80, to_delta: 0 })];
    expect(evalLane(900, b, 0).final).toBe(980);
    expect(evalLane(900, b, 400).final).toBeCloseTo(940, 6);
    expect(evalLane(900, b, 600).final).toBe(900);
    expect(evalLane(900, b, 5000).final).toBe(900);
  });
  it("deltas stay relative when the rest value (layout) shifts", () => {
    const b = [mv({ id: "nudge", prop: "x", start_ms: 0, end_ms: 100, to_delta: 30 })];
    expect(evalLane(100, b, 100).final).toBe(130);
    expect(evalLane(400, b, 100).final).toBe(430);
  });
  it("chained deltas build on the previous block's end value", () => {
    const b = [
      mv({ id: "a", prop: "x", start_ms: 0, end_ms: 100, to_delta: 50 }),
      mv({ id: "b", prop: "x", start_ms: 200, end_ms: 300, to_delta: 20 }),
    ];
    expect(evalLane(0, b, 150).final).toBe(50);
    expect(evalLane(0, b, 250).final).toBe(60);
    expect(evalLane(0, b, 400).final).toBe(70);
  });
  it("pin: true overrides with an absolute target regardless of rest", () => {
    const b = [mv({ id: "p", prop: "x", start_ms: 0, end_ms: 100, pin: true, to: 540 })];
    expect(evalLane(10, b, 100).final).toBe(540);
    expect(evalLane(9999, b, 100).final).toBe(540);
    expect(evalLane(0, b, 50).final).toBe(270);
  });
  it("a delta after a pin builds on the pinned value", () => {
    const b = [
      mv({ id: "p", prop: "x", start_ms: 0, end_ms: 100, pin: true, to: 500 }),
      mv({ id: "d", prop: "x", start_ms: 100, end_ms: 200, to_delta: -100 }),
    ];
    expect(evalLane(0, b, 200).final).toBe(400);
  });
  it("hold blocks jump at end_ms (zero-length hold jumps at start_ms)", () => {
    const b = [mv({ id: "h", prop: "opacity", start_ms: 500, end_ms: 500, to_delta: -1, ease: "hold" })];
    expect(evalLane(1, b, 499).final).toBe(1);
    expect(evalLane(1, b, 500).final).toBe(0);
  });
  it("detects overlapping blocks on the same prop and names both ids", () => {
    const errs = findLaneOverlaps([
      mv({ id: "a", prop: "x", start_ms: 0, end_ms: 300 }),
      mv({ id: "b", prop: "x", start_ms: 200, end_ms: 400 }),
      mv({ id: "c", prop: "y", start_ms: 0, end_ms: 400 }),
    ], "item t");
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain('"a"');
    expect(errs[0]).toContain('"b"');
    expect(findLaneOverlaps([mv({ id: "a", prop: "x", start_ms: 0, end_ms: 300 }), mv({ id: "b", prop: "x", start_ms: 300, end_ms: 400 })], "t")).toEqual([]);
  });
  it("poseAt combines uniform scale with scale_x/scale_y", () => {
    const item = {
      id: "t", type: "box", start_ms: 0, end_ms: 1000, x: 10, y: 20, w: 100, h: 50, scale_x: 2,
      moves: [mv({ id: "s", prop: "scale", start_ms: 0, end_ms: 100, from_delta: -0.5, to_delta: 0 })],
    } as Item;
    expect(poseAt(item, 0).scale_x).toBeCloseTo(1, 6);
    expect(poseAt(item, 100).scale_x).toBe(2);
    expect(poseAt(item, 100).scale_y).toBe(1);
  });
});

describe("camera", () => {
  const shot = {
    id: "s", duration_ms: 3000, items: [],
    camera: {
      rest: { x: 0, y: 0, zoom: 1 },
      moves: [
        { id: "push", start_ms: 0, end_ms: 1000, to_zoom: 1.2, ease: "linear" },
        { id: "pan", start_ms: 1000, end_ms: 2000, to_x: 100, to_zoom: 1.1, ease: "linear" },
      ],
      cuts: [],
    },
  } as unknown as Shot;
  const st = { width: 1080, height: 1920, fps: 30 };
  it("chained camera moves ease from the previous value", () => {
    expect(cameraAt(shot, 0, st).zoom).toBe(1);
    expect(cameraAt(shot, 500, st).zoom).toBeCloseTo(1.1, 6);
    expect(cameraAt(shot, 1000, st).zoom).toBeCloseTo(1.2, 6);
    expect(cameraAt(shot, 1500, st)).toMatchObject({ x: 50 });
    expect(cameraAt(shot, 1500, st).zoom).toBeCloseTo(1.15, 6);
    expect(cameraAt(shot, 2500, st)).toMatchObject({ x: 100, roll_deg: 0 });
    expect(cameraAt(shot, 2500, st).zoom).toBeCloseTo(1.1, 6);
  });
});

describe("timeline", () => {
  const project = ProjectSchema.parse({
    version: "0.2",
    stage: { width: 1080, height: 1920, fps: 30, background: "#000" },
    shots: [
      { id: "a", duration_ms: 2000 },
      { id: "b", duration_ms: 3000, transition_in: { type: "crossfade", duration_ms: 400 } },
      { id: "c", duration_ms: 1000, transition_in: { type: "cut", duration_ms: 0 } },
    ],
  });
  it("transitions overlap shots and shorten the movie", () => {
    expect(shotOffsets(project).map((o) => [o.id, o.start_ms, o.end_ms])).toEqual([["a", 0, 2000], ["b", 1600, 4600], ["c", 4600, 5600]]);
    expect(totalDuration(project)).toBe(5600);
  });
  it("activeAt returns both shots + progress during a transition", () => {
    const f = activeAt(project, 1800);
    expect(f.layers.map((l) => [l.shot.id, l.local_ms])).toEqual([["a", 1800], ["b", 200]]);
    expect(f.transition).toMatchObject({ type: "crossfade", progress: 0.5 });
    expect(activeAt(project, 4700).layers.map((l) => l.shot.id)).toEqual(["c"]);
  });
  it("videoSourceMs honours pieces: trim, speed, holds and reversal", () => {
    const v = (pieces: unknown[], start = 0) => ({ start_ms: start, end_ms: 99999, pieces }) as never;
    expect(videoSourceMs(v([{ src_in_ms: 1000, speed: 2 }], 100), 600)).toBe(2000);
    expect(videoSourceMs(v([{ src_in_ms: 4321, hold_ms: 2000 }]), 999)).toBe(4321);
    expect(videoSourceMs(v([{ src_in_ms: 0, src_out_ms: 500 }, { src_in_ms: 2000, src_out_ms: 3000 }]), 900)).toBe(2400);
    expect(videoSourceMs(v([{ src_in_ms: 1000, src_out_ms: 2000, reversed: true }]), 250)).toBe(1750);
  });
});

describe("explain_pose", () => {
  const item = {
    id: "hook", type: "text", content: "hi", size: 80, color: "#fff", start_ms: 0, end_ms: 2000, x: 100, y: 800, opacity: 1,
    moves: [
      mv({ id: "rise", prop: "y", start_ms: 0, end_ms: 400, from_delta: 60, to_delta: 0, ease: "snap" }),
      mv({ id: "fade", prop: "opacity", start_ms: 0, end_ms: 300, from_delta: -1, to_delta: 0 }),
      mv({ id: "exit", prop: "y", start_ms: 1600, end_ms: 2000, to_delta: -40, ease: "snap-in" }),
    ],
  } as Item;
  it("reports block status, eased progress, before/after and the final value", () => {
    const r = explainPose(item, 200);
    expect(r.rest.y).toBe(800);
    expect(r.lanes.y.blocks.map((b) => b.status)).toEqual(["active", "future"]);
    expect(r.lanes.y.blocks[0]).toMatchObject({ id: "rise", before: 860, after: 800 });
    expect(r.lanes.y.blocks[0].linear_progress).toBeCloseTo(0.5, 9);
    expect(r.lanes.y.blocks[0].progress).toBeCloseTo(ease("snap", 0.5), 9);
    expect(r.lanes.y.final).toBeCloseTo(860 - 60 * ease("snap", 0.5), 9);
    expect(r.lanes.opacity.final).toBeCloseTo(2 / 3, 9);
    expect(r.lanes.y.blocks[1]).toMatchObject({ id: "exit", before: 800, after: 760 });
    const end = explainPose(item, 1999);
    expect(end.lanes.y.blocks.map((b) => b.status)).toEqual(["done", "active"]);
    expect(explainPose(item, 2500).lanes.y.final).toBe(760);
  });
  it("matches poseAt exactly", () => {
    for (const t of [0, 123, 400, 1700, 2100]) {
      const r = explainPose(item, t);
      const p = poseAt(item, t);
      expect(r.lanes.y.final).toBe(p.y);
      expect(r.lanes.opacity.final).toBe(p.opacity);
    }
  });
});
