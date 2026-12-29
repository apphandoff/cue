# Pictures · Type, vectors, media, effects and transitions

A word can be a headline, a vector, a mask, a material surface and an anchor at the same instant. Derive every use from one shaped run and one transform hierarchy. Changing the font must change the measured width, paint, mask and attached geometry together.

## 1. Objects the agent can compose

Every visible object accepts `parent, at, until, pos, pivot, scale, turn, tilt, yaw, opacity, blur, glow, spread`. Its ID is the binding name. Inherit parent time bounds unless media ends earlier. Child times remain project instants. Default position is the center of the canvas or local spatial origin. Pivot is local ink center. Scale is 1, angles 0deg, opacity 1, blur and glow zero, glow spread 24px. A subpart’s `pos` is a local offset from its shaped center. A scene object’s `pos` places its pivot. Do not reposition neighboring type when an animated offset changes.

| Constructor | Additional arguments and rules |
|---|---|
| `compose.text(text, font, size, width, tracking, leading, align, features, extrusion, spans)` | Registered font defaults to project font. Choose fitted visible width or em size. Default 64px em in a canvas. Tracking 0 em, leading 1.15 em, centered lines, ordinary font shaping. Spatial text needs a dimension in the parent basis. Extrusion defaults to zero. |
| `compose.shape(geometry, size, width, trim, radius)` | Geometry is `"rect"` or `"ellipse"` plus size, a path, or an outline. Preserve vector aspect on width fit. A declared size fits both dimensions. Radius rounds rect corners. `trim=[0,1]` gives fractions of stroke arc length. |
| `compose.image(asset, width, size, fit, radius)` | Decode an immutable image with orientation and color profile. Use width to preserve aspect or a box with `cover` or `contain`. Radius clips actual coverage. |
| `compose.video(clip, width, size, fit, radius)` | Same box rules. Read the mapped live occurrence and share decoded media. No implicit audio. |
| `group(mode, parent, camera, pos, size, at, until, width, over)` | Canvas, plate or unbound spatial group. See [motion.md](motion.md) for projection and flattening. |
| `collection({key:object,…})` | Ordered references to already owned objects. No extra paint. `each` below builds new keyed members. |

For geometry paint, `fill` is white by default. `stroke` is black with `weight=0px`. Support `"none"`, solid hex, `gradient(a,b)` vertically across local ink and `picture(clip)` sampling output UV through moving ink. Local media textures move with their owner. A picture fill stays registered to the picture. A shape or glyph exposes geometry and coverage independent of paint opacity. Nonzero stroke width participates in stroked bounds. Define fit sizes on fill ink before stroke and effects so changing a halo never reflows text.

**Keyed construction.** `each({key:value,…})` inside any constructor expands one ordinary member per key. Multiple `each` arguments zip on the identical key set in first-record order, never a Cartesian product. Scalar arguments become shared inputs with member overrides. Reject mismatched keys. Persist member IDs as owner/slot. A zero-member set is empty and cannot drive a distribution. Keep member overrides through reorder. A patch to a member's asset never changes its slot, driver or parent.

```cue
tiles = compose.shape("rect", radius=8px, size=[54px,54px],
        pos=each({a:[240px,220px],b:[304px,220px],c:[304px,284px]}), fill="#A81321")
burst = motion(tiles.opacity, 6f, [(0f,0),(3f,1),(8f,1),(13f,0)], stagger=2f)
```

A later `change: tiles.b.turn = 12deg` affects one shape. This is enough to make independent accents without a special fragment renderer.

## 2. Shaping is the authority

**Pin the inputs.** Resolve actual font bytes, face index, variation coordinates, features, writing direction, script, language and em scale. Pin any declared fallback chain. Missing glyphs return the missing characters and font IDs. Do not let the host machine select a replacement. A missing contour on a bitmap glyph blocks outline operations only.

