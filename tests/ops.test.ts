// Atomic batches on disk: $refs, rollback with exact op index, validation errors, undo, and ripple semantics.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { applyOps, editApply, opReference } from "../src/ops.js";
import { listHistory, readProject, undo, writeProject } from "../src/store.js";
import { ProjectSchema, type Project, type VideoItem } from "../src/schema.js";
import { soundStart, totalDuration, videoSourceMs } from "../src/math.js";
import { fakeOracle } from "./fixtures.js";

let root: string;
const blank = (): Project => ProjectSchema.parse({ version: "0.2", stage: { width: 1080, height: 1920, fps: 30, background: "#0B0D12" }, shots: [] });
const oracle = fakeOracle;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cue-ops-"));
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets", "pic.png"), "not-really-a-png");
  fs.writeFileSync(path.join(root, "assets", "talk.mp4"), "not-really-a-video");
  writeProject(root, blank());
});

const hookOps = [
  { op: "add_shot", ref: "s1", duration_ms: 2000, background: "#111111" },
  { op: "add_frame", ref: "card", shot_id: "$s1", x: 90, y: 700, w: 900, h: 400, fill: "#1b1f2a", radius: 32 },
  { op: "add_text", ref: "hook", shot_id: "$s1", parent_id: "$card", content: "Stop scrolling", x: 40, y: 40, size: 96, color: "#fff" },
  { op: "add_move", ref: "rise", item_id: "$hook", prop: "y", start_ms: 0, end_ms: 400, from_delta: 60, ease: "snap" },
  { op: "add_animation", id: "fadein", item_id: "$hook", prop: "opacity", start_ms: 0, end_ms: 300, from_delta: -1, ease: "linear" },
];

describe("apply_edits", () => {
  it("creates and animates via $ref bindings in one batch", async () => {
    const r = await editApply(root, hookOps, { oracle });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.applied).toBe(5);
    expect(Object.keys(r.refs)).toEqual(["s1", "card", "hook", "rise"]);
    const p = readProject(root);
    const card = p.shots[0].items[0] as unknown as { children: { id: string; moves: { id: string }[] }[] };
    expect(card.children[0].id).toBe(r.refs.hook);
    expect(card.children[0].moves.map((m) => m.id)).toEqual([r.refs.rise, "fadein"]);
    expect(r.modified_shots).toEqual([r.refs.s1]);
  });

  it("accepts camelCase args", async () => {
    const r = await applyOps(blank(), [{ op: "add_shot", ref: "s", durationMs: 1200 }, { op: "add_text", shotId: "$s", content: "hi", fontAxes: { wght: 700 }, letterSpacing: -1 }], { oracle });
    expect(r.project.shots[0].duration_ms).toBe(1200);
    expect(r.project.shots[0].items[0]).toMatchObject({ letter_spacing: -1, font_axes: { wght: 700 } });
  });

  it("rejects an overlapping lane block, names both blocks, and rolls back the whole batch", async () => {
    const r = await editApply(root, [...hookOps, { op: "add_move", id: "wobble", item_id: "$hook", prop: "y", start_ms: 300, end_ms: 800, to_delta: 10, ease: "linear" }], { oracle });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.op_index).toBe(5);
    expect(r.error).toMatch(/wobble/);
    expect(r.error).toMatch(/overlap/);
    expect(readProject(root).shots).toHaveLength(0);
    expect(listHistory(root)).toHaveLength(0);
  });

  it("rolls back on a bad op mid-batch and reports the exact op index", async () => {
    const r = await editApply(root, [
      { op: "add_shot", ref: "s", duration_ms: 1000 },
      { op: "add_text", shot_id: "$s", content: "ok", size: 40, color: "#fff" },
      { op: "update_item", item_id: "does_not_exist", set: { x: 5 } },
    ], { oracle });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.op_index).toBe(2);
    expect(r.error).toContain('"does_not_exist"');
    expect(readProject(root).shots).toEqual([]);
  });

  it("rejects schema violations, unknown refs, unknown ops (with suggestions), missing assets and duplicate ids", async () => {
    await expect(applyOps(blank(), [{ op: "add_shot", duration_ms: -5 }])).rejects.toThrow(/op\[0\].*duration_ms/);
    await expect(applyOps(blank(), [{ op: "add_text", shot_id: "$nope", content: "x" }])).rejects.toThrow(/\$nope/);
    await expect(applyOps(blank(), [{ op: "add_shott", duration_ms: 5 }])).rejects.toThrow(/add_shot/);
    const withShot = [{ op: "add_shot", id: "s", duration_ms: 1000 }];
    await expect(applyOps(blank(), [...withShot, { op: "add_image", shot_id: "s", src: "assets/missing.png" }], { root, oracle })).rejects.toThrow(/op\[1\].*assets\/missing.png/);
    expect((await applyOps(blank(), [...withShot, { op: "add_image", shot_id: "s", src: "assets/pic.png" }], { root, oracle })).applied).toBe(2);
    await expect(applyOps(blank(), [...withShot, { op: "add_shot", id: "s", duration_ms: 5 }])).rejects.toThrow(/duplicate id "s"|exists/);
    await expect(applyOps(blank(), [...withShot, { op: "set_effects", shot_id: "s", effects: [{ type: "bloom", params: { glitter: 1 } }] }])).rejects.toThrow(/bloom has no param "glitter"/);
    await expect(applyOps(blank(), [...withShot, { op: "add_camera_move", shot_id: "s", start_ms: 0, end_ms: 500, to_zoom: 1.2 }, { op: "add_camera_move", shot_id: "s", start_ms: 200, end_ms: 900, to_zoom: 1.4 }])).rejects.toThrow(/op\[2\].*overlap/);
  });

  it("dry_run validates without writing; op reference is generated from schemas", async () => {
    const r = await editApply(root, hookOps, { oracle, dry_run: true });
    expect(r.ok).toBe(true);
    expect(readProject(root).shots).toHaveLength(0);
    const ref = opReference("add_camera_move") as Record<string, { args: { properties: Record<string, unknown> } }>;
    expect(Object.keys(ref.add_camera_move.args.properties)).toEqual(expect.arrayContaining(["to_orbit_y_deg", "shake_variant", "channels"]));
  });
});

