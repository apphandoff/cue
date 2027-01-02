import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as hb from "harfbuzzjs";
import {
  InkError, bounds, loadedFont, loadFont, mesh, remapPart, resolveFont, select, shapeOutline, shapeText,
  type Layout, type ShapeOptions,
} from "../src/ink/index.js";

const fonts = {
  display: await resolveFont({ fontPackage: "@fontsource/anton", weight: 400, style: "normal", subset: "latin" }),
  serif: await resolveFont({ fontPackage: "@fontsource-variable/fraunces", weight: 650, style: "italic" }),
  light: await resolveFont({ fontPackage: "@fontsource-variable/fraunces", weight: 260, style: "italic" }),
};
const layout = (text: string, options: Partial<ShapeOptions> = {}): Layout =>
  shapeText({ text, font: "display", ...options }, fonts);
function close(a: number, b: number, tolerance = 1e-7) {
  assert.ok(Math.abs(a - b) < tolerance, `${a} differs from ${b}`);
}

test("font resolution pins the exact file, axis coordinates and serializable shaping engine", async () => {
  const { display, serif, light } = fonts;
  assert.ok(display.path.endsWith("anton-latin-400-normal.woff2"));
  assert.equal(display.digest, createHash("sha256").update(readFileSync(display.path)).digest("hex"));
  const saved = JSON.parse(JSON.stringify(display));
  assert.deepEqual(await loadFont(saved), display);
  assert.equal(serif.digest, light.digest);
  assert.equal(serif.variations.wght, 650);
  assert.equal(light.variations.wght, 260);
  const thin = layout("Enough", { font: "light" }), bold = layout("Enough", { font: "serif" });
  assert.notEqual(thin.advance, bold.advance);
  assert.notDeepEqual(thin.glyphs[0].outline, bold.glyphs[0].outline);
  const woff = await resolveFont({ path: display.path.replace(/2$/, "") });
  assert.deepEqual(shapeText({ text: "O", font: "w" }, { w: woff }).glyphs[0].outline, layout("O").glyphs[0].outline);
  await assert.rejects(loadFont({ ...display, digest: "0".repeat(64) }), { code: "asset_changed" });
  await assert.rejects(loadFont({ ...display, engine: { ...display.engine, harfbuzz: "unknown" } }), { code: "shaping_version" });
  await assert.rejects(resolveFont({ fontPackage: "@fontsource/anton", weight: 900 }), { code: "font_variant_missing" });
  await assert.rejects(resolveFont({ path: serif.path, variations: { wght: 1200 } }), { code: "font_variant_missing" });
  await assert.rejects(resolveFont({ path: display.path, face: 2 }), { code: "font_invalid" });
});

test("simple Latin segmentation matches the Unicode pipeline for words, ligatures and bidi levels", () => {
  for(const text of ["  abc123  ABC  ", "12 34", "AV office", "0", "  "])
    assert.deepEqual(layout(text), layout(text,{language:"en-US"}));
});

test("graphemes, UTF-8 byte offsets and real ligatures retain the original copy", () => {
  const run = layout("e\u0301 office");
  assert.deepEqual(run.chars.map(c => c.text), ["e\u0301", " ", "o", "f", "f", "i", "c", "e"]);
  assert.deepEqual(run.chars[0].bytes, [0, 3]);
  assert.deepEqual(run.chars[1].utf16, [2, 3]);
  assert.deepEqual(run.words[1].range, [2, 8]);
  assert.deepEqual(run.words[1].glyphs, [2, 3, 4, 5]);
  assert.equal(run.glyphs[0].id, layout("é").glyphs[0].id);
  assert.equal(run.glyphs[3].text, "ffi");
  assert.deepEqual(run.glyphs[3].range, [3, 6]);
  assert.deepEqual(select(run, "char", [3, 6]).glyphs, [3]);
  assert.equal(select(run, "word", 1).text, "office");
  assert.equal(select(run, "glyph", 3).text, "ffi");
  assert.throws(() => select(run, "char", 4), e => {
    assert.ok(e instanceof InkError);
    assert.equal(e.code, "shared_cluster");
    assert.deepEqual(e.observed?.range, [3, 6]);
    assert.match(e.repair!, /char\[3:6\].+liga:false/);
    return true;
  });
  assert.throws(() => layout("office", { spans: [{ range: [2, 3], fill: "#010203" }] }), { code: "shared_cluster" });
  const split = layout("office", { features: { liga: false } });
  assert.equal(select(split, "char", 2).text, "f");
  assert.equal(split.glyphs.length, 6);
});