1. Retain original text and byte boundaries. Segment extended graphemes and word tokens with pinned [Unicode segmentation](https://www.unicode.org/reports/tr29/) data. `char` counts graphemes including spaces. Words use logical reading order. Resolve bidi levels and script runs. `\n` makes a hard line break. Apply `spans=[{range:[i,j],font:"face",fill:"#…"}]` in declaration order over logical graphemes, last supplied field wins.
2. Separate shaping changes from paint changes. Shape maximal compatible runs with HarfBuzz or a demonstrated equivalent, retaining [cluster mappings](https://harfbuzz.github.io/working-with-harfbuzz-clusters.html), glyph IDs, per-glyph offsets, advances, kerning and font units. Walk the same font's outlines with the same variation coordinates. A paint-only highlight must not break kerning. Use language-aware wrapping only with an explicit box. Otherwise preserve authored lines. Width fitting is a uniform scale, never automatic rewording.
3. Convert font Y-up to canvas Y-down exactly once at the baseline. Place the outline at the shaped pen plus glyph offset. Advance by the shaped advance and apply tracking at grapheme boundaries that permit separation. Retain spaces for line layout. Solve quadratic and cubic extrema for ink bounds, including interior derivative roots in (0,1). Use union ink width for fitted text, keep line advance separate. Align baselines by ascent, descent and leading. Reject a requested visible width for empty ink while preserving the logical run.
4. Retain many-to-many relationships between original graphemes, clusters and drawn glyphs. `word[i]`, `char[i]`, `glyph[i]`, `word[a:b]`, `char[a:b]` and `words` yield stable parts or selections. A glyph index is draw order within that text. A logical grapheme is never a UTF-16 unit. A ligature cannot be cut into guessed rectangles. Return `shared_cluster` with its range or explicitly reshape using `features={liga:false}` where possible.
5. Character and glyph transforms occur inside the word transform, then inside the text transform. Finer explicit paint overrides win. Apply offsets in the selected parent basis and scale about each measured ink center. Layout stays fixed during the move. `glyph[i].outline` returns local contours and winding. `glyph[i].coverage` evaluates those contours at final projection before opacity, filters and consuming masks. A part may be invisible as paint and still operate a mask.
6. On copy edits, preserve logical IDs only for unambiguous matching runs in a monotone grapheme diff. Match shaped IDs by surviving contributing IDs, face, glyph index and in-cluster ordinal. Preserve a moved word only when its identity is unique. Ambiguous repeats or changed referenced glyphs produce `part_orphaned` with old and candidate ranges. Changing fill cannot invalidate an outline. Shape caches are keyed by the actual shaping and layout inputs.

**Rasterize at the result.** Retain vector contours until projected scale is known. Split adaptive curves at projected error ≤ .2 design px, tessellate with consistent winding and holes, and integrate subpixel coverage. Recompute if a zoom violates the tolerance. Extrusion creates triangulated front and rear faces and side strips with outward normals around every contour including holes. Front lies at local z=0, back at positive extrusion depth. Paint with actual perspective and fragment depth. A scaled glyph bitmap or repeated offset drawing is insufficient.

## 3. Geometry the agent can rely on

`path("M0 0 L40 0 Q… C… Z")` accepts absolute M, L, Q, C, Z and multiple contours. Preserve native coordinates and explicit closure. Reject malformed commands and nonfinite coordinates. Build adaptive curve lengths with a chord-error bound ≤ .1 px at requested scale. Invert cumulative length by interval lookup and refinement. Split a trimmed stroke at the true arc fractions. Closed paths preserve winding, open strokes retain end caps. Expose the following through Cue values and `measure`.

| Operation | Result |
|---|---|
| `box(x)` | Base ink layout in parent coordinates without animated offsets or post effects. Can read an inactive destination to prepare a landing. |
| `box(x,t)` | Evaluated projected ink bounds at t. Clip near-plane polygons before bounding. Include `center,width,height,left,right,top,bottom` and baseline where meaningful. Report hidden/offscreen separately. |
| `length(path)`, `point(path,f)`, `tangent(path,f)` | Actual length and samples at normalized arc distance. Reject an undefined tangent. |
| `overlap(a,b)`, `distance(a,b)` | Box intersection area or Euclidean point distance in compatible units. |
| `project(cam,P,t)`, `unproject(cam,xy,Z,t)` | Pixel and optical Z, or the point on an explicit depth plane. No single inverse point for a ray alone. |

A query uses the exact layout that drives rendering. Provide ink, advance, baseline and clipped bounds distinctly. If base measurement creates a loop through a fitted width, reject the dependency path. No hidden layout solver.

## 4. Effects, masks and transitions

Use linear premultiplied RGBA. Process effects on a target in declaration order. Apply local paint, masks and object-space treatments before scene visibility. Camera-visible glow and optical filtering operate only on visible contributions. Apply the group opacity once to its isolated composite when group semantics require it. An unbound spatial parent retains depth through visibility.

- `blur` is Gaussian σ in design px. Normalize weights out to 3σ, include transparent padding and scale support for output resolution. Filter premultiplied RGB and alpha together. `glow` multiplies a visible-color halo at `spread` sigma. Use extended linear light, no premature clipping.
- `effects(target,"mask",source=x.coverage,invert=false)` samples the referenced coverage in common output coordinates. Multiply all four channels once. `"shadow"` takes `offset,blur,color` and composites translated softened coverage behind the source.
- `effects(target,"grade",exposure=0,contrast=1,saturation=1)` unpremultiplies valid samples, multiplies by 2^exposure, adjusts contrast around linear .18 and saturation about working-space luma, then premultiplies. `"grain"` with `rms,seed` uses unit-variance zero-mean noise anchored to absolute project frame and pixel so a seek or tile edge cannot change it. Every numeric field is driveable.
- `transition(a,b,at,until,keep,expand=0px,tint="#FFFFFF",mix=0)` takes ownership of two sibling pictures without repainting either. Before the interval show a, afterwards b. Inside use `M × lerp(A,tint,mix) + (1−M) × B`. Without a mask M decreases linearly from one to zero. With `keep=x.coverage` use projected coverage. For expansion sample signed distance positive inside plus `expand` at subpixels. Use an explicit distance transform on a raster matte when needed. Reject missing source handles, circular reads and multiple consumers of the same picture slot.

**Proof of generality.** Drive an invisible vector from a real shaped glyph, keep moving video inside its coverage, shrink it onto `box(destination.glyph[0])`, and let destination paint begin at the exclusive boundary. Change destination width. The landing follows measured geometry. The exercise must work with another outline and unrelated footage using the same public calls.
