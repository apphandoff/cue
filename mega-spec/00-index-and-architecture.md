# 00 · index and architecture

cue is a video compiler. A video is a typed document, the engine compiles that document into frames, and models and humans edit the document, never the pixels. Everything else in this spec follows from that sentence.

## file map

| file | owns |
|---|---|
| 00-index-and-architecture | system map, invariants, stack, data flow |
| 01-engine-core | `cue-core`: scene graph, 2.5D camera, light, motion physics + rig verbs, transitions, material + glue shaders, micro-primitives + diagram kit, preview = export, preview transport, GPU budget, font fallback, matte compositing |
| 02-video-and-audio-index | `cue-index` + `cue-indexd`: background indexing, beat records, emphasis, editability, stable matte and free zones, Gemini eyes layer |
| 03-providers-acp-mcp | `cue-agents`: ACP host, MCP tool server, provider adapters, the Run FSM, canonical log + wire projection, tool executor, approval gates, compaction, the event stream |
| 04-templates-resources-and-taste-layers | `style.cue` format, `/resources` + Resource DB, tool surface per space, taste layer, beat-lineage rules for patches, merge |
| 05-model-verb-storyboard-and-canvas | the 11 verbs, the Visual Director Storyboard, hybrid canvas (diagram kit + rigged generated art), the canvas benchmark, manual and auto modes |
| 06-motion-graphics-and-asset-pipeline | audio-driven motion graphics, Hero Lock, archetypes, layered asset generation, type-as-prop |
| 07-effects-system | `@effects`: anchors, the four-control panel, headlock, matte depth, body-anchored layouts |
| 08-reverse-agent | `/reverse`: finished videos, pairs, editing tutorials and breakdown packs → one dense `@template` + `missing-capabilities.md` |
| 09-critic-and-done-gate | three-gate done: analytic, eyes, taste |
| 10-interface-and-live-experience | every route and surface, state ownership, preview transport (UI side), streaming chat, live cards, edit mode, commit sidebar, first run, Developer Mode |
| 11-roadmap-v0.5-to-v2 | contract-first build phases, acceptance tests, the `STATE.md` handoff, milestones, kill criteria |

## the five layers

```
┌──────────────────────────────────────────────────────────────────────┐
│ 5 INTERFACE   Tauri webview · React · Cloudscape sky · live cards    │
├──────────────────────────────────────────────────────────────────────┤
│ 4 AGENTS      ACP host (agy, codex, claude) · native loop (DeepSeek) │
│               all models reach cue only through the MCP tool server  │
├──────────────────────────────────────────────────────────────────────┤
│ 3 HARNESS     templates · components · storyboard · canvas · critic  │
│               taste layers · Resource DB · /reverse                  │
├──────────────────────────────────────────────────────────────────────┤
│ 2 INDEX       beat records · word/phoneme grid · matte · depth ·     │
│               free zones · emphasis · editability · eyes layer       │
├──────────────────────────────────────────────────────────────────────┤
│ 1 ENGINE      CueDoc compiler · wgpu 2.5D compositor · Vello vector  │
│               · text shaping · motion solver · decode/encode · audio │
└──────────────────────────────────────────────────────────────────────┘
```

A layer may call down, never up. The engine knows nothing about models, templates or taste. The index knows nothing about styles. Agents can't touch the engine except through verbs.

## core invariants (break one and it's a bug, not a design choice)

1. **One document, one truth.** The scene lives in a CueDoc (`scene.kdl`). Preview, export, the critic, the interface and the model all read the same document. Nothing renders that isn't in it.
2. **One graph, two clocks.** Live preview and final export run the same compiled graph. Preview may use proxy media and a lower resolution, never different logic. If preview and export disagree on any pixel beyond resolution and proxy scaling, that's a P0 bug.
3. **Deterministic export.** The same CueDoc + the same assets + the same engine version give bit-identical frames on the same GPU vendor, and perceptually identical frames across vendors (ΔE < 1 everywhere). No wall-clock time, no unseeded randomness: every `wiggle`, grain field and particle seeds from `hash(node_id, param)`.
4. **The beat is the universal key.** Index records, storyboard lines, document groups, critic findings and taste patches are all addressed by beat id (`b07`). Nothing in cue uses a raw timestamp as an identity.
5. **Stable node ids.** Every node id is `<beat>.<role>[.<n>]` (e.g. `b07.keyword`, `b07.card.2`). Regenerating a beat reuses its ids, so taste patches re-apply automatically.
6. **Slop is unrepresentable.** The document schema can't express linear easing on a visible move, text without a font role, a cutout without a contact shadow, generated art without the template's material, a freehand figure drawn in paths, a 2D layer without a depth, or a static hold without ambient drift. These aren't rules the model must follow. They're types the compiler enforces.
7. **Models never write pixels or coordinates by default.** They write intent (storyboard), place components on anchors, and tune dials. Raw coordinates exist only through the explicit `canvas` verb.
8. **The index is computed once and cached by content hash.** Re-opening a project never re-indexes. Editing never re-indexes source media. Renders are indexed only for the critic.
9. **Local first.** Engine, index, Resource DB, documents and renders live on the user's machine. The only things that leave it are model calls the user's own provider accounts make.
10. **Every verb returns something the model can check.** No fire-and-forget. Each verb returns the diff it applied plus a cheap verification payload (a frame URI, a collision report, a beat summary).

