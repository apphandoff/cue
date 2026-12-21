# `cue` v0.3 — Vision, Physical Architecture & Proof Specification

## North Star & Asymmetric Stakes

`cue` is being built on a fixed five-version arc (`v0.0` through `v0.5`, frozen after `v0.5`). Rust `v0.0` (`92k LOC`, `0.2 / 10`) solved irrelevant systems problems. `v0.1` (`7f45e50`, `0.9 / 10`) proved a basic editor. `v0.2` (`4582d21`, `4.1 / 10`, `24.9 fps`) proved a usable local GPU floor. Current `main` (`cc9ae77`) landed the 13 studio tool families, compounding primitives, and 2-second chunk cache, yet cold naked-pixel review still grades it **`6.1 / 10`** (internal self-audit `6.4 / 10`).

That gap matters because of what happens next. In `v0.4`, `cue` gets engulfed by a multi-space agent harness like tabs in a browser, where autonomous **Editor** and **Reverser** agents spin up isolated editor environments (`spaces`) to edit any footage on demand, followed by `v0.5` UI and template generation. If `v0.3`'s natural gravitational pull still produces AI/Remotion slop unless a human hand-codes 200 lines of pixel coordinates, `v0.4` will only manufacture slop at scale.

Look at the paradox in the local reference library: `assets/statically editing/slop_edit2.mp4` packs five times more visual elements per second than `assets/refs/v.0.3_first-test/video (2).mp4` (toggles, progress bars, terminal windows, donut charts, line graphs, checkmarks) and still reads five times cheaper in under 500ms. Activity is not motion, and motion is not emotion. Human craft in `video (2).mp4` (and its clean 2.1s core `assets/refs/v.0.3_first-test/correct video.mp4`) comes from coupled physical reactions, true velocity-vector shutter blur, multi-stage kinetic births, curved spatial trajectories with Z-depth stacking, overlapping action with zero dead frames, and real studio light. `slop_edit1.mp4` and `slop_edit2.mp4` expose the opposite: flat white voids, global Gaussian blur wipes, 600ms frozen frames, and literal SaaS clipart for every spoken noun.

`cue` is a deterministic, deeply dialed 2D/2.5D studio editor and compounding engine — universal Layer 1 tools first, composed looks second via live `style_tokens`, declarative `space_templates`, and pure-expansion `macros`. Frontier AI models already watch video and hear audio; they bring the eyes, ears, and editorial taste. `cue` v0.3 is not stamped finished until it permanently breaks the AI/Remotion slop wall on a single local GTX 1050 Ti laptop, hitting **`>= 50 fps` GPU**, **`>= 30 fps` wall-clock end-to-end**, and **`>= 8.0–8.5 / 10` on blind naked-pixel playback across all four showcases**.

---

## Tier 0 — Persistent World & Compiled GPU Substrate

### 0A. Persistent World Timeline & Semantic Anchors

**Soul, Intent & Human Reality**

A real film does not erase the universe every 2.5 seconds and boot a fresh PowerPoint slide. In `cc9ae77`, shots act as isolated spatial containers (`src/renderer/scene.ts:1780-1792`), so cuts constantly reset camera momentum, subject alignment, and typographic anchoring to zero. That structural reset is why Montage fell into a rigid `1.0s / 1.5s / 2.0s` metronome and Stylized kept restarting into fresh static cards. When shots become camera windows and beat intervals over one persistent global world, a word, eye-line, hand gesture, color accent, or camera vector can survive a cut naturally. For `v0.4` agents, semantic anchors mean an AI editor stops guessing fragile raw pixel coordinates and instead places elements relative to the real human and room inside the frame.

**Technical Contract**

