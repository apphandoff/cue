# CLAUDE.md — `cue` Engineering Contract

`cue` is a sovereign, AI-native video compiler: a video is a typed document (`scene.kdl`), a Rust + `wgpu` engine compiles it deterministically into frames, and models edit intent through 11 MCP verbs, never raw pixels or coordinates. **Slop is a compile error, not a prose rule.**

## 1. Source of Truth (Read Order)

1. `STATE.md` — current build status, frozen contracts, last passing acceptance suites, exact next entry point.
2. `Goal.md` — north star, v0.5 blind-test bar (≥ 40% picked as human edit), anti-goals.
3. `mega-spec/00-index-and-architecture.md` & `mega-spec/11-roadmap-v0.5-to-v2.md` — system map, 10 invariants, contract-first phases (`P1`–`P5+`), kill criteria.
4. Read the exact subsystem spec (`mega-spec/01`–`10`) in full before touching its crate. When a spec is silent, `context/interview-answers.md` decides; when that is silent, the 10 invariants decide.

## 2. Layer Architecture (Strict Downward Dependency Only)

`INTERFACE (app/) -> AGENTS (cue-agents) -> HARNESS (cue-harness, cue-res, cue-reverse) -> INDEX (cue-index) -> ENGINE (cue-doc, cue-core, cue-media)` Shared cross-crate traits, schemas, verb contracts, Run FSM types, and IPC events live in `crates/cue-contracts/` (generated schemas + TS bindings committed under `contracts/`).

* A layer may call down, never up.
* `cue-core` knows nothing about models, templates, or taste.
* Agents touch `cue` only through the 11 MCP verbs.

## 3. Non-Negotiable Invariants (Break One = P0 Bug)

 1. **One document, one truth** (`scene.kdl`, KDL v2). Preview, export, critic, UI, and model all read it.
 2. **One graph, two clocks.** Live preview and deterministic export run identical compiled graph logic (only resolution/proxies differ).
 3. **Deterministic export.** Identical inputs produce identical frames; all randomness seeds from `hash(node_id, param)`.
 4. **The beat (`b07`) is the universal key** across index, storyboard, document, critic, and taste patches.
 5. **Stable node IDs** (`<beat>.<role>[.<n>]`, e.g. `b07.keyword`) so human taste patches survive regenerations.
 6. **Slop is unrepresentable.** Linear easing on visible moves, unlit plates, unshadowed cutouts, frozen holds without ambient drift, and raw coordinates outside `canvas` are compile errors.
 7. **Tiny model surface over a monster engine.** 11 MCP verbs; `canvas` is the sole escape hatch to raw primitives and compiles into reusable declarative components.
 8. **Index once by content hash** (background auto-index -> progress pill -> green tick).
 9. **Local first.** Only the user's own provider calls (ACP sign-in or API key via swappable adapter) leave the machine.
10. **Every verb returns checkable output** (applied diff + cheap verification payload).

## 4. Build Laws (CI-Enforced, Zero Hollow Beams)

* **Full-strength foundation from commit 1.** Never write toy skeletons, "minimal for now, expand later" stubs, or calendar estimates.
* **Zero stubs:** `#![deny(clippy::todo, clippy::unimplemented)]` in every crate. Never write `todo!()`, `unimplemented!()`, `panic!("not implemented")`, or dummy default returns to fake green tests.
* **Real acceptance tests only:** No mock renderers, no stubbed pipelines, no hand-written fake provider responses. Every phase closes only when `cargo xtask accept <phase>` passes against real crate implementations.
* **Contract discipline:** Freeze `cue-contracts` in `P1`. Never silently drift a cross-crate trait or schema; if a contract must change, amend it cleanly once, regenerate `contracts/` (`contracts --check`), and re-run every affected acceptance suite.
* **Verify reality first:** Never blindly obey a guess or patch symptoms. Inspect real compiler output, rendered frames, or failing invariants before fixing.

## 5. Production Harness & Engine Rules

* **Run FSM (`cue-agents`):** Always maintain explicit typed Run FSM states, clean mid-stream abort + orphan `tool_use` history repair, strict separation between append-only canonical session log and KV-cache-preserving LLM wire projection, head/tail tool output truncation with `.cue/spill/` disk spillover, non-blocking approval gates, two-tier context compaction, and resumable sequenced `CueEvent` IPC with `rAF` coalescing.
* **Canvas (`05` + `01`):** Hybrid only — Vello procedural diagram primitives (Half 1) + layered art with `wgpu` material shader (duotone remap, risograph/stipple grain, `boil`) and 1-line rigged part verbs (Half 2). Never raw SVG anatomy.
* **Critic (`09`):** Analytic Gate 1 (document IR) + Pairwise Real-Eyes Gate 2 + Taste Gate 3. **Zero statistical distance-to-reference checks.**
* **SFX:** Content/placement deferred to v1.5; keep Rust audio mixer, ducking, clipping check, and engine event bus wired in the foundation now.
* **No image-gen'd text or flat full-frame slides** (v1.0 MG uses layered transparent cutouts + locked `[art]` wrapper + Asset Gate).
* **No `/reverse` before `@template:arthur` passes the v0.5 blind test.**

## 6. Commands & Session Handoff

* Verify contracts & schemas: `cargo xtask accept p1` and `cargo xtask contracts --check`
* Verify phase acceptance: `cargo xtask accept <p1|p2|p3|p4|p5|...>`
* Standard checks: `cargo test --workspace` and `cargo clippy --workspace --all-targets`
* **Before ending any session:** ensure the workspace compiles cleanly, run the relevant `cargo xtask accept <phase>` and tests, make a clean git commit, and update `STATE.md` (completed crates, frozen contracts, exact commands + pass/fail status, next exact entry point, and any real blockers).