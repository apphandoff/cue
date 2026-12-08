# 01 · engine core (`cue-core`, `cue-doc`, `cue-media`)

The engine is a compiler with a GPU back end. Input: a CueDoc. Output: frames and samples. It has no idea what a "style" or a "model" is.

## 1. time model

- **Master timebase: 1/240000 s ticks** (i64). It divides evenly into 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60 and 120 fps. Frame-rate changes never cause drift.
- Audio is sample-accurate at 48kHz on the same tick axis.
- Authors never type ticks. CueDoc time is written as **beat-relative**: `at="b07+120ms"`, `at="b07.word(3).stress-2f"`, `until="b07.end"`. The compiler resolves these against the index grid. When the cut changes, everything re-anchors for free.
- Frame references use `f` (output frames). `ms` and `s` are allowed. Absolute times are allowed only on canvas nodes.

## 2. the CueDoc (`scene.kdl`)

KDL v2. One file per space. Grouped by beat. Every node has a stable id (`00`, invariant 5).

```kdl
cue version=1 canvas="1080x1920" fps=30 template="arthur@3"

timeline {
  source "clip_a" media="blob:9f2c…" in="00:00:01.200" out="00:00:58.400"
  cut grid="words" pacing="snappy"      // compiled from the index, see 02
}

beat "b07" span="b07" archetype="painting-cutaway" cites="the problem is attention" {
  camera "b07.cam" rig="push" amount=0.06 curve="glide" drift="breath"
  plate  "b07.bg"  res="@res:paintings/wanderer" z=-8 light="gallery-cone"
  matte  "b07.subject" of="clip_a.person" z=0
  text   "b07.keyword" role="serif-accent" slot="attention" anchor="subject.chest" side="behind" \
         in="rack-focus" out="float" look="smart-overshoot" size=0.62
}
```

### node kinds (closed set)

| kind | what it is | mandatory fields (compiler rejects without) |
|---|---|---|
| `source` | a media span from the index | `media`, `in`, `out` |
| `matte` | a matted subject layer from a source | `of`, `z` |
| `plate` | a background or surface image/video | `res`, `z`, `light` (or `light="none"` explicitly) |
| `prop` | a transparent cutout object | `res`, `z`, `shadow` (auto by default) |
| `part` | one named piece of a rigged art set (05 §4, Half 2), animated by rig verbs (§6) | `set`, `name`, `material`, `z` |
| `text` | shaped type | `role` (font role from template), `slot` |
| `shape` | Vello path/shape | `path` or primitive, `stroke`/`fill` from palette tokens |
| `group` | transform + children | none |
| `camera` | the beat's camera move | `rig` |
| `light` | virtual light | `kind` |
| `component` | an instance of a library component | `use`, `slots` |
| `transition` | between two beats | `kind`, `from`, `to` |
| `fx` | a post pass on a subtree | `kind` |
| `audio` | a voice/music lane clip (sfx lane reserved, unused until v1.5) | `lane`, `media` |

**Colours are palette tokens only** (`accent`, `ink`, `paper`…). Hex is allowed only in `style.cue`. **Fonts are roles only** (`serif-accent`, `sans-bold`, `mono`). This is how two templates share every component and still look different.

**Art is materialed or it doesn't compile.** A `part` without `material` is `E_SLOP_UNMATERIALED`. `matte`, `plate`, `prop` and `shape` take an optional `material` (§8.1), so the speaker, an archival scan, a generated drawing and a Vello diagram can all sit in one art direction.

### compile pipeline

```
scene.kdl ──parse──► AST ──resolve (beats, anchors, res, roles, tokens)──► typed IR
   ──validate (slop types, budgets)──► scene graph ──schedule──► render plan per frame
```

- **Incremental.** The compiler is a query system (salsa-style memoisation). A diff to `b07.keyword` invalidates only that node's IR, its layer and the frames `b07` covers. Typical verb → visible change in preview: **< 80 ms**.
- **Errors are typed and addressed.** `E_SLOP_LINEAR(b07.keyword.in)`, `E_UNRESOLVED_ANCHOR(b07.keyword: subject.chest not tracked in b07)`, `E_ROLE_MISSING(serif-accent)`. Verbs return them to the model verbatim, with a fix hint.

## 3. the 2.5D scene graph

Every visual node lives in a **real 3D space with flat cards** (2.5D). Axes: x right, y up, z toward the camera, units = output-frame heights (1.0 = full frame height at z=0 through the default lens).