* `[HARD INVARIANT]` Elevate the timeline into one persistent global world where shots operate as camera windows and beat intervals over persistent entity tracks rather than isolated spatial resets.
* `[HARD INVARIANT]` Entity tracks carry semantic anchors (`head`, `hand`, `eye_line`, `horizon`, `baseline`, `receiving_plane`), kinematic state (position, velocity, acceleration, scale, rotation, depth), material/lighting relationship, visibility/occlusion, and editorial role.
* `[HARD INVARIANT]` Subjects, words, eye-lines, color accents, and camera vectors persist and hand off across cut boundaries with zero unexplained position/velocity resets.
* `[HARD INVARIANT]` Keep the public CLI and MCP JSON surface compact, human-readable, and token-efficient for `v0.4` agents. Preserve `style_tokens`, `space_templates`, `macros`, and `anchors` as first-class primitives without inflating into a verbose 3D scene-graph schema.
* `[OPEN DESIGN]` Internal representation of world tracks, anchor resolution storage, and migration of existing shot-scoped schemas so current valid operations remain ergonomic.

### 0B. GPU-Native Compiled Render Graph (Killing Split-Brain Export)

**Soul, Intent & Human Reality**

In `cc9ae77`, the GPU is already fast, yet export wall-clock speed is cut nearly in half (`54.0 -> 29.4 fps` on Montage; `48.0 -> 25.0 fps` across `467` DOM frames on Stylized) because the renderer is split-brained. Planar plates take `src/renderer/direct.ts`, while arbitrary text, SVG, masks, and nested structures fall back to DOM layout waiting through three `requestAnimationFrame` callbacks (`src/renderer/page.ts:309-320`), converting video frames via `OffscreenCanvas.convertToBlob()` (`page.ts:216-231`), rasterizing text via `toDataURL()` + image decode (`src/renderer/ink.ts:302-315`), rebuilding `prepareDirect()` every frame (`page.ts:556-582`), resetting temporal GPU state every 2-second batch (`page.ts:553`), and capturing DOM plates into 8-bit RGBA8 textures (`src/renderer/gl.ts:397-415`) before entering the Float16 linear compositor. That split-brain architecture burns seconds on CPU/DOM serialization while degrading bit depth and introducing visual drift between GPU and DOM layers. Compiling the entire project once into an immutable GPU render graph turns export into pure, deterministic GPU execution.

**Technical Contract**

* `[HARD INVARIANT]` Compile a project once into an immutable GPU render graph containing static draw commands, persistent textures and glyph atlases, typed timeline curves, compact per-frame uniform buffers, media decode plans, and explicit temporal state dependencies.
* `[HARD INVARIANT]` Preserve temporal GPU state cleanly across 2-second chunk boundaries (zero temporal reset artifacts at chunk seams).
* `[HARD INVARIANT]` Remove DOM `NodeScene` export authority, `painted()`, `paintMedia()`, `3× rAF` export waits, `OffscreenCanvas.convertToBlob()` video fallbacks, `toDataURL()` text serialization, per-frame `prepareDirect()`, and 8-bit RGBA8 `gl.capture()` from the standard export path.
* `[HARD INVARIANT]` Maintain linear Float16 compositing precision end-to-end through final output dither; keep anti-banding strictly at the final output pass.
* `[HARD INVARIANT]` Retain DOM strictly as an explicit escape hatch for unsupported arbitrary HTML/SVG embeds and interactive preview inspection, never as an implicit fallback for standard studio layers.
* `[OPEN DESIGN]` Linear effect-chain shader fusion strategy, persistent scratch texture pool layout, and typed-array uniform packing format.

---

## Tier 1 — Core Physical Laws (Motion, Matte/Light, Typography)

### 1A. Unified Motion Evaluator & Physical Kinematics

**Soul, Intent & Human Reality**

