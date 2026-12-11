# contracts changelog

Frozen means frozen, not unchangeable (11 §5). Every change to a contract is an amendment in one
change set: bump `cue-contracts`'s version, regenerate this folder (`cargo xtask contracts`),
update the golden fixtures, update every dependent crate, re-run every affected acceptance suite,
and record it here and in `STATE.md`.

## 1.12.0 — orbit lean

- Text glyph paths gain `lean=` (degrees, 2..=60, default 17.5): how far above an `orbit` ring's
  plane it is seen. A low lean flattens the ring so a halo fits the thin band of headroom above
  a tall head instead of crossing the eyes or leaving the frame. Other paths ignore it.
- Regenerated node schema plus TypeScript bindings.

## 1.11.0 — moving captions

- Node styling gains `blend=` (normal, add, screen, multiply, overlay), track mattes
  (`matte-of=` a node id with `matte=` alpha, luma or alpha-inv; the source node draws only into
  its matte), `bloom-tint=` (palette token for a glowing node's bloom), `tracking=` (em,
  -0.08..=0.4, sets a single-line run) and a soft drop shadow (`shadow-blur=`, `shadow-alpha=`).
- `TransitionKind` adds `zoom-blur` and `bloom-flash` (whip already existed).
- The style header's `[optics]` accepts `bloom` and `bloom_threshold` for the HDR bloom pyramid.
- The library curves list adds `expo-out` and `expo-in-out`.
- `camera` gains `ramp=` (1..=16, peak source speed into the cut) and `ramp-len=` (seconds,
  default 0.35): a source speed-ramp with an expo ease-in, frame-blended while fast.
- Regenerated node, style-header and transition schemas plus TypeScript bindings.

## 1.10.0 — cinema layers

- Component manifests can declare `renderer="web" entry="scene.html"`. The optional
  `ComponentDoc.web` field carries the entry point and the split-depth flag. The
  KDL shorthand `sides "sandwich"` enables both depth passes.
- The style header accepts optional `[optics].light_wrap` in the range 0 to 1.
  An absent value uses the compositor default.
- `ToolsmithCall::CreateWebEffect` adds a web proof operation to the separate
  Toolsmith interface. The editor catalog still contains the same 11 verbs.
- Regenerated component, style-header and reverse call schemas plus TypeScript
  bindings. Verified P1, the generated contracts, workspace clippy with warnings
  denied, real Toolsmith proofs over stdio MCP and native renders on both clips.

## 1.9.0 — freeze for the interface: craft over canvas, the Toolsmith's run events

- `CanvasOp::CanvasCraft { craft: CraftJob }` and `CanvasResult.crafted`: the craft runner is an
  agent surface through `canvas` (invariant 7 keeps 11 verbs); `catalog/tools.json` says so.
- `reverse.rs` (new): `ReverseRequest`/`ReverseInput`/`ReverseMode`, the Toolsmith's
  `ToolsmithCall` (tag `tool`) and `ToolsmithResult` with its `ForgeCheck`s, `Measured`,
  `TypeEvent`, `Gap`, `ReverseStage`/`ReverseStageState`, and the sequenced
  `ReverseEnvelope { run, seq, t_ms, event: ReverseEvent }`. Schemas `reverse.request`,
  `reverse.call`, `reverse.result`, `reverse.event`; TS bindings in `ts/cue-contracts.ts`.
- Tauri commands `reverse_start` (`ReverseRequest` → run id) and `reverse_replay`
  (`ReverseReplayArgs` → `ReverseEnvelope[]`).
- `EventBody::Reverse { event }` (`kind: "reverse"`): a run's events ride a space's `CueEvent`
  stream; the interface folds them into the run card and resumes from the envelope's `seq`.
- Why: v1 wrap-up — the interface (Tauri cockpit) is built against these surfaces next.
- Affected: `verbs.rs`, `reverse.rs`, `ipc.rs`, `export.rs`, generated `catalog/` `schema/` `ts/`.
  Suites re-run: `contracts --check`, workspace clippy `-D warnings`, fast `--lib` tests,
  `cue-reverse` real-footage forge test.

