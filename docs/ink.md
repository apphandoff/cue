# Text and vector kernels

The evaluator imports from `src/ink/index.ts`. Geometry is in the object's basis, X right and Y down. The text origin is the center of the visible ink union. Ink boxes exclude strokes, filters and animation. A positive stroke is a separate mesh pass.

```ts
const display = await resolveFont({
  fontPackage: "@fontsource/anton", subset: "latin", style: "normal", weight: 400,
})
const fonts = { display }
const layout = shapeText({ text: "Office gap", font: "display", width: 816 }, fonts)
const first = select(layout, "glyph", 0)
const mask = shapeOutline(first.outline, { width: first.box.width })
const front = mesh(mask, { scale: 2, extrusion: 8 })
```

Store only the JSON `FontRef` in the revision. On reopen, `await loadFont(ref)` verifies the file and shaping versions and primes the native face cache. The package mapping chooses a specific WOFF2 file with the requested style, subset and weight. Direct paths support TTF, OTF, TTC, WOFF and WOFF2. Declare fallback aliases on the registered face. The current renderer consumes vector outlines. A bitmap-only font needs a separate image representation.

## Layout and parts

- Use either a fitted visible width or em size. Tracking and leading are in em. Hard line breaks are preserved. Each line has its own advance, baseline, signed descent and ascent.
- The input string survives unchanged. `chars` count Unicode graphemes, including spaces, and record UTF-8 and UTF-16 boundaries. `words` use logical reading order. `glyphs` follow visual order after bidirectional resolution and HarfBuzz shaping. A glyph's `id` is font-local. Its `index` is the visual rank.
- Glyph outlines already include pen placement and offsets in text-local coordinates. Apply a part transform around its measured `box.center`, then its enclosing transforms. For a shape following one glyph, `shapeOutline` recenters the geometry. Place that shape at the destination glyph's measured center.
- Select a complete cluster using `select(layout, "char", [1,4])` for the Anton ligature in “Office”. A partial selection raises `shared_cluster`. Setting `features: { liga: false }` can separate discretionary ligatures. Fill-only changes reuse shape and mesh data.
- `remapPart(before, after, kind, index)` maps a stable part to its surviving index. An unambiguous monotone match survives. A unique whole word can move. A glyph additionally needs the same face, ID, cluster and ordinal. `part_orphaned` reports candidate ranges when the edit needs explicit rebinding.
- Treat layouts, outlines and mesh arrays as immutable references. Driver values belong in the evaluator.

## Geometry and sampling

`parsePath` accepts absolute M, L, Q, C and Z. `transform(outline, [a,b,c,d,e,f])` maps `[x,y]` to `[ax+cy+e,bx+dy+f]`. `union` retains original curves and independent winding domains so a reflected glyph cannot cancel its neighbor.

Use `pathLength(outline, scale)`, `point(outline, fraction, scale)` and `tangent(outline, fraction, scale)` for arc queries. Disjoint contours add no artificial connector. At a sharp corner the tangent is undefined. Set `scale` to the projection's maximum local magnification in design pixels per local unit.

`mesh(outline, {scale, extrusion, weight, trim})` returns non-indexed XYZ positions and matching normals. The first `frontCount` vertices face the camera at local Z zero. Positive extrusion adds a rear at positive Z and outward side walls. The tessellator uses nonzero winding and removes internal walls. Positive `weight` emits stroke coverage only. Default joins are round and caps are butt. Trim fractions apply to the arc length of the complete stroke.

A measured performance failure exposed why arc lookup and mesh vertices are separate. Using arc integration brackets as stroke vertices produced 901,308 vertices on a trimmed italic Fraunces run. Subdividing the native curves only at the two trim endpoints and resolving the stroke union before upload reduced the same run to 17,376 vertices while maintaining the projected error bound. The regression covers trim endpoints and signed triangle areas at device precision.

Run `node --import tsx --test tests/ink*.test.ts` for the independent geometry and shaping checks.