Nothing exposes an amateur or AI edit faster than flat CSS easing, dead holds where frames freeze identically for 600ms (`slop_edit1.mp4`), or fake full-screen Gaussian blur wipes between slides. In `cc9ae77`, motion logic is duplicated across `src/renderer/kinetic.ts`, `src/renderer/moves.ts`, camera logic (`src/renderer/scene.ts:39, 349-371, 1120-1222`), and post-hoc scalar velocity guessing in `src/renderer/splice.ts:41-93`, while `src/renderer/splice-shader.ts:14` calls `mirrorCoord()` and visibly tiles mirrored pixels across the frame edge during `LEFT?` whip-throws. Real After Effects motion (`video (2).mp4`) obeys one physical law: high-influence asymmetric velocity curves that snap in and glide into a long settle, overlapping action where element B launches during the final 30–40% of element A's settle tail, and shutter blur strictly aligned to each layer's instantaneous travel vector that vanishes to tack-sharp clarity the millisecond motion stops.

**Technical Contract**

* `[HARD INVARIANT]` Unify `kinetic.ts`, `moves.ts`, camera motion, text reveals, trails, and `splice.ts` into one deterministic trajectory evaluator that carries position, velocity, acceleration, and settle state continuously across cuts.
* `[HARD INVARIANT]` Support true asymmetric velocity curves (steep high-influence acceleration into extended critically damped or smooth settle), optional micro-anticipation, subtle alive micro-drift during active holds (preventing unintentional 100%-frozen dead frames during kinetic sequences), and momentum-releasing exits.
* `[HARD INVARIANT]` Derive directional and radial-zoom shutter motion blur strictly from instantaneous layer/camera trajectory velocity, clipped to bounded pre-cut and post-cut temporal windows so blur never leaks across hard cuts and snaps to zero blur at rest.
* `[HARD INVARIANT]` Permanently delete `mirrorCoord()` UV tiling from `splice-shader.ts` and ban global full-screen Gaussian blur-wipe crutches; zero mirrored edge bands may appear on any 10 fps transition strip.
* `[HARD INVARIANT]` Support multi-stage kinetic births (trigger/lead impulse -> scale-slam with bounded bloom and dissipating accent particles/flanks -> razor-sharp lock) and curved spatial trajectories that pull depth-ordered overlapping stacks into alignment.
* `[OPEN DESIGN]` Curve parameterization API (e.g., speed/influence handles vs. named physical profiles), shutter angle defaults, and temporal oversampling tap count per GPU pass.

### 1B. Adaptive Full-Res Matte Packet, Relightable Surfaces & Studio Grounding

**Soul, Intent & Human Reality**

In `cc9ae77`, mattes are inferred at `~512px` (`src/media/matte.ts:345-349`) and stored as compressed `yuv420p` H.264 grayscale videos (`matte.ts:454-459`) before upscaling back to 1080p, while `src/renderer/gl.ts:473-480` fakes `light_wrap` by blurring the entire background. On naked pixels, that creates fuzzy shoulder halos on monochrome MrBeast (`Editorial 00:18–00:20`), crushed muddy shirts with smeared moving hands (`Montage 00:06–00:07`), a flat beige plank sticking out of the skull on `DAY DREAM` (`Stylized 00:09–00:10`), and floating cutouts whenever a subject sits on bright backgrounds. A real studio composite grounds the human inside a lit physical room: clean hair and finger edges at full resolution, recovered foreground edge RGB free of old-background spill, directional light wrap matching the new backdrop's real color and angle, soft contact shadows anchoring chair or torso to a radial studio cyclorama (`#EAEAEA -> #CFCFCF`, never blinding `#FFFFFF`), and real recessed interior cavity depth whenever a surface splits or hinges open.

**Technical Contract**