## 1.8.0 — amendment: the critic's slop finding

- `Code::FSlop` (`F_SLOP`, finding): a visible move on a linear or constant-speed ease, re-checked
  by critic gate 1 in the compiled IR (00 invariant 6 for imported or hand-edited documents).
- Engine (not a schema): `Tracks::names()` lists every tracked anchor; `textblock::place` is the
  one text placement the compositor draws with and the critic measures with; `Solver::curve` is
  public.
- Why: 09 §2 — gate 1 over the IR (collisions incl. `source.text.*` and `subject.body`, dead
  frames, offbeat pops, contrast, safe area, placement, slop, unseated props, transition repeats).
- Affected: `codes.rs`, generated `catalog/` `schema/` `ts/`. Suites re-run: fast per-crate
  checks, `cue-critic` gate tests on a seeded multi-defect document.

## 1.7.0 — amendment: dealt groups (card fan, cascade, tumble, diorama)

- `NodeBody::Group { arrange }` with `Arrange {kind, spread, stagger, over, curve}` and
  `ArrangeKind` `fan | cascade | tumble | diorama`: `group "b04.deck" arrange="fan" spread=1.2
  stagger="0.06s" over="0.7s" curve="snap-settle"` deals its children as cards in document
  order, each on the named curve (a linear deal is `E_SLOP_LINEAR`), a stagger apart.
- IR (not a schema): `IrMotion::Deal` per card; the solver adds the card's fan pivot, cascade
  step, tumble throw or diorama parallax on top of its own placement.
- Why: v1 §2.4 — hand-fanned photo cards, tumbling cards and 2.5D dioramas from one primitive.
- Affected: `doc/node.rs`, generated `schema/` and `ts/`. Suites re-run: fast per-crate checks
  and real-pixel smoke renders (`out/sheet-deal.png`).

## 1.6.0 — amendment: the craft runner and map masks

- `craft::CraftJob` (`craft.job`), tagged by `tool`: `stroke`, `arrow`, `bracket`, `diagram`,
  `chart` (plain-path SVG line art, hand-drawn or drafted, charts and diagrams as layers),
  `lut` (a staged grade baked to `.cube`), `torn-mask`, `gobo`, `texture` (grey PNGs),
  `fit-curve` (names sampled or tracked motion with a library curve, or fits and saves a new
  one), `script` (sandboxed Python writing `.svg` / `.png` / `.cube`).
  `craft::CraftResult` (`craft.result`): the outputs by document reference, notes, the fit.
- `MaskKind::Map` and `Surface.mask_map`: `mask="@res:textures/<name>"` uses a grey image as
  an alpha and a reveal order (black never shows, `mask-amount` uncovers from white down).
- Engine (not a schema): `shape` honours `size` (an imported art's height, a generated card's
  side), and art anchored in a free zone fits the zone and stays title-safe, as text does.
- Why: v1 §2.6 — templates and the Toolsmith make their own resources; zero hand-built assets.
- Affected: `craft.rs` (new), `doc/node.rs`, generated `schema/` and `ts/`.
  Suites re-run: fast per-crate checks and real-pixel smoke renders on both clips.

## 1.5.0 — amendment: motion lock (headlock, source furniture, audio transients)

- `Rig::Headlock` (`camera rig="headlock" anchor= amount=`): the plate pans and levels so the
  anchor (default `subject.head`) holds where it sat when the beat began; the push is the
  plate's, so screen-fixed graphics never move with it.
- `BeatRecord.hits: [Transient {at, strength, drop}]`: the beat's audio onsets (spectral-flux
  peaks over an adaptive threshold), a drop being a strong onset after a build or a held pause.
  The compact form gains `hits "3.60!"`.
- `BeatPoint` gains `hit` (the strongest), `hit(n)` (the n-th in time) and `drop`
  (`at="b07.hit"`); `BeatClock` gains `hit` and `beat_drop`.
