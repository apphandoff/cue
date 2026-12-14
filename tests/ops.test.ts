import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { applyOps, editApply } from "../src/ops.js";
import { listHistory, readProject, undo, writeProject } from "../src/store.js";
import { ProjectSchema, type Project } from "../src/schema.js";

let root: string;
const blank = (): Project => ProjectSchema.parse({ version: "0.1", stage: { width: 1080, height: 1920, fps: 30, background: "#0B0D12" }, shots: [] });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cue-ops-"));
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets", "pic.png"), "not-really-a-png");
  writeProject(root, blank());
});

const hookOps = [
  { op: "add_shot", ref: "s1", shot: { duration_ms: 2000, background: "#111" } },
  { op: "add_item", ref: "card", shot_id: "$s1", item: { type: "box", start_ms: 0, end_ms: 2000, x: 90, y: 700, w: 900, h: 400, fill: "#1b1f2a", radius: 32 } },
  { op: "add_item", ref: "hook", shot_id: "$s1", parent_id: "$card", item: { type: "text", content: "Stop scrolling", start_ms: 0, end_ms: 2000, x: 40, y: 40, size: 96, color: "#fff" } },
  { op: "add_move", ref: "rise", item_id: "$hook", move: { prop: "y", start_ms: 0, end_ms: 400, from_delta: 60, to_delta: 0, ease: "snap" } },
  { op: "add_move", item_id: "$hook", move: { id: "fadein", prop: "opacity", start_ms: 0, end_ms: 300, from_delta: -1, ease: "linear" } },
];