* `[HARD INVARIANT]` Retire upscaled `~512px` `yuv420p` alpha video as the final matte representation. Keep the `<= 25 MB` local model budget (4.38 MB SegFormer B0 as fast coarse proposal) and run an adaptive full-resolution guided edge solve strictly inside the trimap uncertainty band (hair, hands, feet, contact edges, fast motion).
* `[HARD INVARIANT]` Cache a high-precision relightable matte packet containing full-res coverage, edge confidence, decontaminated foreground RGB (true foreground color recovery, not naive neighbor sampling), contact point, optional depth span, and shadow casting/receiving parameters.
* `[HARD INVARIANT]` Composite in linear premultiplied space with directional contact shadows, receiving-surface light wrap derived from actual backdrop radiance/direction, and local light-temperature adaptation.
* `[HARD INVARIANT]` Provide real studio cyclorama grounding (radial studio falloff + grounded contact/floor shadow) so studio talking-head compositions read as a lit physical room rather than a pasted cutout on flat white.
* `[HARD INVARIANT]` Fix three verified optical defects at the shader level: genuine recessed-cavity wall thickness, interior depth, and directional shading on `hinge` (zero flat-plank look); depth-plane refraction on glass; and clean tonal separation on `monochrome_print` with preserved dark-fabric detail, crisp moving hands, and zero edge halo.
* `[HARD INVARIANT]` Pass 4× zoom matte edge crop inspection with zero bright/dark edge halo and zero color-temperature discontinuity against the new backdrop.
* `[OPEN DESIGN]` Exact guided-filter / closed-form matting solver kernel inside the uncertainty band, packet on-disk binary layout, and temporal edge stabilization parameters.

### 1C. Persistent Native HarfBuzz GPU Texture Typography

**Soul, Intent & Human Reality**

Text is half of short-form visual storytelling, yet in `cc9ae77` text either falls back to slow DOM capture or rasterizes through `OffscreenCanvas` -> `toDataURL()` -> PNG decode (`src/renderer/ink.ts:302-315`) on every frame. At the same time, hand-rolling a custom MSDF/SDF font shaper from scratch is a classic engineering trap that breaks kerning, italics, variable weights, and Unicode ligatures. The clean physical solution is using Chromium's native HarfBuzz text shaper once per unique glyph/word run directly into persistent HiDPI WebGL2 textures (`texImage2D` atlas), while storing optical ink bounds, baselines, and word slots in the compiled graph. Typography then renders at 100+ fps directly on the GPU, never shifts horizontally during word-by-word reveals, and locks cleanly onto world/subject anchors with real surface lighting response.

**Technical Contract**

* `[HARD INVARIANT]` Do not build a custom MSDF/SDF font shaper from scratch. Rasterize each unique glyph or word run once via Chromium's native HarfBuzz shaping from `OffscreenCanvas` directly into persistent HiDPI WebGL2 textures (`texImage2D` atlas), preserving exact kerning, italics, variable weights, and Unicode.
* `[HARD INVARIANT]` Precompute and store optical ink bounds, baselines, word slots, `shared_word_lock`, and `auto_clear_stack` in the compiled render graph so words exhibit zero horizontal or vertical jitter during staggered reveals.
* `[HARD INVARIANT]` Allow compiled typography to bind to persistent world/subject anchors and participate in surface lighting, directional shadows, and trajectory shutter blur inside the linear Float16 GPU graph.
* `[OPEN DESIGN]` Atlas bin-packing strategy, HiDPI scale factor selection relative to maximum animated scale, and atlas eviction policy across long timelines.

---

## Tier 2 — Anti-Slop Authoring Grammar & `CRAFT.md`

### 2A. Thin Deterministic Authoring Primitives

**Soul, Intent & Human Reality**

`cue` must never contain an automated "taste police" runtime that blocks valid edits or guesses beats with Whisper/STFT. Instead, the editor's own authoring grammar should make physical, emotionally weighted filmmaking the shortest path — and make cheap Remotion habits structurally unnatural. In `video (2).mp4`, graphics appear because a thought or beat triggers them; the entire room absorbs the mass of a hero slam; one subject and one typographic lockup hold primary attention while everything else yields; and kinetic bursts breathe against genuine unadorned human holds. Adding six razor-thin deterministic primitives gives `v0.4` agents an explicit vocabulary for causality, hierarchy, restraint, mass, cross-cut continuity, and kinetic choreography without adding a single line of automated creative guessing.