- `BusKind::Transient`: each source transient is on the event bus; shaders ring on it
  (`audio_energy()`).
- Index (not a schema): stage 6 writes `source.text.<n>` tracks (burned-in text, PP-OCRv5
  detector), the `content_box` meta (the picture inside letterbox bars) and `subject.body`
  (+ six bands) from depth; stage 8's free zones keep clear of all three.
- Why: v1 §2.5 — overlays must never land on the source's own text, never reveal a letterbox
  bar, and snap hits to the audio frame.
- Affected: `index.rs`, `time.rs`, `media.rs`, `doc/node.rs`, generated `schema/` and `ts/`.
  Suites re-run: fast per-crate checks and real-pixel smoke renders on both clips.

## 1.4.0 — amendment: the v1 visual substrate (surface stack, views, glyph paths, shader fx)

- `NodeKind::View` (`view "<id>" of="<anchor>" zoom= radius= border= border-width=`): a live,
  tracked sub-viewport of the source footage, framed with rounded corners, a border token and a
  drop shadow (eye/mouth PIPs, a CRT cutout, a page that is video).
- Every visual node carries a `Surface`: `spin` (yaw), `deform` (`bend|curl|wave|bulge`) with
  `deform-amount`, `mask` (`torn|ink|iris|wipe|subject|background`) with `mask-amount`,
  `mask-angle`, `mask-feather`, and `shader` (a core `library/shaders/*.wgsl` name or
  `@plugin:<name>`) with `params` (≤ 16 numbers). `animate prop=` gains `spin`, `deform`, `mask`.
- `text` gains the glyph engine: `path` (`line|orbit|arc|spine|frame|silhouette|plane`),
  `around`, `per` (`block|word|glyph`), `stagger`, `radius`, `sweep`, `finish`
  (`ink|neon|puffy|chrome|extrude|selection|pill`).
- `fx` is a shader pass: `kind` names a shader (or `halation`, the glue pass), `on`
  (`all|subject|background`) splits it by the subject matte, `params` feed it, and `z` places it
  in the depth stack (default: over everything).
- `TransitionKind` gains `ink-bleed` (motive exposure) and `smear` (motive camera).
- Why: v1 §2 — six irreducible visual primitives (glyph engine, sub-viewports and masks, the
  WGSL plugin substrate, the mesh deformer) need typed, semantic handles; 1.3.0 could only draw
  flat cards.
- Affected: `doc/node.rs`, generated `schema/` and `ts/` (regenerated). Suites re-run: fast
  per-crate checks and real-pixel smoke renders (`cue-smoke`) per the v1 laws.

## 1.3.0 — amendment: component layers follow their instance, offsets bind per axis

- A component layer may write `anchor="primary"`: it follows the instance's own anchor (07 §1
  writes `anchor=primary`; 1.2.0 refused it as an anchor name). Bound at instantiation, so a
  library effect placed at `zone:best`, `subject.head` or `frame.center` keeps its layers on it.
- Inside a component, each half of `offset` may be an expression (`"0,dial.lift"`,
  `"0,-0.08-i*0.06"` in a `repeat`), validated against the declared slots and dials and printed
  signed at instantiation. Scene documents keep literal signed offsets only.
- Why: the arthur effects (P6) need layers that move with `place`'s anchor and list items that
  stack inside a `repeat`; 1.2.0 had no way to express either without raw coordinates.
- Affected: grammar only (`doc/node.rs`); no generated schema or TS binding changes
  (`contracts --check` matches). Suites re-run: `contracts --check`, `cue-contracts` + `cue-doc`
  + `cue-core` tests, P6 arthur acceptance.

## 1.2.0 — amendment: component default material