- **Depth bands** (named, so templates and verbs never type raw z): `far` (−12…−6), `back` (−6…−2), `subject` (−2…+0.5), `front` (+0.5…+3), `air` (+3…+6, dust, smoke, foreground text). `z` may be a band or a number.
- **Parallax is physics, not a setting.** It comes from the perspective projection of the camera. With the default 35mm-equivalent lens, a camera truck of 0.1 moves `far` ≈ 0.3×, `subject` 1.0× and `air` ≈ 1.2×, the parallax ratio from Q12, emergent instead of faked.
- **Subject matte is a card at `subject` depth** with the depth map (02) as a displacement hint. Text with `side="behind"` is placed at `subject − 0.05`, composited under the matte's alpha. "Text behind the person" is just z-order.

## 4. camera rig

One camera per beat. Fields: `x y z rx ry rz fov focus aperture`. Users and models never keyframe these raw; they pick a **rig**:

| rig | does | key dials |
|---|---|---|
| `push` / `pull` | dolly along view axis | `amount`, `curve` |
| `truck` | lateral slide | `dir`, `amount` |
| `orbit` | arc around a target node | `target`, `deg` |
| `tilt-settle` | enters tilted, settles level (object-arrival feel) | `deg`, `spring` |
| `rack` | focus pull between two nodes | `from`, `to`, `t` |
| `whip` | high-speed pan with motion blur, used by transitions | `dir` |
| `topdown` | 90° overhead (cutting-mat scenes) | `height` |
| `follow` | locks to an anchor track with lag | `anchor`, `lag`, `stiffness` |

**Mandatory drift.** Every camera carries `drift` (`breath` = 0.3–0.8% slow push plus a 0.1° sway, `none` only with `drift="none" reason="…"`). A frame where the camera and every visible node are motionless for longer than the template's `hold_max` is a compile warning and a critic gate-1 fail (09). Dead frames are structurally hard to produce.

**Depth of field.** Thin-lens circle of confusion per layer from `focus` + `aperture`, applied as a gather blur in the compositor. `rack` animates `focus` between two node depths. This is the "blurry to sharp" pull from the Scream reference.

## 5. virtual lighting and cast shadows

Every `plate` and `prop` is lit. Cards carry an albedo texture plus an optional normal map (auto-estimated from the depth model for generated assets, see 06).

- **Light kinds:** `cone` (gallery lamp: position, direction, angle, softness, warmth), `spot-sweep` (animated cone), `area` (soft window), `rim` (back glow on the matte edge), `ambient` (fill).
- **Shading:** Lambert + soft specular on normal maps; light falloff and cone masks in screen space. Cheap, and enough to make a photo on a wall look like it's on a wall.
- **Contact and cast shadows:** each prop projects its alpha onto the nearest card behind it, along the dominant light direction, with distance-based blur (PCSS-style). `shadow=auto` by default. A prop without a shadow needs `shadow="none" reason="…"`. This is the fix for "PNG pasted on a background".
- **Light presets** live in the library (`gallery-cone`, `stage-top`, `window-soft`, `desk-lamp`, `dark-spot`) so templates name them.

## 6. motion physics

### the only ways to animate

1. **Named curves** from the curve library (`library/curves/*.toml`): cubic béziers + overshoot/settle segments measured from real pro edits: `glide`, `signature`, `snap-settle`, `smart-overshoot`, `molten`, `swing`, `domino`, `elastic-letters`, `counter-sweep`, `depth`.
2. **Springs:** closed-form damped harmonic oscillator `x(t)` from `stiffness`, `damping`, `mass`, initial velocity. Exact at any t, so it's deterministic and frame-rate independent.
3. **Path follow:** arc-length-parameterised along a Vello path, with `orient=tangent|fixed`, and a curve applied to progress.
4. **Wiggle:** seeded coherent noise (`hash(node_id, prop)` seed), with `freq`, `amp` and `octaves`.
5. **Tracks:** bind a property to an index track (`anchor="subject.head"`) with `lag` and spring smoothing.

**`linear` doesn't exist** for visible spatial properties (position, scale, rotation, tilt, size). It exists only for opacity ramps under 3 frames and for path progress when explicitly `constant-speed` with a reason.