**Technical Contract**

* `[HARD INVARIANT]` Expose thin, purely deterministic authoring primitives in the public CLI/MCP schema (zero runtime taste-blocking or audio-beat guessing):
  * `cause` with `lead / impact / settle / tail` phases so visual events declare their trigger (word, gesture, camera impulse, cut, or time cue) and execute clean physical handoffs.
  * `attention` hierarchy (`primary`, `support`, `texture`, `memory`) defining structural salience so secondary elements never accidentally fight the speaker and hero message at equal visual weight.
  * `quiet` span as a first-class primitive for unadorned human breath, gaze, or hold — enforcing zero automatic drift, zoom, grade jump, or new high-salience layers during the span.
  * `mass`-driven world impulse and receiving surface planes so heavy arrivals impart a bounded physical reaction to the camera, backdrop vignette, and nearby receiving surfaces, while cards, paper, cutouts, and type cast/receive directional shadows and light temperature.
  * Cross-cut continuity bindings for explicitly carrying words, eye-lines, hands, color accents, or camera vectors across cut boundaries.
  * Composable kinetic birth and curved-trajectory stack primitives for multi-stage hero arrivals and depth-ordered overlapping card/media stacks pulled along curved paths.
* `[OPEN DESIGN]` Exact JSON field shapes, defaults, and how primitives compose inside `space_templates` and `macros` so payloads remain terse for LLM tool calls.

### 2B. Repo-Level `CRAFT.md` (Anti-Slop Motion & Directing Constitution)

**Soul, Intent & Human Reality**

Even a studio-grade engine produces slop if an agent uses it like a slide generator. All three `cc9ae77` showcases wore the exact same AI "editorial costume" (`Anton` condensed ALL CAPS + `Fraunces` italic + tracked `01 / KICKER`), `Editorial` killed MrBeast's vocal tension with a ClipArt SVG cow and Keynote checklists, and `Montage` stuffed in 1.5 seconds of hairy legs in Crocs just to check off a clip list. Codifying a falsifiable directing constitution in `CRAFT.md` at the repo root anchors both the rebuilt `v0.3` showcases and every `v0.4` Editor/Reverser agent to concrete visual laws instead of vague adjectives.

**Technical Contract**

* `[HARD INVARIANT]` Author `CRAFT.md` at the repository root as the permanent Anti-Slop Motion & Directing Constitution for `v0.3` proofs and `v0.4` agents.
* `[HARD INVARIANT]` Express every rule as a falsifiable visual or temporal law explicitly banning: Slide-Deck Resets, Literal Noun-Illustrating (ClipArt SVGs and SaaS widget spam), Metronome Pacing (uniform `1.0s/1.5s/2.0s` cut grids), Dead-Frame Holds (`>= 500ms` unintentional static frames during kinetic sequences), Global Blur-Wipe Crutches, and Costume Typography (repeating the same font/kicker formula across unrelated films).
* `[HARD INVARIANT]` Define positive directing standards grounded in the `video (2).mp4` vs. `slop_edit1.mp4` / `slop_edit2.mp4` dissection: beat-coupled room reactions, overlapping action (30–40% settle-tail overlap), intentional quiet human holds, visual restraint, and per-project typographic identity.
* `[OPEN DESIGN]` Exact document structure and concise diagnostic checklist format inside `CRAFT.md`.

---

## Tier 3 — Zero-Tax Cache, Streaming Export & Ruthless Deletions

### 3A. Six-Boundary Compiled Cache & Streaming Export Pipeline

**Soul, Intent & Human Reality**