- `ComponentDoc.material: Option<Name>`, written `material="<[materials] entry>"` on the
  `component` header. An instance without its own `material=` renders through it, and so do the
  pieces a kit primitive draws for it (they inherit the instance's material).
- Why: `canvas{material}` without a layer (05 §4, benchmark 0:16–0:21 `material:"flat-accent"`)
  materials a fork of a kit primitive whose geometry the engine draws, so there is no layer to
  carry it; 1.1.0 had no component-level field.
- Affected: `contracts/schema/component.schema.json`, `ts/cue-contracts.ts`
  (`ComponentDoc.material`), golden `component/valid/meaning-triad.kdl`; `cue-doc` resolve falls
  back to the component's material. Suites re-run: `accept p1`, `contracts --check`,
  `cue-contracts` + `cue-doc` lib tests, P5 canvas acceptance.

## 1.1.0 — amendment: relative placement offset

- `Placement.offset: Option<[f64; 2]>`, written `offset="+dx,+dy"` on visual nodes. It is
  always signed and relative to the anchored rest position, in frame heights. An unsigned
  component is an absolute coordinate and fails with `E_SLOP_RAW_COORD`.
- Why: taste patches (`set position.y="+0.06"`, 04 §6) and edit-mode moves (10 §5) must land in
  the document so preview, export and critic read them (00 invariant 1). 1.0.0 had no
  placement field that could hold a relative move.
- Affected: `contracts/schema/scene.schema.json`, `ts/cue-contracts.ts` (`Placement.offset`),
  goldens `scene/valid/arthur-b07.kdl` and `scene/invalid/E_SLOP_RAW_COORD.unsigned-offset.kdl`.
  Suites re-run: `accept p1`; P2 (`cue-doc`) is built against 1.1.0.

## 1.0.0 — P1 freeze

First freeze of every cross-crate and cross-process contract:

- **traits** (`traits.rs`): `Compiler`, `Renderer`, `PreviewSink`, `MediaDecoder`, `MediaEncoder`,
  `IndexStage` (+ `IndexReader`, `ProgressSink`), `EyesProvider`, `ImageGenProvider`,
  `MainProvider` (+ `TurnSink`), `ResourceStore`, `TasteStore`, `CriticGate`, each with a typed
  error enum.
- **documents** (KDL v2): `scene.kdl`, `storyboard.kdl`, components / effect manifests,
  `parts.kdl`, taste patches, `technique` result specs — real parsers + validators that reject
  every slop type at the schema (`E_SLOP_*`, `E_CANVAS_FREEHAND`).
- **TOML**: `style.cue` header + ≤ 250-word body linter, provider manifests, `models.lock.toml`.
- **verbs**: the 11 verb argument/result types, the `VerbResult<T>` envelope, `VerbError`,
  `VerbCall::decode/validate`, the byte-stable MCP tool list (`catalog/tools.json`).
- **run harness**: `RunState` / `RunEvent` / `Effect` and the pure `transition` table,
  `on_restart`, gates; canonical log events with a sha256 hash chain, idempotent
  `orphan_repairs`, wire projection types, `ProjectionPolicy`, the tier-1 stub and tier-2
  `HandoffSummary`.
- **IPC**: the seq-numbered `CueEvent` stream, `SpaceSnapshot`, the resume rule (`accept`),
  35 Tauri commands (`COMMANDS`, generated as `CueCommands` in TypeScript).
- **catalogs**: every compile error, warning, schema error, verb error, critic finding and run
  code (`catalog/codes.json`).

Decisions recorded with this freeze (each where the spec was silent):

- `NodeBody` is tagged by `node` (its `light` and `transition` payloads carry their own `kind`).
- Gates may open from `Streaming` as well as `Running`: ACP agents execute MCP verbs while their
  turn streams (03 §12), so `ask` suspends a streaming turn.
- `split_wipe at=<number>` is the divider position; a string `at` is the start time.
- Part names and pivots allow `snake_case` (`head_base`), as 05 §4 writes them.
- The `style.cue` body linter flags single-word library curve names (`glide`, `signature`) only
  inside code spans, because they are ordinary English words; hyphenated curve names and the
  template's own `[motion] curves` are always flagged.
- `u64`/`i64` wire values (seq, ticks, timestamps, byte counts) export to TypeScript as `number`
  (all stay below 2^53); `serde_json::Value` exports as `unknown`.