### animatable properties (the Q1 set)
`position`, `rotation`, `tilt` (rx/ry), `scale`, `opacity`, `size`, `follow-path`, `wiggle`, plus engine-internal `focus`, `blur`, `glow`, `reveal` (0–1 for text and path reveals), and the vector props of §9.3 (`trim`, `dash`, `morph`, `taper`) and `fill` (0–1, driven by `mask_fill`).

### rig verbs (parts)

A `part` moves through five one-line rig verbs, written as children of the part. They're engine motion, not model tools (the model's surface stays the 11 verbs, 05 §1): each compiles to the springs and curves above, obeys the `linear` ban, and emits a bus event (§11) so v1.5 sound lands on the click with no new plumbing. Pivots and sockets are **named points in the part set's manifest** (`lid.hinge`, `face.eye-socket`), never coordinates.

| verb | one line | compiles to | event |
|---|---|---|---|
| `hinge` | `hinge pivot="lid.hinge" angle=-38 curve="smart-overshoot"` | rotation about the manifest pivot on a curve or spring; the region the part uncovers is pre-filled in the set, so a lid swings off a clean skull | `rig.open` |
| `float` | `float amp=0.015 freq=0.45` | seeded coherent drift on y plus ±0.6° sway; counts as ambient life for the dead-frame check | none |
| `snap_to_socket` | `snap_to_socket from="piece.tab" to="head.eye-socket" curve="snap-settle"` | an auto arc from the current pose to the socket pose (position + rotation aligned), overshoot-settle, the contact shadow tightens to zero on seat, a 2f recoil on the host part | `rig.snap` |
| `mask_fill` | `mask_fill gradient="accent>paper" level="0..0.8" edge="cloud" curve="molten"` | an animated gradient with a seeded noisy front, clipped to the part's (or a matte's) silhouette alpha | `rig.fill` |
| `split_wipe` | `split_wipe axis="x" at=0.5 a="material:line-ink" b="material:solid-accent" curve="glide"` | a moving divider across the part's bounds; each side renders through its own material or token fill, optional hairline on the seam | `rig.split` |

```kdl
part "b11.lid" set="@res:parts/calm-head" name="lid" material="chalk-ink" z="subject+0.01" {
  hinge pivot="lid.hinge" angle=-38 curve="smart-overshoot" at="b11.word(2).stress"
}
part "b11.brain" set="@res:parts/calm-head" name="brain" material="chalk-ink" z="subject" {
  float amp=0.015 freq=0.45
}
```

**Part sets.** `@res:parts/<id>/` is a folder: one premultiplied rgba16f texture or Vello path set per part, a normal map, the hidden region behind every movable part already filled, and `parts.kdl` naming each part's z-order, pivots, sockets and silhouette. Canvas makes part sets (`art`, `parts`, `trace`, 05 §4). The engine only reads them.

### velocity continuity (momentum handoff)
When node A exits and node B enters in the same direction within 6 frames (or across a cut), the solver matches **B's entry velocity to A's exit velocity** (the spring's initial v, or a curve's first-segment tangent). It's on by default (`handoff=auto`). This is the "eye keeps sliding" feel, computed rather than described.

### motion blur
Per-layer velocity buffer and directional blur sampled over a 180° shutter by default. Fast whips and slams get real streaks. Deterministic: computed from analytic motion, not frame differencing.

## 7. motivated transitions

A transition is a node between two beats that **must reference an object or a motion** (`motive=`). No generic crossfade exists in the library.

| kind | motive | mechanic |
|---|---|---|
| `whip` | camera | whip pan with blur, the next beat's camera enters with matched velocity |
| `rack-bridge` | focus | rack to full blur, cut under the blur, rack back in |
| `flash` | exposure | exposure dip to white or black over 2–4f, with halation bloom |
| `punch-through` | a node | scale through a node's detail until it fills frame, then reveal the next beat inside it |
| `panel-slide` | panels | physical panels slide over and wipe with a contact shadow |
| `tape-wipe` | a tape prop | a tape strip sweeps across, the next beat is revealed under it |
| `object-carry` | a prop | the hero prop stays in frame while the world swaps behind it (the Hero Lock transition, 06) |
| `hard-cut` | rhythm | snapped to a syllable or beat onset (02), with optional 1f flash |
| `match-move` | motion | the exit vector of A becomes the entry vector of B (uses the handoff solver) |

## 8. the two style shaders: material (per layer) and glue (per frame)