## sovereign stack decisions

| concern | choice | why it wins |
|---|---|---|
| app shell | **Tauri v2** (Rust backend, system webview) | the engine is in-process Rust; no Electron tax; React UI and `Cloudscape.tsx` drop straight in |
| GPU | **wgpu** (D3D12 on Windows, Metal, Vulkan) | one API across every platform, compute + render, WGSL shaders |
| 2D vector | **Vello** (GPU compute vector renderer on wgpu) | paths, strokes, gradients and glyphs at 60fps with analytic anti-aliasing; graphs and canvas art look printed, not CSS |
| text | **rustybuzz** shaping + **swash** outlines → Vello glyph runs | full OpenType: kerning, ligatures, `ss01`-style alternates, optical sizes, variable axes. Typography is a pillar, not a detail |
| scene document | **KDL v2** | a tree language, human-readable, comment-friendly, line-diffable. JSON is noise, YAML is ambiguous, a custom DSL is a tax |
| template header | **TOML** | flat config the user already reads; validated against a schema |
| decode / encode | **FFmpeg 7** via `ffmpeg-next`, hardware paths D3D11VA/NVDEC/VideoToolbox in, NVENC/QSV/AMF/VideoToolbox out, zero-copy into wgpu textures where the platform allows | every codec in the world, hardware speed |
| audio | own mixer in Rust (f32, 48kHz, sample-accurate), `cpal` for playback | the timeline is sample-accurate, not frame-accurate |
| ML inference | **ONNX Runtime** with DirectML (Windows), CoreML (macOS), CUDA where present | one runtime for matte, depth, pose, ASR alignment and embeddings, all local |
| storage | **SQLite** (index, Resource DB, project state) + `sqlite-vec` for vectors + content-addressed blob store | one file per project, zero servers, instant open |
| agent protocols | **ACP** host for subscription agents, **MCP** server for cue's tools | the agent brings its own loop and login; cue is the world it acts in |
| preview transport | hardware-encoded low-latency stream → Tauri binary `ipc::Channel` → WebCodecs `VideoDecoder` → WebGL2; lossless stills through WebView2 shared buffers | 30–60 fps into a webview with no JSON, no base64, no PNGs (01 §10, 10 §1.1) |
| UI | React + TypeScript, TanStack Router, Zustand per route, types generated from Rust (specta) | one typed contract from the engine to the pixel |

## repo shape

```
cue/
  STATE.md          the handoff contract, updated at the end of every coding session (11 §6)
  models.lock.toml  every local model: version, URLs, sha256, size, license (below)
  contracts/        generated JSON Schemas, KDL/TOML schemas, TS bindings, golden fixtures (frozen in Phase 1)
  xtask/            `cargo xtask contracts --check`, `cargo xtask accept <phase>`
  crates/
    cue-contracts/  every cross-crate trait and type, verb contracts, Run FSM, IPC events, error codes
    cue-doc/        KDL schema, parser, typed IR, validator, differ, patcher
    cue-core/       compiler, scene graph, motion solver, wgpu compositor, Vello bridge
    cue-media/      decode, proxies, encode, audio mixer
    cue-index/      indexing stages, beat builder, models (ONNX), eyes layer client; the `cue-indexd` worker binary
    cue-harness/    templates, components, storyboard, canvas, critic, taste layers
    cue-res/        Resource DB, embeddings, asset registry, generation gate
    cue-agents/     ACP host, MCP server, native loop, provider adapters
    cue-reverse/    /reverse pipeline
  app/              Tauri shell + React UI (Cloudscape sky, chat, live cards, edit mode)
  library/          built-in components, curves, in/out presets, archetypes, fonts
  templates/        @template:arthur … (each one folder: style.cue + resources/)
  bench/            canvas-illustrations.mp4 (the canvas benchmark, 05 §4), the 40-defect critic doc, the blind-test clips
```

## data flow, end to end