In `cc9ae77`, the GPU rendered Montage at `54.0 fps` and Editorial at `93.3 fps`, yet end-to-end export crawled to `29.4 fps` and `25.0 fps` (Stylized) because of pure control-plane self-sabotage: `src/media/chunks.ts:86-114` serialized full `FrameScene` JSON strings for all 900–1,200 frames before checking the cache (`8.926s` in Stylized alone), `src/media/export.ts:64-79` shipped complete frame JSON per chunk to Chromium, `src/renderer/browser.ts:218-228` buffered every encoded packet in RAM until `Stage.encEnd()`, and `export.ts:312` stacked redundant full-file verification passes on top of double FFmpeg remuxes. Separating cache boundaries, hashing compiled graph slices before serialization, streaming packets straight to disk, and reporting honest wall-clock `end_to_end_fps` eliminates that 45% tax permanently.

**Technical Contract**

* `[HARD INVARIANT]` Separate caching into six clean, independently invalidated boundaries: (1) media fingerprints and decode indexes, (2) range-only matte packets, (3) compiled world graph, (4) compiled 2-second frame-state slices, (5) independent 2-second video chunks, and (6) normalized audio.
* `[HARD INVARIANT]` Compute cache keys from compiled graph slice + source digests + shader/matte revisions + output/color policy *before* building per-frame payloads; eliminate per-frame `FrameScene` JSON serialization in `planSegments()` and per-chunk frame JSON IPC.
* `[HARD INVARIANT]` Stream encoded WebCodecs/FFmpeg packets directly into chunk files as they emit; remove RAM packet accumulation in `Stage.encEnd()`.
* `[HARD INVARIANT]` Eliminate redundant double integrity/verification runs and unnecessary double remux overhead during export while keeping mandatory stream integrity checks intact.
* `[HARD INVARIANT]` Report wall-clock `end_to_end_fps` as the headline speed metric alongside all seven per-stage timings (`compile`, `decode`, `matte`, `gpu`, `encode`, `mux`, `verify`).
* `[OPEN DESIGN]` Chunk mux pipelining, worker concurrency tuning for local GTX 1050 Ti vs. multi-core CPUs, and fast-path audio cache verification reuse.

### 3B. Ruthless Deletions & Concept Unifications

**Soul, Intent & Human Reality**

Keeping dead code and overlapping abstractions around poisons both performance and `v0.4` agent reasoning. Right now `src/tools.ts` exposes legacy `v0.2` `blueprints` alongside `v0.3` `spaces` and `macros`, and `tests/proof-v03-kit.ts` (`L53-116`) silently injects grain, anti-banding, default drift, default zoom, centered text, 218ms slides, and 233ms splices on every shot — acting as an automated slop factory. Deleting dead paths and unifying overlapping concepts makes the engine smaller, faster, and impossible to misuse by accident.

**Technical Contract**

* `[HARD INVARIANT]` Delete from the export pipeline: DOM `NodeScene` export authority, `painted()`, `paintMedia()`, `renderInk()` `toDataURL()` serialization, `OffscreenCanvas.convertToBlob()` video fallback, RGBA8 `gl.capture()` export path, and per-frame `prepareDirect()`.
* `[HARD INVARIANT]` Unify `kinetic.ts`, `moves.ts`, camera motion, and `splice.ts` into the single trajectory evaluator; delete `mirrorCoord()` from `splice-shader.ts`.
* `[HARD INVARIANT]` Retire alpha-only `~512px` `yuv420p` matte videos as the final matte format.
* `[HARD INVARIANT]` Rip all compulsory slop defaults out of `tests/proof-v03-kit.ts` (auto-drift, auto-zoom, per-scene grain, per-scene anti-banding, auto-centered text, default slide, default 233ms splice).
* `[HARD INVARIANT]` Reconcile and remove legacy `v0.2` `blueprints` concept sprawl in `src/tools.ts` so `spaces` and `macros` are the single clean reuse hierarchy.
* `[HARD INVARIANT]` Delete per-frame JSON serialization in `planSegments()`, RAM packet buffering in `Stage.encEnd()`, and duplicate verification passes.
* `[OPEN DESIGN]` Deprecation alias handling (if any tests still call legacy tool names) vs. clean removal with updated test coverage.

---