Two WGSL passes make everything in a frame one film. The **material** shader locks each art layer to the template's art direction before compositing. The **glue** shader binds the composited frame after. Both read only `style.cue` (`[materials]`, `[optics]`). Both are deterministic.

### 8.1 the material shader (per layer)

Ten generated drawings from ten calls come back as ten slightly different blues and ten line weights. The material doesn't ask the generator to be consistent. It **makes** the art consistent.

```toml
[materials.riso-ink]                       # in style.cue (04 §2)
remap   = ["ink", "accent", "paper"]       # source luminance → palette tokens; 2 = duotone, 3 = tritone
levels  = 0                                # 0 = continuous; n = posterize to n flat steps (cutout look)
texture = { kind = "stipple", density = 0.7, dot = 1.2 }   # riso | halftone | stipple | chalk | flat
misregister = 0.002                        # riso plate offset, seeded per node
edge    = { tooth = 0.4, bleed = 0.15 }
boil    = { fps = 8, strength = 0.5 }      # hand-drawn line wobble; 0 = off
```

Stages, in order:
1. **Luminance + auto-levels.** OKLab L of the source, with black and white points normalised per part set, so every drawing spans the same tone range whatever the generator did.
2. **Light in luminance.** §5 lighting and incoming cast shadows modulate L, never hue. A lit illustration gets real shading and still can't leave the palette.
3. **Exact palette remap.** L maps through the token gradient (OKLab interpolation). The gradient ends are the token values bit-exact, and nothing outside the gradient is representable. Text, shapes and art share the same tokens, so after the glue LUT they still match each other exactly. Zero colour drift by construction, not by checking.
4. **Print texture**, computed in output-pixel space so dots and grain keep one size at any part scale: `stipple` (blue-noise threshold, density from L), `halftone` (screen angle, dot gain), `riso` (stipple + per-plate misregistration), `chalk` (tooth-broken strokes on paper), `flat` (clean posterized fills).
5. **Edge.** Alpha eroded by paper-tooth noise, optional ink bleed.
6. **`boil(fps, strength)`.** A displacement field held for `1/fps`, then reseeded from `hash(node_id, floor(t·fps))`. On textures it displaces UVs; on Vello paths it jitters control points with the same field. One line makes any still drawing feel hand-animated. A boiling layer counts as alive for the dead-frame check (§4).

Applies to `part` (mandatory) and, optionally, to `matte` (the speaker as a stipple silhouette, benchmark 0:10, 05 §4), `plate` and `prop` (archival scans and photos pulled into the art direction) and `shape` (texture + boil; its colour is already a token).

### 8.2 the glue shader (per frame)

The final pass over the composited frame. It's what makes cutouts, archival stills, generated plates and crisp text look like one film. One WGSL uber-shader with these stages, each driven by `style.cue` `[optics]`:

1. **Unified black and white points + LUT** (3D LUT, 33³, per template)
2. **Halation/bloom** on highlights above a threshold, tinted (film halation red bias)
3. **Chromatic aberration**, radial, *modulated by motion*: it scales with camera angular velocity and hit events, so it's zero at rest and blooms on hits
4. **Vignette**, directional and light-aware
5. **Grain**: 35mm-style, luminance-dependent, temporally seeded per frame (deterministic). Or `scanlines` (CRT), or `paper` (print fibre)
6. **Gate weave** (sub-pixel, optional)

Text gets the same glue as everything else, so it sits inside the image, not on top of it.

## 9. procedural primitives (Vello, never image-generated)

Native components backed by engine primitives: always crisp (Vello), lit (§5), and materialed when the template asks (§8.1). Each exposes slots and dials like any component (07), and canvas forks any of them in one call (05 §4). Two families: tactile micro-primitives and the diagram kit.

### 9.1 tactile micro-primitives

