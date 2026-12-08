# 11 · roadmap: v0.5 to v2

Built backwards from the demo. Foundation first: every later release must be "features on the same foundation", never a new one. The foundation is written at full strength the first time: no stubs, no toy skeletons, no "expand later". Work is contract-first and ordered by dependency (§5), closed by automated acceptance tests, handed off through `STATE.md` (§6), never planned by a calendar. Foundation complexity targets (v3.0 = 100): v0.5 = 55, v1.0 = 75, v1.5 = 87, v2.0 = 95.

## 1. v0.5: the holy-shit demo

**The demo:** drop a raw talking-head clip into chat → `@template:arthur` → watch the live card build it → in about 60 seconds, an arthur reel nobody can tell from a pro human edit.

**What v0.5 contains (foundation at 55%):**
- engine: CueDoc + incremental compiler, 2.5D graph, camera rigs, lights + shadows, motion solver (curves, springs, path, wiggle, handoff), Vello + text shaping, the material shader (01 §8.1) + the glue shader, 6 micro-primitives (`tape-label`, `odometer`, `frame-wrap`, `particles-air`, `graph-line`, `type-cursor`), the 7-primitive diagram kit and the vector props under it (01 §9.2–9.3), the `part` node + all 5 rig verbs (01 §6), preview = export, hardware encode, audio lanes + ducking + event bus
- index: stages 1–8 (with the eyes layer), beat records, free zones, editability
- providers: Antigravity (main + eyes) via ACP, plus Claude Code via ACP (proves the adapter is real), MCP server with all 11 verbs, and the full run harness: Run FSM, canonical log + wire projection, tool executor, gates, compaction, event stream (03 §9–14)
- harness: `style.cue` format (with `[materials]`) + linter, Resource DB, clone, storyboard, place/tune, taste layer + commit (merge waits for v1.0), and canvas at full strength (05 §4): both halves, every op, part sets from `parts` and `trace` (arthur's illustrations are traced, rigged parts). Only `art`'s image generator waits for v1.0
- effects: the 8 arthur needs (`keyword-caption`, `line-caption`, `behind-word`, `split-depth-title`, `painting-cutaway`, `counter-geometry`, `step-sequence`, `illustration-arthur`)
- critic: gate 1 complete, gate 2 pairwise, gate 3
- UI: every route in 10 §4 except `/reverse` (v1.0), first run, the preview transport, streaming chat, live card, expand, download, workspace, edit mode (select/move/retime/text/swap), commit sidebar, gates, indexing pill, Developer Mode
- one template: `@template:arthur`, hand-built from the reference videos (not via /reverse)

**Not in v0.5:** /reverse, motion graphics, image generation, other templates, merge-to-template, Codex/DeepSeek, macOS builds.

### milestones

| # | milestone | done when (measurable) |
|---|---|---|
| M0 | **doc + compiler core** | the full closed node-kind set (01 §2) parses, validates (every slop type error) and compiles to frames; a diff re-renders only touched tiles; determinism test (render twice, hash equal) passes |
| M1 | **index v1** | a 60 s clip indexes in ≤ 50 s on the target laptop; beat records match hand-labelled beats on 10 clips (boundary error ≤ 1 word); syllable stress within ±2 frames of hand labels on 200 samples |
| M2 | **craft core** | text behind a moving person holds edges with no flicker on 10 clips; a prop under a cone light with a contact shadow reads "seated" to 3 of 3 human viewers; the glue shader on/off A/B is preferred "on" by viewers ≥ 80% |
| M3 | **verbs + agents** | Antigravity and Claude Code both complete clone → storyboard → place → render on the same clip through MCP, with the live event stream in the UI |
| M4 | **arthur** | `style.cue` + resources + 8 effects; the model builds a full reel with zero compile errors |
| M5 | **critic** | gate 1 catches 100% of seeded defects in a 40-defect test doc (collisions, dead frames, offbeat hits, contrast, safe area); gate 2 flags ≥ 4 of 5 deliberately lazy beats |
| M6 | **interface** | live card + expand + edit + commit work end to end; preview ≥ 30 fps at 1080×1920 on the target laptop |
| M7 | **the blind test** | 10 raw clips → cue arthur reels; mixed with 10 human arthur-style edits; 5 viewers who edit short-form; **cue is picked as "the human edit" ≥ 40% of the time** (50% = indistinguishable) |

### kill criteria (stop and rethink, don't push through)

| signal | what it means | what to do |
|---|---|---|
| M1: stress timing error > 3 frames after alignment | the phoneme aligner isn't good enough on real reel audio | swap aligner class before building anything that snaps to syllables |
| M2: matte flicker visible on > 2 of 10 clips | "behind the person" can't be the signature move | stop and invest in temporal matting before M4 |
| P1: a later phase needs a contract change more than twice | the contract was guessed, not designed | stop, amend it once properly (§5 amendments), re-run every affected acceptance suite |
| M3: an agent needs > 25 verb calls to place 10 beats | the verbs are too low-level | merge verbs or add batch forms of `place` before M4 |
| P5: a benchmark moment needs > 8 canvas calls | the primitive's dials are wrong, not the model | fix the primitive or add the missing vector prop (01 §9.3). Never add prompt rules |
| M5: gate 2 verdicts flip on the same input > 20% of the time | the eyes are noise | pin a lower temperature + use majority-of-3 for gate 2, or demote gate 2 to advisory |
| M7: cue picked < 15% | this is a creativity problem or an engineering problem (Q4) | diagnose on the 10 clips: if the storyboards are bad, it's judgment (template body, storyboard step); if the storyboards are good and the frames are bad, it's the engine. Fix that layer only |

## 2. v1.0: everything prebuilt

- **/reverse** (08) and its routes (`/reverse`, `/reverse/:session`, 10 §4), all four input modes (finished videos, raw/edit pairs + showcases, editing tutorials, style breakdown packs), the reconstruction proof, and the `missing-capabilities.md` gap loop feeding engine work
- **canvas `art` op:** layered generated art decomposed into rigged parts, through the image provider adapter (06 §5)
- **video type 1:** reel editing from raw clips in `arthur`, `andrew`, `kallaway`, `minimal`, `joseph`, all 5 built by /reverse from reference videos (arthur rebuilt by /reverse too, then compared to the hand-built one as /reverse's own test)
- **video type 2:** motion graphics from audio (06): the archetype library, Hero Lock, layered asset generation, the Asset Gate, the image provider adapter
- **video type 3:** caption and effect editing on any raw video: the full 16-effect library (07 §6) with drag-and-drop (no sfx until v1.5)
- merge-to-template with diff review
- providers: Codex via ACP, DeepSeek via the native loop
- macOS build

**v1.0 launch demo:** drop 6 videos of a creator into /reverse → an hour later cue edits your clip in their style.

**Gate to ship v1.0:** /reverse templates pass the reconstruction gate (08 §8) on ≥ 80% of archetypes for 4 of the 5 styles, and the M7 blind test is repeated per style at ≥ 40%. Tutorial mode: 3 of 5 held-out AE/Premiere tutorials rebuild their taught result as native components that the eyes can't tell from the tutorial's final render above 70% confidence, and every technique that couldn't is in `missing-capabilities.md`. Breakdown-pack mode: one public pack compiles to a template that passes the reconstruction gate against the pack's own reference clips. Canvas Half 2: the benchmark's art moments (0:00–0:02, 0:07–0:09, 0:22–0:27, 0:28) rebuilt with `art` + rig verbs in ≤ 8 calls each, and the eyes can't pick the original above 70% confidence.

## 3. v1.5

- **sound design** (deferred to v1.5 by design): sfx kits subscribe to the event bus (01 §11). The user leads the design.
- **product launch videos:** storyboard images from the user + a raw clip → `ask`-driven choices (transitions, pacing) → full build. Not a template; a guided flow on the MG + effects stack.
- **landscape (16:9) templates** for long-form, built by /reverse
- more effects and archetypes

## 4. v2.0

- **`@plugins`:** user-made components, effects, looks, curves and archetypes, packaged as signed folders (manifest + KDL + optional WGSL), validated by the same compiler and the same gate-1 checks before they can be installed.
- plugin sharing between users

## 5. build phases (contract-first, dependency-ordered, full strength)

No days, no weeks. Phase 1 freezes every contract that crosses a crate or process boundary. Every later phase builds a vertical subsystem against those frozen contracts, in its permanent form, and closes only when its automated acceptance suite passes against **real** implementations of everything it depends on. Independent phases run in parallel threads or coding agents, split by crate, so no two of them own the same contract.

### build rules (CI-enforced)

- `todo!()`, `unimplemented!()` and `panic!("not implemented")` are denied by clippy in every crate (`#![deny(clippy::todo, clippy::unimplemented)]`). An empty function body that returns a default to make a test pass is a review reject.
- **No mock renderers, no stubbed pipelines, no fake engines in acceptance tests.** An acceptance test runs the real crates it depends on, on the real GPU runner (a self-hosted Windows RTX-3060-class laptop for every test that renders, encodes or runs ONNX).
- **External providers:** each phase that talks to a model closes with one **live** acceptance run against the real provider. That run is recorded as a signed transcript, and CI replays the recording for regression. A recording of a real run is a fixture, not a mock; a hand-written fake response is a mock and is forbidden.
- A phase can **start** when its contracts are frozen. It can **close** only when `cargo xtask accept <phase>` is green in CI and the result is written into `STATE.md`.

| phase | builds (complete, to spec) | depends on | acceptance (`cargo xtask accept …`, all automated) |
|---|---|---|---|
| **P1 contracts** | `cue-contracts`: every cross-crate trait (`Compiler`, `Renderer`, `PreviewSink`, `MediaDecoder`, `MediaEncoder`, `IndexStage`, `EyesProvider`, `ImageGenProvider`, `MainProvider`, `ResourceStore`, `TasteStore`, `CriticGate`) with full signatures and error enums; the KDL schemas (`scene.kdl`, `storyboard.kdl`, components, `parts.kdl`, taste patches, `technique`) and TOML schemas (`style.cue` header, provider manifests, `models.lock.toml`) with real parsers and validators; the 11 verb contracts (args, `VerbResult`, every error code); the Run FSM types and transition table; the canonical-log event kinds; the `CueEvent` IPC stream and every Tauri command; compile-error, warning and finding code catalogs. Generated outputs committed under `contracts/`: JSON Schemas, TS bindings (specta), golden fixtures | nothing | `p1`: every golden KDL/TOML document parses and validates, every golden invalid document fails with its exact error code; the Run FSM property test (random event sequences never reach an illegal state, and abort from any state settles); generated schemas and TS bindings match the committed ones (`contracts --check`); TS bindings type-check |
| **P2 engine core** | `cue-doc`: the full KDL grammar, the closed node-kind set, typed IR, every slop error, the salsa-style incremental compiler. `cue-core`: 2.5D graph, camera rigs, lights + cast shadows, the motion solver (curves, springs, path, wiggle, tracks, handoff, motion blur, rig verbs), Vello + rustybuzz/swash text with font fallback, the material and glue shaders, the tile cache, `GpuPool` and the pressure ladder, matte compositing. `cue-media`: FFmpeg 7 hardware decode/encode, proxies, closed-GOP export, the preview encoder. Audio lanes, ducking, limiter, event bus | P1 | `p2`: M0; a 60 s export in ≤ 20 s; two renders hash identical; every seeded slop document is rejected with its code; diff → re-rendered pixels ≤ 50 ms compile on the runner; the 10-minute GPU budget soak (01 §13); font fallback goldens (mixed scripts, emoji, a missing role font) render with no `.notdef` |
| **P3 index** | `cue-index` + `cue-indexd`: stages 1–8, the stable matte, beat records, free zones, editability, the eyes layer, the content-hash cache, background jobs with progress events, model downloads and verification (00) | P1, P2 (`cue-media`) | `p3`: M1; matte flicker score ≤ 0.04 on 10 clips; offline first run defers stage 6 and completes it after the model lands; a killed `cue-indexd` resumes from its last stage |
| **P4 craft kit** | matte `side="behind"`, the 6 micro-primitives, the 7 diagram-kit primitives, part sets + rig verbs, material presets (riso, halftone, stipple, chalk, flat) | P2, P3 (matte) | `p4`: M2; each kit primitive renders its benchmark moment (05 §4) from hand-written KDL with zero warnings |
| **P5 agents + harness** | `cue-agents`: the ACP host (Antigravity, Claude Code), the native loop, the MCP server with all 11 verbs, the Run FSM, canonical log, wire projection, tool executor with spill, gates, two-tier compaction, the event stream. `cue-harness` + `cue-res`: `style.cue` + linter, Resource DB, clone, storyboard, canvas (both halves, `parts` + `trace`), taste layer + commit + beat lineage | P1, P2, P3 | `p5`: M3; the 7 Half-1 benchmark moments rebuilt by a model in ≤ 8 canvas calls each, eyes can't pick the original above 70%; abort at 100 random points in a live build always settles in ≤ 2 s with a valid next request; a 3-hour build stays inside the context window with cache hits on ≥ 80% of prefix tokens; a gate left open across an app restart resumes the run; split, merge and remove re-cuts retarget or orphan patches exactly as 04 §6 says |
| **P6 arthur + critic** | `@template:arthur`, the 8 effects, gates 1–3 | P4, P5 | `p6`: M4, M5 |
| **P7 interface** | `app/`: every route in 10 §4 except `/reverse` (v1.0), the shell and chrome, first run, streaming chat, live cards, preview transport (stream, still, raw), expand, workspace, edit mode, commit sidebar, gates, indexing pill, Developer Mode | P1 (IPC contracts); P2 preview path and P5 events for acceptance (the shell can be built alongside P2) | `p7`: M6; Playwright-driven route suite on the real app (every route renders from a real backend snapshot, reload mid-stream resumes with no lost or duplicated deltas); preview ≥ 30 fps at 1080×1920 and ≤ 80 ms diff-to-pixels measured end to end |
| **P8 proof** | the blind test | P6, P7 | `p8`: M7 |

The first end-to-end proof, reached as soon as P2, P3's matte and P5's `place`/`render` are in: a raw clip goes in, a model places a physically composited word behind the speaker through MCP, the user watches it happen live, and the export renders bit-identically in ≤ 20 s. That is the spine, already in its permanent form.

### contract amendments

Frozen means frozen, not unchangeable. A contract changes only by **amendment**, in one change set: bump the `cue-contracts` version, regenerate `contracts/`, update the golden fixtures, update every dependent crate, re-run the acceptance suite of every affected phase, and record the amendment in `contracts/CHANGELOG.md` and `STATE.md`. CI fails any change that edits a crate's use of a contract without the matching amendment. No silent drift, no "temporary" parallel types.

## 6. `STATE.md`: the handoff contract

Every coding session (human, thread or agent) starts by reading `STATE.md` and the spec file that owns its phase, and ends by updating `STATE.md`. CI rejects a change to `crates/`, `app/` or `contracts/` that doesn't also update it. A session that picks up cold needs nothing else.

```markdown
# STATE
updated: 2027-01-14T18:02Z · by: <session or agent> · commit: <sha>

## phase board
| phase | status (not started · building · accepting · closed) | owner | acceptance | last result |
| P2 | accepting | thread "engine core" | cargo xtask accept p2 | 41/43 pass · 2 fail (see below) |

## frozen contracts
| contract | version | schema hash |
| verbs | 1.2.0 | 9f3c… |

## crates
| crate | state | test command → result |
| cue-doc | complete to 01 §2 | cargo test -p cue-doc → 312 pass |

## failing right now
- `cargo xtask accept p2 -- determinism::two_renders` → frame 412 differs; cause: unseeded grain in the halation pass (01 §8.2)

## decisions this session
- … (each with the spec section it follows or the amendment it made)

## open questions for the owner
- …

## next entry point
`crates/cue-core/src/shaders/glue.rs`, make `determinism::two_renders` pass; spec 01 §8.2.
```

Rules: `failing right now` lists exact commands and first failing tests, never "some tests fail". `closed` needs the acceptance output in CI, never a claim. `next entry point` names one file, one test and one spec section.