## Tier 4 — Uncheatable Proof Suite, 4 Showcases & Hardware Scoreboard

### 4A. Four Flagship Showcases + Held-Out Generalization

**Soul, Intent & Human Reality**

Green unit tests prove nothing about whether a human wants to watch the video. Every showcase must prove a genuinely different visual grammar, distinct typographic identity, real emotional pacing, and zero checklist filler — built exclusively through the same public CLI/MCP JSON surface that `v0.4` agents will use. Adding the fourth **Studio / Kinetic** showcase in the lineage of `video (2).mp4` directly tests whether `cue` can finally match human After Effects weight, cyclorama grounding, multi-stage kinetic births, curved trajectory stacking, and overlapping action. Running a declarative `space` against held-out clips from the 23-clip `assets/test-onto/` library plus live `swap_theme` proves the engine generalizes rather than overfitting to three hand-tuned scripts.

**Technical Contract**

* `[HARD INVARIANT]` Build all four showcases and held-out proofs strictly through public `cue` CLI or MCP JSON calls, preserving the full operation trace and final `project.json` for every proof. Zero code path anywhere in `src/` may branch on showcase name or source filename.
* `[HARD INVARIANT]` Ship four distinct, `CRAFT.md`-compliant flagship showcases:
  * **Showcase 1 — Montage (Rebuilt, 9:16, 30s):** Kinetic, asymmetric rhythm with real cross-cut momentum; zero filler clips (no Crocs close-up), zero `mirrorCoord` edge seams, zero smeared-hand monochrome blobs, and its own typographic voice.
  * **Showcase 2 — Editorial (Rebuilt, 9:16, 40–45s):** Preserves real vocal tension on MrBeast's delivery; zero ClipArt SVG cow, zero Keynote checklists or bar charts, zero jarring silent cutaways to unrelated bearded speakers, genuine `quiet` holds, halo-free compositing, and a distinct typographic identity.
  * **Showcase 3 — Stylized (Rebuilt, 16:9, 40s):** Cohesive physical world across cuts; zero Canva book/dice slides, zero disconnected tilted podcast-guy card, genuine recessed-cavity `hinge` depth, and verified live `swap_theme` A/B reskin.
  * **Showcase 4 — Studio / Kinetic (NEW, 9:16, `video (2).mp4` lineage):** One room, one talking-head subject, real radial studio cyclorama lighting and grounded contact shadow, beat-coupled world impulse, multi-stage kinetic hero birth, curved spatial trajectory pulling depth-ordered overlapping cards behind the subject, overlapping action with zero dead frames, and alternating kinetic bursts against unhurried face holds.
* `[HARD INVARIANT]` Reserve a held-out subset of the 23 clips in `assets/test-onto/` and prove a declarative `space` runs end-to-end against held-out footage plus live `swap_theme` with zero manual coordinate edits.
* `[OPEN DESIGN]` Clip selection, pacing arcs, typography pairings, and creative direction for each showcase so long as every `CRAFT.md` law and anti-slop ban holds.

### 4B. Provenance, Hardware Scoreboard & Visual Verification Gates

**Soul, Intent & Human Reality**

A benchmark that hides compile time, skips cold runs, or grades itself on passing unit tests is self-deception. Real sign-off requires reproducible provenance on `main`, repeated cold and warm GTX 1050 Ti wall-clock timings with full 7-stage telemetry, strict bitstream integrity, and naked-pixel inspection at 4× zoom and 10 fps transition strips — followed by blind full-speed human playback right next to `slop_edit1.mp4`, `slop_edit2.mp4`, and `video (2).mp4`.

**Technical Contract**