| primitive | slots | engine pieces |
|---|---|---|
| `tape-label` | text | torn-edge procedural path (seeded), paper albedo + normal, shadow, text role `mono` or `sans-bold` |
| `loupe` | target node | refraction-distorted magnified copy of a region, glass rim, highlight beam |
| `type-cursor` | text | per-glyph reveal synced to the word grid, blinking caret, OS-style selection drag with handles |
| `odometer` | number | per-digit cylinder roll with spring settle, motion blur on digits |
| `signal-arcs` | origin | concentric arc paths, reveal-staggered, glow |
| `frame-wrap` | image | wood/gold procedural moulding, glass sheen sweep, hanging wire, cast shadow |
| `particles-air` | kind | dust, smoke or light-leak in the `air` band, seeded, lit |
| `badge-3d` | text/icon | extruded pill with bevel normal, lit |
| `search-morph` | url | text block morphs into a search bar, cursor types the URL (the meta-UI payoff) |
| `graph-line` | series | Vello path with glow stroke, path-reveal, camera `follow` on the head, auto pull-out at the end (Q1's rising graph in one component) |

### 9.2 the diagram kit (canvas Half 1)

Animated explainer diagrams are where models fall back to raw SVG maths and produce MS Paint. In cue each one is a primitive with dials, built and tuned in **3–8 canvas calls with zero coordinates and zero path maths**. Times point at the canvas benchmark reel (05 §4).

| primitive | slots | key dials | engine pieces | benchmark |
|---|---|---|---|---|
| `orbit-ring` | `center` (node, part or image), `badges[]` (icon or text) | `rings` 1–4, `dash`, `spin` (alternates per ring), `pop` stagger, `radius` | concentric dashed strokes with animated dash offset; badges ride `ring(n)` at an angle and pop on a spring with handoff; the center disc shrinks in from full frame | 0:03–0:06 |
| `diagram-morph` | `points[]` (labels), `shape` (`triangle`, `square`, `line`, `cluster`) | `split` stagger, `facets` on/off, `label_side` | one dot splits into n with spring separation, the dots connect into the shape, the polygon fills as lit facets (a triangle reads as a pyramid), vertex labels pop | 0:16–0:21 |
| `matrix-2x2` | `x_axis`, `y_axis`, `cells[4]`, `meter?` (series) | `split` order (1→2→4), `gap`, `meter_kind` (bar, stack) | a block splits on one axis with a spring gap, then the other; axis and cell labels set as type; side meters fill segment by segment on springs | 0:37–0:43 |
| `callout-measure` | `target` (node, part or matte), `labels[]` | `sides`, `ticks`, `offset`, `frame` (blueprint border on/off) | blueprint dimension lines: extension lines from the target's silhouette extremes, tick ends, dashed guides, trim draw-in with stagger, labels riding the midpoints | 0:29–0:31 |
| `timeline-rail` | `events[]` (year + card media) | `spacing`, `pan` curve, `lift` | an endless rail with ruler ticks, the camera trucks along it with `follow`, archival cards float at event ticks in the `front` band with cast shadows and real parallax, years roll like `odometer` | 0:32–0:33 |
| `path-draw` | `path` (a generator from §9.3 or an imported vector), `label?` | `width` + `taper`, `glow`, `follow` (camera on the head), `pullout` | a thick stroke with trim reveal and round or tapered caps, optional glow, camera follow on the head, a zoom out to reveal the whole shape at the end; `graph-line` is its data-driven case | 0:46–0:48 |
| `halo-dial` | `subject` (matte or part) | `ticks`, `spin`, `glow`, `radius` | a blooming disc in the `back` band behind the subject, a thin ring with a rotating tick ring (compass, radar), a slow pull out; pairs with a material on the matte | 0:10–0:14 |

### 9.3 the vector capabilities under the kit

Every Vello `shape` node carries these props, so the kit is thin composition and anything canvas makes gets them for free:

| prop | does |
|---|---|
| `trim` | start, end and offset, animated (trim paths). `reveal` is `trim.end` |
| `dash` | dash pattern + animated offset (marching lines, spinning dashed rings) |
| `taper` | width profile along the length (ribbon heads, brush ends) |
| `glow` | stroke bloom, tinted by a token |
| `morph` | point-set and shape morph with arc-length correspondence; `split` 1→n and `merge` n→1 with spring separation |
| `ticks` | a ruler generator along any path or ring (count, length, major every n) |
| `facets` | a polygon becomes a faceted surface with one normal per facet, lit by §5 |
| `boil` | the §8.1 wobble field on control points |
| `generator` | named path generators with dials (`arc`, `s-curve`, `spiral`, `rise(series)`, `ring`, `rail`), so no model ever writes a bézier control point |

## 10. one graph: preview and export

- **Preview** compiles the same render plan with `quality=preview`: proxy media (half-res, intra-frame codec made at index time), half-res tiles, the same shaders and the same motion. Target: **60fps at 540×960 on an integrated GPU, 30fps at 1080×1920 on a mid laptop GPU**. If the budget slips, the preview drops resolution, never logic.
- **Frame tile cache**, content-addressed: `hash(node IR + inputs + t)`. Editing `b07` keeps `b01–b06` and `b08+` cached. Re-export after a one-beat change re-renders only that beat's frames and splices the encode at a GOP boundary (closed-GOP export).
- **Export:** full resolution, 10-bit internal pipeline (rgba16f), Rec.709 out, H.264/HEVC/ProRes. Audio mixed sample-accurately, loudness normalised to −14 LUFS integrated with −1 dBTP for reels.
- **Speed target:** a 60s 1080×1920 reel exports in **≤ 20 s** on an RTX-3060-class laptop with hardware encode. Faster than real time is a hard requirement, not a stretch goal.

### preview transport (engine side; the UI side is 10 §1.1)

Preview frames leave the engine as a **low-latency hardware-encoded stream**, never as images in JSON.

1. The composited preview frame (rgba16f) goes through a compute pass that applies the output transform and writes NV12 into a pooled texture.
2. The NV12 texture goes to the hardware encoder without a CPU round trip where the platform allows it (D3D11/D3D12 interop into NVENC, AMF or QSV on Windows; an IOSurface-backed texture into VideoToolbox on macOS). Otherwise one readback into a pinned staging buffer.
3. Encoder settings: H.264 (HEVC where the webview decodes it), no B-frames, one-frame lookahead off, CBR about 12 Mbps at 1080×1920 and 4 Mbps at 540×960, an IDR on every seek and every 2 s. Encode costs about 3 ms a frame.
4. Each packet (`{seq, pts, keyframe, bytes}`) goes onto the view's Tauri `ipc::Channel` as raw bytes. A slow consumer never stalls the renderer: the channel keeps a 6-packet window, and on overflow the engine drops to the next IDR.
5. **Exact stills** (pause, edit-mode selection) are a lossless RGBA8 readback of the same frame, sent through a pooled WebView2 shared buffer on Windows and raw bytes elsewhere. **Raw fallback** when no hardware encoder exists: RGBA8 at card resolution, 30 fps cap, same paths.

The preview stream is a view of the render plan, so it can't disagree with export beyond resolution and proxies (invariant 2). Models never see this path; they get frame URIs (03 §7).

## 11. audio foundation (sfx content deferred to v1.5)

- Lanes: `voice`, `music`, `sfx` (reserved, empty until v1.5).
- Ducking: the music lane side-chains under voice (−9 dB, 120 ms attack, 400 ms release by default; template-tunable).
- **Event bus:** every caption in/out, scene enter, transition, hit and component state change emits an event `{t, beat, node, kind}` into `events.jsonl` at compile time. In v1.5 sfx subscribes to this bus. No foundation change is needed.
- Clipping guard: true-peak limiter on the master. Clipping is a gate-1 fail.

## 12. failure modes and what the engine does

| failure | behaviour |
|---|---|
| anchor not tracked in a beat (person off-screen) | compile error with the beats where the anchor exists; the verb returns `alternatives: [frame.center, subject.last_known]` |
| missing asset | placeholder card with a striped "missing" texture in preview; export refuses |
| GPU device lost | rebuild the device, re-upload from the tile cache, resume preview within 1 s |
| VRAM pressure | the pressure ladder (§13), never crash; export slows down instead of degrading |
| codec unsupported in hardware | software decode path, transparent to the caller |
| non-deterministic output detected (debug builds hash every frame twice) | hard error naming the node |
| a glyph no font in the stack covers | `E_GLYPH_MISSING(node, U+XXXX)`; never a tofu box on screen (§14) |
| hardware encoder busy or lost mid-preview | re-create once, then the raw fallback (§10) |

## 13. GPU and memory budget

A 60 s 1080p clip, its mattes and depth, a dozen Vello layers, part sets, the tile cache and ONNX indexing must share a 6 GB laptop GPU without ever running out.

- **Budget discovery.** The real budget comes from the OS: DXGI `QueryVideoMemoryInfo` (Windows), Metal `recommendedMaxWorkingSetSize` (macOS), `VK_EXT_memory_budget` (Vulkan). cue's cap is 70% of it minus a 512 MB reserve for the webview and the sky, re-read every 2 s and on the OS budget-change notification.
- **One allocator.** Every texture and buffer comes from `GpuPool`: size-class buckets keyed by `(format, w, h, usage)`, leased and returned, never created in a hot path (a CI lint rejects `create_texture` outside the pool).
- **Default split of the cap** (rebalanced when a class is idle):

| class | share | contents |
|---|---|---|
| decode rings | 15% | per active source, NV12: 8 frames ahead in the play direction for preview, 4 for export; a seek flushes the ring |
| tile cache | 35% | content-addressed tiles (§10), LRU, spilling to a compressed RAM tier and then to `.cue/cache/tiles` |
| layer textures | 30% | plates, props and parts as BC7 (compressed at import), mattes R8 at half resolution, depth R16; rgba16f only for lighting and glue intermediates |
| Vello scratch | 5% | per-frame path buffers, reused |
| ONNX | 15% | only while an index or canvas job runs; sessions load lazily and unload when their stage ends |

- **Proxy policy.** Cards preview from the 540×960 intra proxy (02 stage 1). The expanded sheet and the workspace use the original through hardware decode when the decode class has room, otherwise the proxy upscaled with a `proxy` badge. Export always reads originals.
- **Indexing runs out of process** (`cue-indexd`), so an ONNX crash or OOM can never take the editor down. It yields between batches while a preview plays. GPU priority: interactive preview > export > index.
- **Pressure ladder,** in order, each step only if the previous wasn't enough: (1) move cold tiles to RAM, (2) shrink decode rings to 3, (3) cards drop to proxy resolution, (4) pause index jobs and unload ONNX sessions, (5) halve preview resolution. Export never degrades: it renders in smaller tiles, layer by layer, and gets slower instead. Out-of-memory is a bug.
- **Acceptance:** on a 6 GB RTX-3060-class laptop, that 60 s clip with 12 Vello layers and indexing running holds ≥ 30 fps at card resolution with zero allocation failures for 10 minutes (11, P2 and P7).

## 14. text shaping and font fallback

- **Fonts are explicit.** Only fonts in the built-in library, the template's `resources/fonts/` or the space are ever used, each content-hashed into the document's dependencies. System fonts are never picked up implicitly, because that would break determinism (invariant 3).
- **Every role resolves to a stack:** the template font → the template's declared fallbacks → the closest library family of the same class (serif, sans, mono, display) by x-height and width from a metrics table → the Noto family for the run's script → a colour emoji font.
- **At compile time** each text node is itemised by script and bidi level (`unicode-script`, `unicode-bidi`), each run's characters are checked against the font's cmap, uncovered runs move to the next font in the stack, and every run is shaped with rustybuzz. Fallback runs are scaled to match the primary's x-height (cap height for all-caps roles) and share its baseline, so a fallback word doesn't jump.
- Fallback is a warning, not an error: `W_FONT_FALLBACK(b07.keyword, serif-accent, "ğ")` reaches the model and Developer Mode. A glyph nothing in the stack covers is `E_GLYPH_MISSING`; `.notdef` boxes are unrepresentable.
- Variable axes and OpenType features come from the role (`wght`, `opsz`, `ss01`), through swash. Colour glyphs (COLRv1, CBDT) are rasterised by swash into a glyph atlas at the size used; outline glyphs stay Vello paths.
- Layout measures with the same shaped result it renders. There is no estimated text width anywhere in cue.
- A template font that isn't installed and isn't in `resources/fonts/` fails the clone with its name (04 §7) and offers the closest library family.

## 15. the matte at composite time

The index makes a temporally stable matte (02 §2, stage 6). The compositor keeps it stable at full resolution:
- The half-resolution matte is upsampled with a fast guided filter that uses the full-resolution source frame as the guide, so hair and edges come back sharp without inventing flicker.
- In the edge band (alpha 0.02–0.98, dilated 4 px) the subject's colour is decontaminated: the background's spill is estimated and removed, so text placed `side="behind"` never shows a light halo around the person.
- Text behind the person gets a 1 px feather on the matte boundary, computed in linear light.
- Frames the index flagged `matte-unstable` refuse `side="behind"` (02 §10) with `E_MATTE_UNSTABLE(b07, 13.2–13.6s)` and the alternative `side="front"`.

## 16. boundaries

- **Engine owns:** time, geometry, light, motion maths, rig verbs, materials, the diagram kit, rendering, encoding, mixing, the event bus, schema validation.
- **Engine does not own:** what to show (model), what's allowed in a style (template), what's good (critic), where assets come from (Resource DB), how art is generated or cut into parts (canvas, 05 §4).