test("paint spans leave kerning and mesh identity intact and font changes reshape only their runs", () => {
  const base = layout("AV office");
  const colored = layout("AV office", { spans: [{ range: [0, 1], fill: "#FFEBCD" }] });
  assert.equal(colored.advance, base.advance);
  assert.equal(colored.glyphs[0].outline, base.glyphs[0].outline);
  assert.equal(mesh(colored.glyphs[0].outline), mesh(base.glyphs[0].outline));
  assert.ok(layout("AV office", { features: { kern: false } }).advance > colored.advance);
  const mixed = layout("AV office", { spans: [
    { range: [0, 9], fill: "#010203" }, { range: [3, 9], font: "serif" },
    { range: [4, 7], fill: "#AA88EE" },
  ] });
  assert.equal(mixed.glyphs[0].font, "display");
  assert.equal(mixed.glyphs[3].font, "serif");
  assert.equal(mixed.glyphs[3].fill, "#010203");
  assert.equal(mixed.glyphs[4].fill, "#AA88EE");
  assert.equal(mixed.glyphs[4].text, "ffi");
  assert.throws(() => select(base, "word", 2), { code: "selector_range" });
  assert.throws(() => layout("abc", { spans: [{ range: [0, 4], fill: "#010203" }] }), { code: "selector_range" });
});

test("ink, pen advance, hard line baselines, tracking and fitted outlines use the same coordinate basis", () => {
  const run = layout("Office\ngap ", { width: 816, leading: 1.2, align: "right" });
  close(run.box.width, 816);
  close(run.box.center[0], 0);
  close(run.box.center[1], 0);
  close(run.lines[1].baseline - run.lines[0].baseline, 1.2 * run.size);
  assert.ok(run.words[1].box.bottom > run.lines[1].baseline, "descender survives baseline conversion");
  assert.ok(run.advance > run.box.width, "visible width differs from pen advance");
  const gap = select(run, "word", 1);
  close(gap.box.left, bounds(gap.outline).left);
  close(gap.box.top, bounds(gap.outline).top);
  close(gap.box.width, bounds(gap.outline).width);
  const track = layout("office", { size: 100, tracking: 0.1 });
  close(track.advance - layout("office", { size: 100 }).advance, 30);
  const blank = layout("   ");
  assert.equal(blank.box.width, 0);
  assert.ok(blank.advance > 0);
  assert.ok(blank.chars[1].box.left > blank.chars[0].box.left);
  assert.throws(() => layout("   ", { width: 200 }), { code: "ink_empty" });
});

test("an explicit fallback is the only route to an unsupported script", async () => {
  assert.throws(() => layout("AЁ"), (e: unknown) => {
    assert.ok(e instanceof InkError && e.code === "glyph_missing");
    assert.deepEqual(e.observed?.characters, [{ index: 1, text: "Ё", font: "display" }]);
    return true;
  });
  const alt = await resolveFont({ fontPackage: "@fontsource-variable/inter", subset: "cyrillic" });
  const primary = await resolveFont({ fontPackage: "@fontsource/anton", fallback: ["alt"] });
  const run = shapeText({ text: "AЁ", font: "primary" }, { primary, alt });
  assert.deepEqual(run.glyphs.map(g => g.script), ["Latn", "Cyrl"]);
  assert.deepEqual(run.glyphs.map(g => g.font), ["primary", "alt"]);
  assert.throws(() => shapeText({ text: "A", font: "primary" }, { primary }), { code: "font_missing" });
});