* `[HARD INVARIANT]` Record full provenance on clean `main`: commit hash, Windows/NVIDIA/GTX 1050 Ti/Chromium/FFmpeg/Node versions, shader revision, and SHA-256 hashes of all 23 source clips in `assets/test-onto/` plus local reference clips.
* `[HARD INVARIANT]` Run **3 cold + 3 warm** full export runs per showcase on the local GTX 1050 Ti laptop. Every showcase must clear **`>= 50 fps` GPU render** AND **`>= 30 fps` wall-clock `end_to_end_fps`**, reporting all seven stage timings (`compile`, `decode`, `matte`, `gpu`, `encode`, `mux`, `verify`).
* `[HARD INVARIANT]` Prove incremental cache precision: a localized 2-second edit mutates only the target chunk plus declared transition handles while all untouched chunks remain byte-identical; zero per-frame PNG files written to disk; zero source-identity drift across projects.
* `[HARD INVARIANT]` Pass full stream integrity on every exported master: full-frame decode, BT.709 container `colr/nclx` vs. H.264/HEVC SPS VUI parity, strictly monotonic PTS/DTS, zero chunk-concat timestamp drift, `-14 LUFS (±1)` and `<= -1 dBTP` loudness, and deterministic checksum parity across identical exports.
* `[HARD INVARIANT]` Execute agent-side visual gates within a bounded inspection budget (`<= 6–8` contact sheets or crops per visual pass): 4× zoom matte edge crops (zero halo or temperature break), 10 fps transition strips (zero `mirrorCoord` tiling, zero blur bleed across hard cuts, zero word shift), and cut-boundary sheets. Reject any showcase exhibiting flat pasted digital stickers or unintentional `>= 1s` dead holds even if every automated test passes.
* `[HARD INVARIANT]` Final v0.3 stamp requires blind full-speed human playback alongside `slop_edit1.mp4`, `slop_edit2.mp4`, and `video (2).mp4` scoring **`>= 8.0–8.5 / 10`** across all four showcases.

---

## Execution Rails & Hard Stop

* **Verify First:** Inspect `src/`, `tests/`, `assets/test-onto/`, and the local reference clips (`assets/refs/v.0.3_first-test/video (2).mp4`, `correct video.mp4`, `assets/statically editing/slop_edit1.mp4`, `slop_edit2.mp4`) directly before trusting any file/line reference or premise. Pause with concise clarifying questions only on genuine contract conflicts; otherwise proceed immediately.
* **Work Single-Agent & In-Place on `main`:** Commit clean, verifiable milestones directly on `main` (e.g., Tier 0+1A substrate/motion -> Tier 1B+1C matte/relight/HarfBuzz -> Tier 2+3 grammar/`CRAFT.md`/cache/streaming/deletions -> Tier 4 showcases/held-out/scoreboard; `[OPEN DESIGN]` on exact commit splits). No PRs, no side branches, no subagents, no mirror worktrees.
* **RSI Visual Escalation Loop:** Profile/build -> render grouped contact sheets, 4× matte crops, and 10 fps transition strips (`<= 6–8` images per pass, never frame-by-frame polling) -> diagnose class-level optical, motion, or pipeline root causes -> fix the underlying law -> re-verify.
* **Hard Stop:** The instant all four rebuilt/new showcases, held-out `space` + `swap_theme` proof, 3-cold/3-warm GTX 1050 Ti hardware bars (`>= 50 fps` GPU, `>= 30 fps` end-to-end), stream integrity gates, and naked-eye visual gates pass and are pushed cleanly to `main`, emit a concise final summary with commit hashes, 7-stage hardware scoreboard, and output paths for blind human playback, then STOP.

---

main-only no-PRs no-branches, GTX-1050-Ti local <=25MB-models zero-cloud-core, 2D/2.5D-deterministic-editor-only no-auto-beat/whisper/STFT/taste-police, no-3D-CAD/mesh, no-AE/Figma-import, no-GUI, no-link_audio, no-impact_recoil-presets, no-fake-YAGNI, no-preset-catalog-bloat, zero-per-frame-PNGs, BT709-VUI-parity, -14LUFS/-1dBTP, public-CLI/MCP-only-proofs, naked-pixels-over-green-tests.