describe("ripple semantics", () => {
  const talk = async () => {
    const r = await applyOps(blank(), [
      { op: "add_shot", ref: "a", duration_ms: 1000 },
      { op: "add_shot", ref: "t", duration_ms: 20000 },
      { op: "add_shot", ref: "c", duration_ms: 1500 },
      { op: "add_video", ref: "v", shot_id: "$t", src: "assets/talk.mp4" },
      { op: "add_sound", ref: "hit", src: "assets/sfx/hit.wav", anchor_shot_id: "$t", anchor_offset_ms: 7000 },
      { op: "add_sound", ref: "out", src: "assets/sfx/out.wav", start_ms: 21500 },
      { op: "add_marker", ref: "mk", at_ms: 21600, label: "outro" },
    ], { oracle });
    return r;
  };

  it("remove_silences cuts pauses, ripples the shot, anchored SFX, later sounds and markers", async () => {
    const base = await talk();
    const { v, hit, out, t } = base.refs;
    const before = base.project;
    const r = await applyOps(before, [{ op: "remove_silences", item_id: v, sensitivity: 0.5, min_pause_ms: 450, padding_ms: 100 }], { oracle });
    const p = r.project;
    // fake pauses: 4300–6100 and 11500–13200 → minus 100 ms padding each side = 1600 + 1500 = 3100 ms removed
    const shot = p.shots.find((s) => s.id === t)!;
    expect(shot.duration_ms).toBe(20000 - 3100);
    const vid = shot.items[0] as VideoItem;
    expect(vid.pieces).toHaveLength(3);
    expect(vid.end_ms).toBe(shot.duration_ms);
    // the frame after the first cut is the source frame right after the pause
    expect(videoSourceMs(vid, 4400)).toBe(6000);
    // the anchored hit at 7000 (source 7000 → after the first cut) moves 1600 ms earlier
    expect(soundStart(p, p.sounds.find((s) => s.id === hit)!)).toBe(1000 + 7000 - 1600);
    // later global sound + marker shift by the whole removed length
    expect(p.sounds.find((s) => s.id === out)!.start_ms).toBe(21500 - 3100);
    expect(p.markers[0].at_ms).toBe(21600 - 3100);
    expect(totalDuration(p)).toBe(totalDuration(before) - 3100);
  });

  it("remove_shot ripples later global sounds and drops anchored ones", async () => {
    const base = await talk();
    const r = await applyOps(base.project, [{ op: "remove_shot", shot_id: base.refs.t }], { oracle });
    expect(r.project.sounds.map((s) => s.id)).toEqual([base.refs.out]);
    expect(r.project.sounds[0].start_ms).toBe(1500);
  });

  it("split_layer bakes animation so nothing jumps at the cut", async () => {
    const r = await applyOps(blank(), [
      { op: "add_shot", ref: "s", duration_ms: 2000 },
      { op: "add_shape", ref: "b", shot_id: "$s", kind: "rectangle", x: 0, y: 0, w: 100, h: 100, fill: "#fff" },
      { op: "add_move", item_id: "$b", prop: "x", start_ms: 0, end_ms: 1000, to_delta: 500, ease: "ease-in-out" },
      { op: "split_layer", ref: "tail", item_id: "$b", at_ms: 400 },
    ], { oracle });
    const { poseAt } = await import("../src/math.js");
    const items = r.project.shots[0].items;
    const head = items.find((i) => i.id === r.refs.b)!, tail = items.find((i) => i.id === r.refs.tail)!;
    expect(head.end_ms).toBe(400);
    expect(tail.start_ms).toBe(400);
    expect(poseAt(tail, 400).x).toBeCloseTo(poseAt(head, 399.999).x, 1);
    expect(poseAt(tail, 1000).x).toBeCloseTo(500, 3);
  });
});

describe("edit_undo", () => {
  it("restores the previous project.json snapshot, one step at a time", async () => {
    const r1 = await editApply(root, hookOps, { oracle });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const r2 = await editApply(root, [{ op: "set_text_content", item_id: r1.refs.hook, content: "Changed" }], { oracle });
    expect(r2.ok).toBe(true);
    expect(listHistory(root)).toHaveLength(2);
    const u1 = undo(root);
    const p1 = readProject(root);
    expect((p1.shots[0].items[0] as unknown as { children: { content: string }[] }).children[0].content).toBe("Stop scrolling");
    expect(u1.remaining).toBe(1);
    undo(root);
    expect(readProject(root).shots).toEqual([]);
    expect(() => undo(root)).toThrow(/snapshot/);
  });
});
