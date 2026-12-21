# Cue v0.3 — Engine Architecture & Compounding Features (`features.md`)

Everything outside the raw editing tools in `tools.md` that turns `cue` from a static toolset into a **compounding, 2-minute AI video-editing engine**. Zero audio/beat-analyzer bloat, zero fake AI taste-judges, and zero hardcoded clip gimmicks.

---

## 1. Project-Wide Style Tokens (`style_tokens`)

A live project-level dictionary of named design variables that any dial in `tools.md` can reference instead of hardcoded values.

### 1.1 Token Categories

* `color_tokens` — Named palette slots (`$accent`, `$bg`, `$surface`, `$ink`, `$ink_muted`, `$glow`) shared across text, shapes, highlights, cards, and backgrounds.
* `type_tokens` — Named font slots (`$font_hero`, `$font_body`, `$font_accent`) so typography pairings stay unified across the entire edit.
* `surface_tokens` — Shared finish dials (`$grain_intensity`, `$shadow_opacity`, `$corner_radius`, `$vignette`) applied consistently across layers.

### 1.2 Live Re-Skinning

* `set_token` — Updates a single token value and immediately propagates to every layer, card, caption, and graphic referencing it.
* `swap_theme` — Swaps an entire set of tokens in one call to flip the full visual mood of a video (or cloned template) without touching individual layers.

---

## 2. Space Templates & Declarative Cloning (`space_templates`)

Powers the 2-minute template workflow (`read template -> clone_space -> drop in media -> tweak dials -> export`) with zero code writing.

### 2.1 Space Blueprint Format

* `declarative_json` — Pure data description of a pre-wired project space (canvas settings, style tokens, tracks, depth planes, look grades, animation defaults, and empty media slots)—zero scripts or imperative code.
* `typed_slots` — Named replaceable inputs (`a_roll`, `b_roll[]`, `cutout_subject`, `accent_color`, `headline_texts[]`) so the AI knows exactly what to plug in.
* `dial_defaults` — Pre-tuned starting values for every tool in the space that the AI can override per shot or beat.

### 2.2 Space Operations

* `save_space` — Strips raw file paths from a finished edit and exports its reusable structure and dials as a lightweight Space Blueprint.
* `clone_space` — Instantiates a fresh project from a Space Blueprint in milliseconds, ready for media binding and dial tweaks.
* `bind_slots` — Maps raw video/image files and text values into the cloned space's named slots in one call.

---

## 3. Composable Macro Forging (`macros` — The Toolsmith Loop)

Lets the system or AI forge new reusable 1-call studio moves purely out of `tools.md` primitives—without modifying engine code.

### 3.1 Macro Definition

* `macro_spec` — A small declarative recipe combining multiple `tools.md` calls (layers, masks, animations, transitions) under one reusable name.
* `exposed_dials` — Explicit parameters surfaced to the caller (e.g., `clips[]`, `cadence_frames`, `direction`, `duration_ms`, `accent_color`) with safe defaults.
* `pure_expansion` — Macros compile down to standard timeline layers at apply-time so every generated layer remains 100% editable and inspectable afterward.

### 3.2 Built-In Starter Macros (Data-Driven Examples)

* `flicker_stack` — Cycles a list of clips behind a cutout at a custom frame rhythm (e.g., `[2, 3, 2, 4]` frames) without manually authoring 40 micro-clips.
* `stagger_cards` — Places and animates a group of 2–6 media cards along a line, grid, or curved fan with automatic timing stagger and elevation shadows.
* `depth_headline` — Wires a behind-subject hero title + foreground accent word cleanly around a cut-out layer in one call.

---

## 4. Relative Timeline Anchors (`anchors`)

Eliminates brittle raw-millisecond math so trimming or swapping one clip never breaks the rest of the timeline.

### 4.1 Named Markers & Clip Edges

* `timeline_markers` — Named points on the timeline (`@hook`, `@beat_1`, `@drop`, `@closer`) that any layer, transition, or animation can lock to.
* `relative_offsets` — Frame-exact relative expressions (`clip_A.end - 3f`, `clip_B.start + 2f`, `@drop - 150ms`) evaluated automatically by the engine.

### 4.2 Automatic Ripple & Lock

* `anchor_lock` — Keeps attached captions, cutouts, transitions, and graphics locked to their parent clip when that clip is trimmed, slipped, or moved.
* `pin_to_range` — Automatically stretches or trims a background, scrim, or effect layer to match the exact span of a target clip or group.

---

