# cue v1.0 Master Architecture & Build Goal (`V1_GOAL.md`)

**Repo:** `C:\Users\hp\Music\Cue` (always `source "$LOCALAPPDATA/cue-toolchain/env.sh"` before `cargo`). **Current state:** P1-P5 closed, P6 M4 green (`57369ca`). The deterministic GPU compiler spine (`cue-contracts`, `cue-doc`, `cue-core`, `cue-media`, `cue-index`, `cue-res`, `cue-harness`, `cue-agents`) is alive and proven.

---

## The Soul of `cue` (Read Before Touching Code)

We are NOT building an After Effects clone, and we are NOT building a Remotion-style code generator where models write brittle layout code. We are building a **sovereign, self-growing video editing machine** split into three clean layers:

1. **THE BASE** (`cue-core`, `cue-doc`, `cue-index`, `cue-critic`, `cue-agents`, `cue-reverse`, `app/`): A small, rock-solid set of **irreducible visual physics primitives** + a hot-loadable plugin/shader substrate + a real visual critic + an autonomous multi-hour `/reverse` toolsmith + a focused live glass UI.
2. **THE HANDS** (`library/effects/`, `library/shaders/`, `library/plugins/`, `library/curves/`, `cue-harness`): Effortless, semantic, 1-verb creative tools for the Editor Agent. A human editor never writes raw code in After Effects; `cue`'s harness must feel **10x easier than After Effects** for an editing agent. Every move is 1 clean intent call, never pixel math. Crucially, `/reverse` can **forge new Hands** (style-specific plugins, WGSL shaders, effects, curves) whenever a style calls for them.
3. **THE OVERLAY** (`templates/<style>/style.cue` + style-specific plugins + resources + taste patches): The creator's editorial brain and taste. **100% created by `/reverse` and the user - NEVER hand-coded in this build.**

**Freedom to think better:** This document defines the visual bar, the physics, and the invariants. If you see a cleaner, more unified primitive or shader contract that delivers equal or greater visual range with less complexity, design it and own it. Optimize for **architectural elegance and real visual power**, never file count.

---

## 0. Hard Operating Laws

* **ZERO templates built:** Do NOT download paintings for `@template:arthur` and do NOT build `@template:andrew`, `kallaway`, `minimal`, or `joseph`. Spend 100% of your craft on The Base, universal starter Hands, Critic, `/reverse`, and the Cockpit UI.
* **ZERO test-marathon or static busywork, YES fast real-pixel smoke checks:** Skip writing/running slow integration tests, `xtask accept` marathons, Playwright suites, or VRAM soaks, and keep `STATE.md` to 2 crisp lines per subsystem boundary. Codex will run full testing and bugfixing after you finish. Your verification gate is:
  1. Fast compile + lint cleanliness (`cargo check --workspace`, `cargo clippy --workspace -- -D warnings`, `npm run build` in `app/`).
  2. **Real-pixel visual smoke check (never code blind):** Use the raw, muted talking-head sandbox clip provided by the user (pass synthetic beat timestamps so muted audio never stalls ASR) to render 1-3 quick frames per major visual primitive/effect (behind-subject text, orbit/3D text, live eye/mouth PIP sub-viewports, hot-loaded WGSL shaders, 3D mesh deformers, motion lock) and visually inspect the rendered PNGs to verify real pixels, correct UVs, crisp mattes, and zero black/broken frames.
* **Zero hollow beams:** Keep `#![deny(clippy::todo, clippy::unimplemented)]`, zero stubs, zero dummy defaults, strict layer isolation (`INTERFACE -> AGENTS -> HARNESS -> INDEX -> ENGINE`), and clean `cue-contracts` amendments (version bump + schema regen) whenever extending schemas.

---

## 1. Visual Bar: What The Base Must Express Effortlessly

You cannot see the target reference reels directly, so here are the exact visual mechanics found across top-tier modern short-form and storytelling edits that `cue`'s engine must be able to compose cleanly without hacks:

* **Typography as choreography:** Words orbiting in a 360-degree ring around a speaker's torso or around a vintage CRT TV; text curving along a shoulder/neck contour; vertical poster-stack titles (`THAT KID WAS ME`); perspective-tilted 3D text hovering over a laptop keyboard; mixed inline font roles/weights/colors inside one phrase (sans + italic serif + bold red accent); split-depth sandwiching (giant display word behind the speaker's matted head + cursive script in front of their chest); glowing neon type inside a Figma-style selection box with 4 corner handles; 3D puffy/inflated glossy text and brushed metallic chrome pill badges.
* **Live video inside physical objects & multi-crop PIPs:** Three live cropped video boxes zooming into a speaker's eyes and mouth floating around their face with drop shadows; a physical 3D open magazine turning a page with live video playing on both pages; a vintage CRT TV cutout playing a live clip; a torn-paper horizontal rip revealing a `$100` bill underneath; a rounded halftone magazine card; a curved 3D wall of live/thumbnail reel cards; 3D photo cards fanning out from a speaker's raised hand with hand-drawn animated curved arrows.
* **Optical & atmospheric VFX:** Halftone dot-screen overlays; incandescent red thermal silhouette washes across a matted speaker; macro LCD RGB subpixel zooms on view counters; horizontal speed-smear / kinetic echo motion streaks; moving window-blind / leaf gobo shadows drifting across warm craft paper or corkboard flatlays; B&W high-contrast ink-bleed transitions; mosaic face censor blocks snapping off; waving cloth/flag displacement; multi-plane 2.5D parallax dioramas (mountain + towers + cutout walking through a gate); and pure cinematic restraint (clean grainy B&W with subtle subtitles when the story needs silence).

**The architectural insight:** 95% of every shot above reduces to **6 irreducible Base primitives**. Build those 6 cleanly instead of hardcoding 30 brittle one-offs.

---

## 2. THE BASE: The 6 Irreducible Primitives (`cue-doc`, `cue-core`, `cue-index`, `cue-harness`)

### 2.1 First-Class Spatial & Path Glyph Engine (`cue-doc` + `cue-core`)

Upgrade text from flat wrapped blocks to **per-word / per-glyph 2.5D instances** `(x, y, z, rx, ry, rz, scale, skew, blur, opacity)`:

* **Parametric Path Layout:** Lay words/glyphs along any curve: circle/orbit ring, arc, vertical spine, outer frame border, silhouette contour, or arbitrary 3D perspective plane (`rx, ry, rz`).
* **Rich Inline Styling:** Mixed font roles, weights, slants, scales, and color tokens inside a single caption/title node.
* **Kinetic Glyph Physics & Surface Shaders:** Per-word/char spring stagger, syllable-hit slams, split-depth behind/front sandwiching, plus glyph-mask surface shaders (flat ink, neon optical bloom, 3D extruded/beveled/puffy balloon, brushed chrome, selection-handle box).

### 2.2 Live Source Sub-Viewports & Arbitrary Masking (`cue-core`)

* Any layer can sample a **live cropped/tracked sub-region of the source video** (or another clip/scene) with rounded corners, borders, and drop shadows (powering live eye/mouth PIP boxes, CRT TV screens, magazine pages, and multi-card walls).
* Support procedural and texture-driven **alpha/wipe masks** (torn-paper rip edge, ink-bleed threshold, shape reveal, object/matte-driven wipe).

### 2.3 Hot-Loadable WGSL Shader & `@plugins` Substrate (`cue-core` + `cue-harness`)

Move `@plugins` from v2.0 to **v1.0** so `cue` can grow visual vocabulary as data without recompiling Rust:

* **Hot-Loadable WGSL Stack:** Layers, mattes, transitions, and camera passes can attach standalone `.wgsl` shaders with standard deterministic uniforms (`time`, `beat_progress`, `audio_energy`, `matte_tex`, `depth_tex`, `scene_tex`, `seed`, `params[16]`).
* **Instant Plugin/Shader Validator (<50ms):** Every plugin folder (manifest + KDL + optional `.wgsl`) is validated via `naga` parse, uniform layout check, and a 64x64 GPU dry-run frame render, returning exact line/column diagnostics so agents self-repair broken shaders in seconds and never crash the engine.
* Ship a clean core set of `.wgsl` shaders on this exact mechanism: halftone dot screen, silhouette thermal/neon glow, frosted-glass live backdrop blur, directional speed-smear / whip-pan / radial zoom blur, RGB chromatic hit-split, macro LCD RGB subpixel zoom, moving gobo shadow overlay, B&W ink-bleed threshold, mosaic censor, background isolate (dim/blur/desaturate behind matte), film-burn/light-leak, and 8fps `boil`.

### 2.4 Parametric 3D Mesh Deformer (`cue-core` vertex stage)

Extend flat 2.5D quads with subdivided mesh deformation in the vertex shader:

* **Cylinder / Arc Bend** (curved 3D reel/card walls)
* **Page-Curl Fold** (3D physical magazine/book page turn with live video surfaces)
* **Cloth / Wave Ripple** (waving flags, banners)
* **3D Card Fan, Cascade & Tumble** (hand-fanned photo cards, tumbling playing cards, 2.5D parallax dioramas)

### 2.5 Motion Lock, Anchors & Audio-Transient Rigging (`cue-index` + `cue-core`)

* **2D + Scale + Rotation Tracking:** Point, planar, and object/body-part tracking (`subject.eye.l/r`, `subject.mouth`, `subject.hand.l/r`, `prop.*`, background surfaces) with rigid or spring-damped lock.
* **Camera Stabilization (`Rig::Headlock`):** Eye/head-centered lock for kinetic punch sequences.
* **Source-OCR Exclusion:** Detect burned-in captions/UI on source clips during indexing so overlays never collide with existing text.
* **Audio-Transient Triggers:** Beat-drop and vocal-stress markers that snap hits, punches, and smears to exact audio frames.

### 2.6 Sandboxed Procedural Craft Runner (`cue-harness` + `cue-res`)

Expose a clean sandboxed Python/Rust craft toolbelt via MCP/harness (outputs stored in `cue-res`, rendered deterministically):

* Procedural SVG/vector generator (hand-drawn accent strokes, curved arrows, callout brackets, diagrams)
* Data chart synthesizer (layered bar, line, area, radar charts)
* Color & Texture Lab (custom 3D `.cube` LUTs, torn-paper masks, gobo patterns, paper/grain/halftone textures)
* Optical-flow easing curve fitter (`fit_curve` -> saves reusable named curves)
* Layered ImageGen adapter + `canvas` `art`/`parts`/`trace` + Asset Gate (OCR baked-text reject, matte/halo, saliency, style coherence) for Type 2 motion graphics (`mega-spec/06`, all 8 composable archetypes + Hero Lock).

---

## 3. THE HANDS: Effortless Semantic Starter Kit (`library/effects/`, `mega-spec/07`)

Build a tight, high-craft universal starter library of semantic effects on top of the 6 Base primitives so the Editor Agent achieves pro motion design in 1 clean verb call (unified 4-control manifests: **Quick Look**, **Speed**, **Slots**, **Style**):

* All 16 core talking-head effects from `mega-spec/07` §6 (`keyword-caption`, `line-caption`, `behind-word`, `split-depth-title`, `headlock-caption`, `body-wrap-lines`, `step-sequence`, `counter-geometry`, `cards-around`, `orbit-pills`, `image-trail`, `carousel`, `gradient-word`, `editorial-poster`, `brush-glow`, `word-cloud-title`)
* Plus high-leverage spatial/VFX starter Hands powered by the new primitives: `orbit-text`, `pip-callouts`, `torn-paper-reveal`, `page-flip`, `halftone-card`, `parallax-diorama`, `lcd-zoom`, `gobo-frame`, `puffy-type`, `behind-glow`.

---

## 4. Real Visual Critic (`cue-critic`, `mega-spec/09`) & Providers (`cue-agents`, `mega-spec/03`)

