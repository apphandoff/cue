# Goal: build `cue`

## the one sentence
**cue is a video compiler for AI agents and humans: a video is a typed document, an engine compiles it into frames, and the model edits intent, never pixels.** If any part of the build contradicts that sentence, the build is wrong, not the sentence.

## why this exists
Every AI video tool today hands a model a timeline or a code framework (Remotion, After Effects scripting, HTML) and hopes. The result is "professional slop": edits that tie visuals to the script, pass every checklist, and still look like PowerPoint glued onto a video. We know because we built the checklist version (`*-editx` skills) and it passed its own checks while looking dead.

The root cause is that every model makes two kinds of decisions, and nobody has separated them:
1. **What to put** (creative judgment: which sentence earns a visual, which idea, which asset)
2. **How to put it** (craft: easing, depth, light, kerning, timing to the syllable)

Models are getting good at (1). They're structurally bad at (2), because every framework lets them express bad craft. **cue makes bad craft unrepresentable and leaves the model free to be creative.** That's the moat.

## what "done" means for this goal

The goal is reached when **v0.5 passes its blind test** (`mega-spec/11-roadmap-v0.5-to-v2.md` M7):

> 10 raw talking-head clips go in. cue edits them in `@template:arthur` while the user watches live in the chat card. The 10 results are mixed with 10 human arthur-style edits. 5 viewers who edit short-form pick "the human edit". **cue is picked ≥ 40% of the time.**

Everything in v0.5 exists to make that number true. Nothing else in v0.5 is allowed to delay it.

Then v1.0 (`/reverse` + three video types) and the rest of the roadmap follow on the same foundation.

## the architecture in 60 seconds

```
INTERFACE  glass chat over a living sky · live preview cards · edit mode · commit sidebar
AGENTS     user's own plans via ACP (Antigravity/Gemini, Claude Code, Codex) + native loop (DeepSeek)
           every model sees the same 11 verbs through cue's MCP server
HARNESS    style.cue templates · components · storyboard · hybrid canvas (Vello diagram kit +
           rigged generated art) · 3-gate critic · taste layers · /reverse (4 input modes + gap loop)
INDEX      every upload → beat records (~40 tokens per beat): words, stress, breath, free zones,
           editability with reasons, Gemini's eyes as one field
ENGINE     Rust + wgpu: CueDoc (KDL) → incremental compiler → 2.5D lit scene graph → glue shader
           one graph for live preview and deterministic export
```

## the invariants (never trade these away for speed)

1. **One document, one truth.** Preview, export, critic, interface and model all read `scene.kdl`.
2. **One graph, two clocks.** Preview and export run identical logic; only resolution and proxies differ.
3. **Deterministic export.** The same inputs give the same frames. All randomness is seeded from node ids.
4. **The beat is the universal key.** Index, storyboard, document, critic and taste patches are addressed by beat id.
5. **Stable node ids** (`b07.keyword`), so human fixes survive every regeneration.
6. **Slop is a type error.** Linear moves, unlit plates, unshadowed cutouts, unmaterialed art, freehand figures, frozen frames and hex/font names in the wrong place don't compile.
7. **Models never touch coordinates by default.** They storyboard, place components on anchors and tune dials. `canvas` is the only door to raw primitives, and everything it makes becomes a component.
8. **Index once, by content hash.**
9. **Local first.** Only the user's own model calls leave the machine.
10. **Every verb returns something checkable.**

## the anti-goals (if you catch yourself doing one of these, stop)

- writing prose rules to fix a craft problem that an engine primitive, a shader or a type could prevent
- measuring "quality" as distance to reference statistics (cut rate, caption %, palette match)
- giving the model more tools instead of better components
- adding sfx before v1.5 (its event bus hook already exists, leave it empty)
- generating finished frames or any on-screen text with image models
- building `/reverse` before arthur passes the blind test
- building a toy skeleton, a stub, a mock renderer, a happy-path loop or a "minimal for now" module of anything this spec defines. Write the permanent version the first time. `todo!()` doesn't compile in cue (11 §5)
- writing calendar estimates ("day 1", "week one") into any plan. Order work by dependency and prove it by measurement
- making a model draw figures, hands, faces or anatomy in raw SVG or bezier paths. That is `canvas` Half 2's job (05 §4)

## how to read the spec