## 5. Atomic Batching & Non-Destructive Checkpoints (`transactions`)

Makes AI editing fast, bold, and low-token instead of slow one-call-at-a-time trial and error.

### 5.1 Batch Execution

* `apply_edits` — Applies an entire array of timeline, layer, dial, and token changes in one single atomic call; rolls back cleanly if any operation is invalid.

### 5.2 Checkpoints & Branching

* `save_checkpoint` — Snapshots the full lightweight project state under a name (`rough_cut`, `graded`, `hook_v1`, `hook_v2`) in `<1ms` (zero media duplication).
* `revert_checkpoint` — Instantly restores any prior checkpoint when a creative experiment doesn't land.
* `diff_checkpoints` — Shows the exact dial/layer differences between two takes.

---

## 6. Fast Multi-Modal Visual Feedback Loop (`vision_feedback`)

Gives an AI that already has live vision the fastest possible way to inspect its own pixels in seconds, not minutes.

### 6.1 Rapid Inspection Modes

* `render_still` — Renders any exact frame(s) (e.g., mid-whip, silhouette flash frame, behind-head peak) to PNG in milliseconds.
* `render_filmstrip` — Generates a compact `N`-frame contact sheet (`3×3` or `4×4`) with frame/timestamp labels so the AI reviews an entire 30–45s edit in one image.
* `render_cut_joins` — Automatically renders a tight `[-2f, -1f, cut, +1f, +2f]` strip around every cut boundary in one image so the AI can verify cut-crossing momentum, flashes, and zero glitch frames in one glance.
* `render_range` — Fast draft MP4 render of any short `[start, end]` window (e.g., 3-second hook) in 1–2 seconds to verify real motion before full export.
* `render_ab` — Renders two checkpoints or dial variations side-by-side in a single comparison image for instant visual selection.

---

## 7. Zero-Bottleneck Local GPU Engine (`performance_engine`)

Built to hit `50+ fps` on a local laptop GPU (GTX 1050 Ti baseline) so a 30–45s master exports in 10–15 seconds instead of 15 minutes.

### 7.1 Range-Only On-Demand Processing

* `trimmed_matte_only` — Isolates cutouts strictly on the exact `[in, out]` seconds used on the timeline; never processes unused minutes of raw footage.
* `no_full_proxy_transcode` — Decodes source clips directly at target ranges without slow upfront full-file proxy conversions.

### 7.2 Content-Addressed Caching

* `matte_cache` — Caches computed cutout alpha streams by `(source_hash, in_ms, out_ms, matte_dials)` so tweaking text, color, or transitions never re-runs matting.
* `chunk_render_cache` — Hashes each 2-second timeline segment (layers, dials, tokens, inputs) and caches encoded chunks, stream-copy concatenating unchanged chunks so editing one moment re-renders only that 2-second window.
* `asset_and_font_cache` — Keeps decoded textures, procedural grounds, and loaded fonts warm in GPU memory across previews and final export.
* `zero_png_disk_thrash` — Pipes rendered GPU frames directly to the hardware encoder in memory instead of writing thousands of temporary PNGs to disk.

---

## 8. Mechanical Preflight Validator (`preflight`)

Instant (`<50ms`) structural sanity check before rendering—strictly mechanical integrity, never a creative taste police.

### 8.1 Mechanical Checks

* `media_and_font_check` — Verifies every referenced video, image, audio, LUT, and font file exists and decodes cleanly.
* `bounds_and_trim_check` — Catches negative durations, out-of-range source trim timestamps, and broken layer/anchor references.
* `matte_coverage_check` — Flags completely empty (`0%`) or solid-white (`100%`) failed cutouts before wasting a render.
* `canvas_clip_check` — Flags layers accidentally positioned completely outside the frame bounds.
* `color_tag_and_pts_check` — Verifies exported MP4 container `colr`/`nclx` metadata matches H.264 VUI `bt709` bitstream tags and confirms strictly monotonic PTS/DTS timestamps across concatenated chunks (prevents QuickTime/iOS color washout and stutter).

---

## 9. Token-Efficient Dual Interface (`cli` + `mcp`)

Keeps the AI's context window dangerously clear whether operated by an agent, a template runner, or a script.

### 9.1 Progressive Schema Discovery

* `compact_tool_surface` — Exposes clean, predictable command names with on-demand `get_tool_schema(name)` so the AI doesn't waste 20k tokens loading every dial description upfront.
* `parity_cli_mcp` — Identical JSON payloads work over both local CLI and MCP server with deterministic machine-readable outputs and clear error messages.