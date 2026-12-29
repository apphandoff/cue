import assert from "node:assert/strict";
import { test } from "node:test";
import { InkError, resolveFont, shapeText, select, remapPart, type Layout, type OrphanReason, type PartKind } from "../src/ink/index.js";

const fonts = { headline: await resolveFont({ fontPackage: "@fontsource/anton" }) };
const shape = (text: string) => shapeText({ text, font: "headline", size: 72 }, fonts);

function orphan(a: Layout, b: Layout, kind: PartKind, index: number, reason: OrphanReason, candidates: number[]) {
  assert.throws(() => remapPart(a, b, kind, index), error => {
    assert.ok(error instanceof InkError);
    assert.equal(error.code, "part_orphaned");
    assert.equal(error.observed?.reason, reason);
    assert.equal(error.observed?.kind, kind);
    assert.equal(error.observed?.index, index);
    const parts = kind === "glyph" ? b.glyphs : kind === "word" ? b.words : b.chars;
    assert.deepEqual(error.observed?.candidates, candidates.map(index => ({ index, range: parts[index].range })));
    assert.ok(error.repair);
    return true;
  });
}

test("whitespace cannot give a duplicate glyph an identity denied to its word", () => {
  const a = shape("go  go home"), b = shape("go  home");
  for (const word of [0, 1]) {
    orphan(a, b, "word", word, "ambiguous", [0]);
    const start = a.words[word].range[0];
    for (const offset of [0, 1]) {
      orphan(a, b, "char", start + offset, "ambiguous", [offset]);
      orphan(a, b, "glyph", start + offset, "ambiguous", [offset]);
    }
  }
  orphan(b, a, "word", 0, "ambiguous", [0, 1]);
  orphan(b, a, "char", 1, "ambiguous", [1, 5]);
  orphan(b, a, "glyph", 0, "ambiguous", [0, 4]);
  assert.equal(remapPart(a, b, "word", 2), 1);
  assert.equal(remapPart(a, b, "char", 7), 4);
});

test("a revised word next to a surviving duplicate keeps its own unchanged letters", () => {
  const a = shape("go left then go right"), b = shape("gone left then go right");
  orphan(a, b, "word", 0, "removed", []);
  assert.equal(remapPart(a, b, "word", 3), 3);
  for (const kind of ["char", "glyph"] as const) {
    for (const [old, next] of [[0, 0], [1, 1], [13, 15], [14, 16]]) {
      assert.equal(remapPart(a, b, kind, old), next);
      assert.equal(remapPart(b, a, kind, next), old);
    }
  }
});

test("ambiguous ligature candidates are complete clusters in visual glyph order", () => {
  const a = shape("office"), b = shape("office office");
  const ffi = a.words[0].glyphs[1];
  orphan(a, b, "glyph", ffi, "ambiguous", b.words.map(w => w.glyphs[1]));
  for (const word of b.words) orphan(b, a, "glyph", word.glyphs[1], "ambiguous", [ffi]);
});

test("unchanged duplicate words and their ligatures move together across a local edit", () => {
  const a = shape("office left, office right"), b = shape("first office left, then office right");
  for (const [source, target] of [[0, 1], [2, 4]]) {
    assert.equal(remapPart(a, b, "word", source), target);
    const original = a.words[source], revised = b.words[target];
    for (let i = 0; i < original.glyphs.length; i++) {
      const old = original.glyphs[i], next = revised.glyphs[i];
      assert.equal(remapPart(a, b, "glyph", old), next);
      assert.equal(remapPart(b, a, "glyph", next), old);
    }
    const ligature = original.glyphs[1];
    const next = remapPart(a, b, "glyph", ligature);
    assert.equal(select(b, "glyph", next).text, "ffi");
    assert.throws(() => select(b, "char", revised.range[0] + 2), { code: "shared_cluster" });
  }
});

test("a moved neighboring pair keeps its separator while identical spaces elsewhere stay distinct", () => {
  const a = shape("A! B! C!"), b = shape("C! A! B!");
  for (const kind of ["char", "glyph"] as const) {
    assert.equal(remapPart(a, b, kind, 1), 4);
    assert.equal(remapPart(a, b, kind, 2), 5);
  }
  const c = shape("look  here  now"), d = shape("look  here now");
  for (const i of [4, 5]) assert.equal(remapPart(c, d, "char", i), i);
  for (const i of [10, 11]) orphan(c, d, "char", i, "ambiguous", [10]);
});

test("canonical graphemes keep authored identity without rewriting the stored UTF-8 copy", () => {
  const a = shape("e\u0301te\u0301"), b = shape("été");
  assert.equal(a.text, "e\u0301te\u0301");
  assert.equal(b.text, "été");
  assert.deepEqual(a.chars[0].bytes, [0, 3]);
  assert.deepEqual(b.chars[0].bytes, [0, 2]);
  for (const kind of ["word", "char", "glyph"] as const) assert.equal(remapPart(a, b, kind, 0), 0);
  assert.deepEqual(a.glyphs[0].outline, b.glyphs[0].outline);
});

test("deleted and reshaped parts report different remedies and never alias an unrelated glyph", () => {
  const a = shape("office"), b = shape("x");
  orphan(a, b, "word", 0, "removed", []);
  orphan(a, b, "glyph", 1, "removed", []);
  const divided = shapeText({ text: a.text, font: "headline", features: { liga: false } }, fonts);
  orphan(a, divided, "glyph", 1, "reshaped", [1, 2, 3]);
  orphan(divided, a, "glyph", 2, "reshaped", [1]);
  const c = shape("red bag red"), d = shape("red mug red");
  assert.equal(remapPart(c, d, "char", 6), 6);
  orphan(c, d, "char", 4, "removed", []);
});