describe("edit_apply", () => {
  it("creates and animates via $ref bindings in one batch", async () => {
    const r = await editApply(root, hookOps);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.applied).toBe(5);
    expect(r.refs).toEqual({ s1: "shot_1", card: "box_1", hook: "text_1", rise: "move_1" });
    const p = readProject(root);
    const card = p.shots[0].items[0] as { children: { id: string; moves: { id: string }[] }[] };
    expect(card.children[0].id).toBe("text_1");
    expect(card.children[0].moves.map((m) => m.id)).toEqual(["move_1", "fadein"]);
    expect(r.modified_shots).toEqual(["shot_1"]);
  });

  it("rejects an overlapping lane block, names both blocks, and rolls back the whole batch", async () => {
    const r = await editApply(root, [
      ...hookOps,
      { op: "add_move", item_id: "$hook", move: { id: "wobble", prop: "y", start_ms: 300, end_ms: 800, to_delta: 10, ease: "linear" } },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.op_index).toBe(5);
    expect(r.error).toContain('"move_1"');
    expect(r.error).toContain('"wobble"');
    expect(r.error).toContain("overlap");
    expect(readProject(root).shots).toHaveLength(0); // nothing from the batch survived
    expect(listHistory(root)).toHaveLength(0);
  });

  it("allows back-to-back blocks on one lane and parallel blocks on different lanes", () => {
    const res = applyOps(blank(), [
      ...hookOps,
      { op: "add_move", item_id: "$hook", move: { prop: "y", start_ms: 400, end_ms: 900, to_delta: -20, ease: "ease-out" } },
      { op: "add_move", item_id: "$hook", move: { prop: "scale", start_ms: 0, end_ms: 900, from_delta: -0.2, ease: "overshoot" } },
    ]);
    expect(res.applied).toBe(7);
  });

  it("rolls back on a bad op mid-batch and reports the exact op index", async () => {
    writeProject(root, blank());
    const r = await editApply(root, [
      { op: "add_shot", ref: "s", shot: { duration_ms: 1000 } },
      { op: "add_item", shot_id: "$s", item: { type: "text", content: "ok", start_ms: 0, end_ms: 1000, x: 0, y: 0, size: 40, color: "#fff" } },
      { op: "update_item", item_id: "does_not_exist", set: { x: 5 } },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.op_index).toBe(2);
    expect(r.error).toContain('item "does_not_exist" not found');
    expect(readProject(root).shots).toEqual([]);
  });

  it("rejects schema violations, unknown refs, missing assets and duplicate ids", () => {
    expect(() => applyOps(blank(), [{ op: "add_shot", shot: { duration_ms: -5 } }])).toThrow(/op\[0\].*duration_ms/);
    expect(() => applyOps(blank(), [{ op: "add_item", shot_id: "$nope", item: { type: "box", start_ms: 0, end_ms: 1, x: 0, y: 0 } }])).toThrow(/unknown ref "\$nope"/);
    const withShot = [{ op: "add_shot", shot: { id: "s", duration_ms: 1000 } }];
    expect(() => applyOps(blank(), [...withShot, { op: "add_item", shot_id: "s", item: { type: "image", src: "assets/missing.png", start_ms: 0, end_ms: 1000, x: 0, y: 0 } }], root)).toThrow(/op\[1\].*asset not found: assets\/missing.png/);
    expect(applyOps(blank(), [...withShot, { op: "add_item", shot_id: "s", item: { type: "image", src: "assets/pic.png", start_ms: 0, end_ms: 1000, x: 0, y: 0 } }], root).applied).toBe(2);
    expect(() => applyOps(blank(), [...withShot, { op: "add_shot", shot: { id: "s", duration_ms: 5 } }])).toThrow(/duplicate id "s"/);
    expect(() => applyOps(blank(), [...withShot, { op: "explode", shot_id: "s" }])).toThrow(/op\[1\]/);
    expect(() => applyOps(blank(), [...withShot, { op: "add_item", shot_id: "s", item: { type: "text", start_ms: 0, end_ms: 10, x: 0, y: 0, size: 10, color: "#fff" } }])).toThrow(/exactly one of "content" or "spans"/);
  });

  it("supports group_items, camera moves, transitions and sounds", () => {
    const res = applyOps(blank(), [
      { op: "add_shot", ref: "a", shot: { duration_ms: 1000 } },
      { op: "add_shot", ref: "b", shot: { duration_ms: 1000 } },
      { op: "add_item", ref: "l", shot_id: "$b", item: { type: "box", start_ms: 0, end_ms: 1000, x: 100, y: 200, w: 10, h: 10 } },
      { op: "add_item", ref: "r", shot_id: "$b", item: { type: "box", start_ms: 0, end_ms: 1000, x: 300, y: 250, w: 10, h: 10 } },
      { op: "group_items", ref: "g", shot_id: "$b", item_ids: ["$l", "$r"] },
      { op: "add_camera_move", shot_id: "$b", move: { start_ms: 0, end_ms: 1000, to_zoom: 1.1, ease: "ease-out" } },
      { op: "set_transition", shot_id: "$b", side: "in", transition: { type: "slide_left", duration_ms: 300 } },
      { op: "add_sound", ref: "m", sound: { src: "assets/pic.png", start_ms: 0, volume: 0.5 } },
      { op: "add_move", sound_id: "$m", move: { prop: "volume", start_ms: 0, end_ms: 500, to_delta: 0.2, ease: "linear" } },
      { op: "reorder_shots", shot_ids: ["$b", "$a"] },
    ]);
    const g = res.project.shots[0].items[0] as { type: string; x: number; y: number; children: { x: number; y: number }[] };
    expect(g.type).toBe("group");
    expect([g.x, g.y]).toEqual([100, 200]);
    expect(g.children.map((c) => [c.x, c.y])).toEqual([[0, 0], [200, 50]]);
    expect(res.project.shots[0].camera.moves).toHaveLength(1);
    expect(res.project.shots[0].transition_in).toEqual({ type: "slide_left", duration_ms: 300 });
    expect(() => applyOps(res.project, [{ op: "add_camera_move", shot_id: res.project.shots[0].id, move: { id: "c2", start_ms: 500, end_ms: 900, to_x: 5, ease: "linear" } }])).toThrow(/camera.*overlap/);
    expect(() => applyOps(res.project, [{ op: "add_move", sound_id: "sound_1", move: { prop: "x", start_ms: 600, end_ms: 900, to_delta: 1, ease: "linear" } }])).toThrow(/only accept prop "volume"/);
  });
});

describe("edit_undo", () => {
  it("restores the previous project.json snapshot, one step at a time", async () => {
    const r1 = await editApply(root, hookOps);
    expect(r1.ok).toBe(true);
    const r2 = await editApply(root, [{ op: "update_item", item_id: "text_1", set: { content: "Changed" } }]);
    expect(r2.ok).toBe(true);
    expect(listHistory(root)).toHaveLength(2);

    const u1 = undo(root);
    const p1 = readProject(root);
    expect(((p1.shots[0].items[0] as { children: { content: string }[] }).children[0]).content).toBe("Stop scrolling");
    expect(u1.remaining).toBe(1);

    undo(root);
    expect(readProject(root).shots).toEqual([]);
    expect(() => undo(root)).toThrow(/only 0 snapshot/);
  });

  it("undo with steps > 1 jumps back several edits", async () => {
    await editApply(root, hookOps);
    await editApply(root, [{ op: "update_shot", shot_id: "shot_1", set: { duration_ms: 3000 } }]);
    await editApply(root, [{ op: "update_shot", shot_id: "shot_1", set: { duration_ms: 4000 } }]);
    undo(root, 2);
    expect(readProject(root).shots[0].duration_ms).toBe(2000);
  });
});