```
upload (chat or space)
   │
   ▼
cue-index ──► beat records (index.sqlite) ──► progress pill → green tick
   │                                    ▲
   │ eyes layer (Gemini) ───────────────┘ (merged into the same records)
   ▼
clone @template:arthur ──► space/ (style.cue, resources key, tool surface)
   │                         └─► instruction body injected into model context
   ▼
model: storyboard(beats → archetypes)      ◄── manual mode: options UI to the user
   │
   ▼
model: place / tune / canvas  ──► CueDoc diffs ──► incremental compile
   │                                                   │
   │                                     live preview ◄┘ (chat card, 30–60fps)
   ▼
render(draft) ──► critic gate 1 (analytic, from the document)
              ──► critic gate 2 (eyes, pairwise vs reference, flagged beats)
              ──► critic gate 3 (taste layer)
   │   fail → findings by beat → surgical fixes (max 3 rounds)
   ▼
export (deterministic) ──► card: expand · download
   │
   ▼
human edit mode ──► change list ──► commit ──► taste layer ──► merge (diff review) ──► style.cue
```

## space anatomy

The index lives outside spaces, in `~/.cue/index/<media-hash>/index.sqlite`, shared by every space that uses the media (02 §9).

A space is a folder. Nothing hidden from the engine, everything hidden from the chat UI except what the UI chooses to show.

```
spaces/<space-id>/
  space.toml            name, template ref + version, resources key, mode (manual|auto)
  style.cue             cloned from the template (frozen copy, version-pinned)
  scene.kdl             the CueDoc
  storyboard.kdl        beats → intent
  taste/
    pending.kdl         uncommitted human edits
    layer.kdl           committed taste patches (git-style log in layer.log)
  media/                user uploads (content-addressed links into the blob store)
  .cue/
    space.sqlite        the canonical log (append-only events), runs, gates, beat lineage (03 §10–11, 04 §6)
    cache/              compiled graph, frame tiles, proxies (hidden)
    spill/              full outputs of truncated verb results (03 §12)
    feed.jsonl          derived export of the log for Developer Mode and bug reports
    history/            document snapshots per verb (undo, branches)
```

## local models and binaries

cue is local first, so its own binaries and models have a lifecycle as strict as the engine's.

- **Bundled, never downloaded at runtime:** FFmpeg 7 as LGPL shared libraries (no GPL or nonfree components; NVENC, AMF and QSV through their LGPL-compatible headers), ONNX Runtime with DirectML (and CoreML on macOS). The installer is signed and carries a manifest of their sha256 hashes, verified at every start. A mismatch refuses to start with a repair action.
- **Downloaded on first run:** the ONNX models, pinned in `models.lock.toml`:

```toml
[[model]]
id       = "matte-rvm"
version  = "1.0.3"
stage    = "index.6"
required = true
bytes    = 15_200_000
sha256   = "…"
urls     = ["https://…/rvm_mobilenetv3_fp16.onnx", "https://mirror…/…"]
license  = "GPL-3.0"            # shown in /settings → Storage; any license that can't ship is swapped before release
```

Required: ASR, the forced aligner, the breath classifier, optical flow, matting, depth, face/hand/pose landmarks, background removal, OCR, text and image embeddings, part segmentation. Optional: source separation, upscaling, local image generation.
- **How a download works:** background, 2 at a time, HTTP range requests that resume after a drop, the system proxy honoured, the mirror tried on failure. The sha256 is computed while streaming; the file is written to a temp name and atomically renamed into `~/.cue/models/<sha256>/`. Content-addressed, so a model is never overwritten in place. A hash mismatch deletes the temp file and retries from the mirror.
- **Verification:** size and mtime at every start, the full hash on first load after an install or update. A corrupted file is quarantined and re-downloaded.
- **Offline:** a stage whose model is missing is `deferred` (02 §2), never failed; everything that doesn't need it runs. The first-run sheet and the pill say what's waiting (10 §9–10).
- **Updates:** an app update carries a new `models.lock.toml`; changed models download in the background and the old version stays in use until the new one is verified. Unused versions are collected after 30 days.

## how the five problems of AI editing die here

| failure in every AI editor today | what kills it in cue |
|---|---|
| model writes layout code → PowerPoint slop | invariant 6 + 7: types forbid slop, verbs hide coordinates |
| model can't see the video | beat records: one compact text record per beat, pixels on demand only |
| motion is linear and dead | the motion solver only accepts named curves and springs; ambient drift is mandatory |
| decoration not tied to meaning | every placed component cites its beat; storyboard intent is part of the document |
| "passes every check, still slop" | the critic checks the document analytically and asks the eyes comparative questions, never stats |