| read | when |
|---|---|
| `mega-spec/00-index-and-architecture.md` | first, always. The map, invariants, stack and data flow |
| `mega-spec/11-roadmap-v0.5-to-v2.md` | second. The contract-first build phases, their acceptance tests, the `STATE.md` handoff, the milestones and the kill criteria |
| `01` engine core | before touching `cue-core`, `cue-doc`, `cue-media` |
| `02` index | before touching `cue-index` |
| `03` providers + run harness | before touching `cue-agents` |
| `04` templates + taste | before writing `style.cue` or the Resource DB |
| `05` verbs + storyboard + canvas | before writing any MCP tool |
| `06` motion graphics | v1.0 work |
| `07` effects | before writing any effect component |
| `08` /reverse | v1.0 work |
| `09` critic | before calling anything "done" |
| `10` interface + routes | before touching `app/` |

`context/` holds the source material: the 16 interview answers that every decision traces back to, and the review that resolved their tensions. When the spec is silent, the answers decide. When the answers are silent, the invariants decide.

## the decisions already made (don't reopen without the owner)

| decision | where |
|---|---|
| Rust + wgpu engine, not Remotion or any wrapper | 00, 01 |
| scene document in KDL, template header in TOML + a ≤ 250-word markdown body | 01 §2, 04 §2 |
| one template file doing two jobs: engine setup + the instructions injected on clone | 04 §2–3 |
| Resource DB with text + image embeddings, auto-connected by template key | 04 §4 |
| the model's whole surface = 11 verbs | 05 §1 |
| storyboard before building; manual (options UI) and auto modes | 05 §3 |
| Antigravity ACP is a first-class provider: default main model and default eyes, behind a swappable provider adapter | 03 |
| canvas is hybrid: procedural Vello diagram kit + layered generated art with a style-locking material shader and 1-line rig verbs, measured against `bench/canvas-illustrations.mp4` | 01 §6, §8–9, 05 §4 |
| /reverse learns from finished videos, raw/edit pairs, editing tutorials and style breakdown packs, and writes `missing-capabilities.md` | 08 |
| critic = analytic gate + pairwise eyes gate + taste gate; no statistics | 09 |
| taste layer with git-style commit, diff-reviewed merge into the template; patches follow beats through splits, merges and removals | 04 §6, 10 §6 |
| a typed Run FSM, an append-only canonical log separate from the cache-friendly wire projection, non-blocking gates, two-tier compaction, a resumable seq-numbered event stream | 03 §9–14 |
| every product surface is a route with one backend owner: `/`, `/app`, `/space`, `/templates`, `/reverse`, `/effects`, `/resources`, `/settings` | 10 §4 |
| preview frames travel as a hardware-encoded stream into WebCodecs, never as images in JSON | 01 §10, 10 §1.1 |
| sfx deferred to v1.5; audio lanes, ducking and the event bus are in the foundation now | 01 §11 |
| v0.5 = talking-head reels with arthur only; v1.0 = /reverse + 3 video types | 11 |

## how this gets built

No calendar. No "skeleton first". Agentic coders write thousands of lines of production code in hours, so the build is ordered by **dependency**, not by days (`11 §5`). Each phase writes its crates at full strength, to the spec, once. There is no "minimal version for now, expand later": a weak base built while context is fresh never gets properly rebuilt, and v0.5's 55% foundation is already a monster, not an MVP.

**Contract-first.** Phase 1 freezes every contract that crosses a crate or process boundary, at full production strength: the cross-crate traits, the KDL and TOML schemas, the 11 verb contracts, the Run FSM, the IPC event schemas, every error code. Then each phase builds one vertical subsystem against those contracts, in its permanent form, and closes only when its automated acceptance suite passes against real implementations (`cargo xtask accept <phase>`). No `todo!()`, no mock renderers, no stubbed pipelines. Every coding session ends by updating `STATE.md` (`11 §6`), so any agent can pick up cold without drift.

Phase 2 is the real engine core: the complete `cue-doc` IR and compiler, the full motion solver, the 2.5D lit compositor, the material + glue shaders, hardware decode/encode, the preview encoder and the determinism hash test. The first proof is the spine end to end: a raw clip in, a model places a physically composited word behind the speaker through MCP, the user watches it live, and the export renders bit-identically in ≤ 20 s.