* **Gate 1 (Analytic IR Checker):** Every 09 §2 finding (`F_COLLISION` including source-OCR boxes, `F_PLACEMENT`, `F_UNSEATED`, `F_REPEAT`, `F_TRANSITION_REPEAT`, `F_BACKDROP_REPEAT`, `F_DRIFT`, `F_AUDIO`, `F_SAFE`).
* **Gate 2 (Pairwise Real-Eyes Director Review):** Side-by-side beat comparison against reference clips hunting dead motion, pasted-on craft, and lazy ideas (max 3 fix rounds).
* **Gate 3 (Taste):** Verifies committed taste patches.
* **Providers & Merge:** Finish Codex ACP adapter, streaming DeepSeek/Groq native HTTP loop, HTTP MCP transport (Developer Mode), and `merge-to-template` with diff review.

---

## 5. Hours-Long Autonomous `/reverse` Toolsmith & Brain-Extractor (`cue-reverse`, `mega-spec/08`)

`/reverse` is the compounding heart of `cue`. Design it to run autonomously for hours with persistent checkpointed SQLite job state + context compaction across all 4 modes:

1. **Finished Videos (2-10 clips)**
2. **Raw/Edit Pairs + Auto Before/After Split-Screen Detection & Crop**
3. **Editing Tutorial Video Mode** (reads instructor reasoning + keyframes/UI -> translates visual physics into native `cue` plugins, curves, and shaders)
4. **Style Breakdown Packs** (`.fig`, key-frame collages, fonts, LUTs, textures, reference clips)

**Core `/reverse` capabilities:**

* **Extract the Editor's Brain (not surface stats):** Map *editorial judgment* into `style.cue`: when to hit hard with VFX vs. when to stay raw/silent (restraint), pacing curves, metaphor ladder patterns, camera choreography, `fit_curve` easing, and 3D `.cube` LUTs.
* **Toolsmith Powers (`create_plugin`, `create_shader`, `create_effect`, `create_curve`, `render_compare`):** When a reference style uses a signature visual move not in `library/`, `/reverse` forges a reusable KDL plugin + validated `.wgsl` shader/curve, renders a held-out beat through the real GPU engine, runs pairwise visual comparison against the reference clip, and iterates until indistinguishable - so the Editor Agent can later execute that creator's style in minutes.
* **Structured Engine Gap Loop (`missing-capabilities.md`):** When `/reverse` hits a genuine Base ceiling after trying the 6 primitives, log a crisp, deduped capability report (exact visual problem, reference timestamps, what was tried, minimal primitive needed).

---

## 6. Focused, High-Craft Cockpit UI (`app/`, `mega-spec/10`)

Build a clean, rock-solid Tauri v2 + React desktop app (Hark.com calm glass chrome over `Cloudscape` WebGL sky) consuming one unified `CueEvent` stream and preview transport (WebCodecs + raw fallback):

* **Chat & Live Preview (`/`):** Streaming markdown chat, compact live preview cards (hover `expand` & `download`, `stop`, inline gate option tiles), bottom-right indexing pill, Developer Mode toggle (raw MCP calls + HTTP transport).
* **Workspace (`/space/:project`):** Full-screen preview + Edit Mode direct manipulation (select, move, retime snapped to syllables, inline text edit, resource swap, right-side 4-control effect panel + camera rig picker, plain-English **Commit Sidebar** writing to the taste layer), plus Storyboard, Resources, and Taste / `merge-to-template` diff tabs.
* **Templates (`/templates`):** Installed `@template` gallery with poster clips, forged plugin counts, and taste-layer status.
* **Reverse Cockpit (`/reverse`, `/reverse/:session`):** Drop zone for all 4 input modes, live multi-hour job progress, forged plugins inspector, side-by-side reconstruction viewer, generated template card, and `missing-capabilities.md` viewer.

note: the raw clips to test video editing tools on quickly: 
"C:\Users\hp\Music\Cue\ref\clip (1).mp4"
"C:\Users\hp\Music\Cue\ref\clip (2).mp4"