test("a changing fit moves a real outlined counter and leaves its glyph identity intact", () => {
  const a = layout("Office gap", { width: 600 }), b = layout("Office gap", { width: 900 });
  const oa = select(a, "glyph", 0), ob = select(b, "glyph", 0);
  assert.equal(oa.outline.contours.length, 2);
  assert.equal(remapPart(a, b, "glyph", 0), 0);
  close(ob.box.center[0], oa.box.center[0] * 1.5);
  const mask = shapeOutline(oa.outline, { width: ob.box.width });
  close(bounds(mask).height, ob.box.height);
  const fill = mesh(mask);
  let covering = 0;
  const p = fill.positions;
  for (let i = 0; i < p.length; i += 9) {
    const sides = [0, 3, 6].map(k => p[i + k] * p[i + (k + 3) % 9 + 1] - p[i + k + 1] * p[i + (k + 3) % 9]);
    if (sides.every(x => x < 0) || sides.every(x => x > 0)) covering++;
  }
  assert.equal(covering, 0, "the O counter must be transparent");
  assert.ok(fill.vertexCount > 20);
});

test("native serif curves form consistently wound, nondegenerate triangles at upload precision", () => {
  const run = layout("Office", { font: "serif", width: 560 });
  for (const glyph of run.glyphs) for (const weight of [0, 4]) {
    const m = mesh(glyph.outline, { weight, trim: [0.1, 0.9] });
    const p = m.positions;
    assert.ok(m.frontCount > 0);
    for (let i = 0; i < p.length; i += 9) {
      assert.ok((p[i + 3] - p[i]) * (p[i + 7] - p[i + 1]) - (p[i + 4] - p[i + 1]) * (p[i + 6] - p[i]) < 0);
    }
  }
});

test("part reconciliation follows unique words, mandatory grapheme matches and unchanged glyph identities", () => {
  const a = layout("One decision"), b = layout("One careful decision");
  assert.equal(remapPart(a, b, "word", 1), 2);
  assert.equal(remapPart(a, b, "char", 4), 12);
  assert.equal(remapPart(layout("red fox"), layout("fox red"), "word", 0), 1);
  assert.equal(remapPart(layout("bake"), layout("make"), "char", 2), 2);
  assert.equal(remapPart(layout("go left then go right"), layout("then go right"), "word", 3), 1);
  for (const i of [0, 1]) {
    assert.throws(() => remapPart(layout("go go home"), layout("go home"), "word", i), { code: "part_orphaned" });
  }
  assert.throws(() => remapPart(layout("office"), layout("office", { features: { liga: false } }), "glyph", 1), { code: "part_orphaned" });
  assert.throws(() => remapPart(layout("A"), layout("A", { font: "serif" }), "glyph", 0), { code: "part_orphaned" });
});

test("HarfBuzz releases transient handles, including rejected variants and failed runs", async t => {
  const blob = new hb.Blob(new Uint8Array([1]));
  assert.ok(blob.ptr);
  blob.destroy();
  blob.destroy();
  assert.equal(blob.ptr, 0);

  const axes = t.mock.method(hb.Face.prototype, "getAxisInfos");
  await assert.rejects(resolveFont({ path: fonts.serif.path, weight: 1100 }), { code: "font_variant_missing" });
  assert.equal((axes.mock.calls[0].this as hb.Face).ptr, 0);

  const read = t.mock.method(hb.Buffer.prototype, "getGlyphInfosAndPositions");
  layout("First run");
  assert.equal((read.mock.calls[0].this as hb.Buffer).ptr, 0);
  read.mock.mockImplementationOnce(() => { throw Error("read failed"); });
  assert.throws(() => layout("Failed run"), /read failed/);
  assert.equal((read.mock.calls.at(-1)!.this as hb.Buffer).ptr, 0);
});

test("font eviction releases native handles and a live project can still shape fresh text", async () => {
  const old = loadedFont(fonts.display);
  const alias = await resolveFont({ path: fonts.display.path });
  assert.equal(loadedFont(alias), old);
  for (let weight = 400; weight < 464; weight++) {
    await resolveFont({ path: fonts.serif.path, weight });
  }
  assert.equal(old.font.ptr, 0);
  assert.equal(old.face.ptr, 0);
  assert.ok(layout("After eviction").advance > 0);
  assert.ok(loadedFont(alias).font.ptr);
  assert.equal(loadedFont(alias), loadedFont(fonts.display));
});
