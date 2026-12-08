# 05 · model verbs, storyboard and canvas

**The storyboard is the "what". Placing components is the "how". Canvas is the escape hatch. All three are edits to one document.**

This kills raw-code slop (the model never writes layout code by default) without killing creativity (it decides every beat's idea, and it can author new components when the library runs out).

## 1. the 11 verbs (the entire model tool surface)

Every verb is an MCP tool, atomic (it commits its whole diff or nothing), undoable and idempotent per `call_id`, and returns one envelope:

```ts
type VerbResult<T> = {
  ok: boolean; call_id: CallId;
  diff?: string;                 // the KDL diff applied (empty for read verbs)
  check?: T;                     // something cheap to verify: a frame URI, a collision report, a summary
  job?: JobId;                   // long work (render, index, canvas{art}): results arrive as notifications
  truncated?: true; spill?: string; summary?: string;   // output over budget, full text at the spill handle (03 §12)
  status?: "awaiting_user"; gate?: GateId;              // suspended on a gate (03 §12)
  error?: { code: string; path?: string; got?: unknown; expected?: unknown; did_you_mean?: string; hint: string };
}
```

Arguments are validated against JSON Schemas generated from the Rust types before anything runs. A bad argument costs no side effect and returns the exact path, the allowed values and a hint (03 §12). The schemas, the envelope and every error code are frozen contracts (11 §5).

| # | verb | does |
|---|---|---|
| 1 | `clone` | create a space from a template or `@raw` (04 §3) |
| 2 | `index` | index media (non-blocking, 02) |
| 3 | `look` | see: beat records, one beat in depth, frames, contact sheets |
| 4 | `find` | search the Resource DB (04 §4) |
| 5 | `storyboard` | write or edit the plan, beat by beat |
| 6 | `place` | instantiate a component on a beat, attached to an anchor |
| 7 | `tune` | change dials of placed nodes, camera, transitions |
| 8 | `canvas` | author a new component: diagram kit, rigged generated art, engine primitives (§4) |
| 9 | `render` | draft or final render + the critic (09) |
| 10 | `ask` | manual mode: put a question with options in front of the user |
| 11 | `history` | undo, branch, restore, compare |

### contracts

```ts
clone(template: `@template:${string}` | "@raw", name: string, media?: MediaRef[])
  → { space: SpaceId; style_body: string; archetypes: {id, for}[]; components: {id, line}[]; beats_header?: string }

index(media: MediaRef[]) → { job: JobId; eta_s: number }       // events: index.progress, index.ready

look(q:
  | { beats: "all" | BeatId[] }                        // compact records (02 §4)
  | { beat: BeatId; detail: "zones"|"tracks"|"words" } // the full breakdown
  | { frames: (BeatId | `${number}s`)[]; size?: "s"|"m" } // still frames, labelled
  | { sheet: BeatId[] }                                // 3×3 contact sheet, labelled
  | { render: BeatId; draft?: boolean }               // what the current document looks like at a beat
  | { spill: string; range?: [number, number] })      // read lines of a spilled result (03 §12)
  → { text?: string; frames?: FrameURI[] }

find(query, opts) → { results: {ref, line, kind, thumb, score}[] }   // 04 §4

storyboard(op:
  | { write: StoryLine[] }                    // whole plan
  | { set: BeatId; line: StoryLine }          // one beat
  | { status: "draft" | "approved" })         // approved = the build may start
  → { storyboard: StoryLine[]; warnings: string[] }

type StoryLine = {
  beat: BeatId; archetype: string;            // from the template, or "raw"
  idea: string;                               // ≤ 14 words: what the viewer sees
  key?: string;                               // the key word or number
  res?: ResRef[]; hero?: HeroRef;             // 06
  transition_in?: TransitionKind;
}

place(beat: BeatId, component: string, slots: Record<string, string | ResRef>,
      at?: { anchor?: Anchor; side?: "behind"|"front"; zone?: ZoneName; band?: DepthBand },
      look?: string, speed?: "fast"|"default"|"slow")
  → { ids: NodeId[]; diff; check: { frame: FrameURI; collisions: Collision[]; legibility: number } }

tune(target: NodeId | BeatId | "camera:"+BeatId | "transition:"+BeatId,
     dials: Record<string, Value>)
  → { diff; check: { frame: FrameURI; errors: CompileError[] } }

canvas(op: CanvasOp) → see §4

render(mode: "draft" | "final", beats?: BeatId[])
  → { video: URI; findings: Finding[]; gate: "pass" | "fail"; round: number }   // 09

ask(question: string, options: Option[], kind: "single"|"multi"|"scene-pick", beat?: BeatId)
  → { answer: string | string[]; note?: string; files?: URI[] }   // manual mode only; suspends the run on a gate (03 §12)
                                                                  // ACP agents get {status:"awaiting_user"} and end their turn

history(op: { undo: number } | { branch: string } | { checkout: string } | { compare: [string, string]; beat?: BeatId })
  → { head: string; branches: string[]; diff? }
```

### what models can't do (on purpose)

- No raw x/y/z, no keyframes, no hex, no font names through `place` or `tune`. Positions come from anchors, zones and bands. Looks come from the template.
- No freehand figures anywhere, canvas included. People, hands, faces and anatomy come from `art`, `parts` or `trace` (§4), never from paths a model writes.
- `tune` accepts only the dials a component exposes (07 §2), each with a type and range. Out-of-range values are clamped and reported.
- No file system, no shell. The space is the world.

## 2. the build loop (auto mode)

```
clone → (index if needed) → look{beats:"all"}
     → storyboard{write} → storyboard{status:"approved"}
     → for each non-raw beat: place → (tune) → check
     → render{draft} → findings? → surgical place/tune on the flagged beats → render{draft}  (max 3 rounds)
     → render{final}
```

The cut is compiled automatically from the index on clone (01 §2, `[cut]`). The model only touches it with `tune("timeline", {pacing, keep: [BeatId], drop: [BeatId]})`.

## 3. the Visual Director Storyboard

`storyboard.kdl` is the model's plan, written before a single node is placed. It's the "what", and it's where all creativity in a talking-head reel lives.

```kdl
storyboard space="arthur-ep12" status="approved" {
  beat "b01" archetype="behind-word" key="nobody" idea="NOBODY in huge gold serif behind him as he leans in"
  beat "b02" archetype="raw"
  beat "b03" archetype="painting-cutaway" res="@res:paintings/wanderer" \
       idea="lone figure on a cliff: the creator nobody watches" transition_in="rack-bridge"
  beat "b04" archetype="raw"
  beat "b05" archetype="counter-geometry" key="3 seconds" idea="odometer rolls to 3, thin line sweeps under"
  beat "b06" archetype="illustration" idea="a thumb scrolling past a phone, drawn in one ink line"
}
```

### storyboard validation (structural, not statistical)

The `storyboard` verb returns warnings, never rewrites:
- an archetype the template doesn't have → error
- two non-raw archetypes back to back when the body forbids it → warning
- a beat with `headroom < 0.3` given a non-raw archetype → warning with the reasons from the index
- `idea` longer than 14 words or empty → error
- the same `res` used twice → warning

### manual mode

In manual mode `storyboard{status:"approved"}` is refused until the user approves. The model instead calls `ask` with `kind: "scene-pick"` for the beats it's least sure of (the model decides which, max 6 per reel), and the interface shows the storyboard as a review card (10): beat → idea → 2–3 alternative ideas as options, plus a free-text and file box (the same shape as this project's interview page). The user can swap any beat's idea, then approve.

## 4. canvas × engine

Canvas is where the model makes what the library doesn't have. **Canvas speaks only engine primitives**, so whatever it makes is lit, eased, kerned, materialed and glued like everything else. Its output is always a **component** with slots and dials, saved and reused, never a one-off blob of frames and never rebuilt from scratch.

Canvas has two halves, because explainer art is two different problems. Diagrams are geometry: the engine generates them procedurally. Figures, brains and puzzle heads are drawing: a model coding them in bézier paths always ends in MS Paint, so canvas gets real art, cuts it into parts and rigs it.

### the benchmark

`bench/canvas-illustrations.mp4` (49 s, 1080×1920, in the repo) is the bar canvas has to make stupidly easy. Every moment below rebuilds in **≤ 8 canvas calls**, and every one is locked to one accent through a riso, stipple, chalk or flat-cutout material, which is the material shader's job (01 §8.1), not the generator's.

| time | what's on screen | how canvas builds it | half |
|---|---|---|---|
| 0:00–0:02 | a puzzle-piece head; a piece carrying an eye clicks into the face | `art` → `snap_to_socket` | 2 |
| 0:03–0:06 | an avatar disc shrinks, dashed rings spin, icon badges pop onto orbits | `orbit-ring` | 1 |
| 0:07–0:09 | a figure on a stool on a peak, chalk ripple rings around the head | `art` + `signal-arcs` + `boil` | 1 + 2 |
| 0:10–0:14 | a glowing disc and a rotating compass ring behind a stipple-blue silhouette of the speaker | `halo-dial` + a material on the matte | 1 |
| 0:16–0:21 | one dot splits into three, joins into a shaded triangle, vertex labels pop | `diagram-morph` | 1 |
| 0:22–0:27 | a skull lid swings open and the brain floats; a flat cutout head with a red brain | `art` → `hinge` + `float` | 2 |
| 0:28 | a stippled head silhouette fills with a rising blue cloud | `art` → `mask_fill` | 2 |
| 0:29–0:31 | a blueprint brain with dimension lines, then a 50/50 white/blue split | `trace` → `callout-measure` + `split_wipe` | 1 + 2 |
| 0:32–0:33 | the camera pans a year rail past floating archival photo cards | `timeline-rail` | 1 |
| 0:37–0:43 | a Positive/Negative block splits into a 2×2, bar meters fill beside it | `matrix-2x2` | 1 |
| 0:46–0:48 | a thick curved ribbon draws on, the camera follows its head, then pulls out | `path-draw` | 1 |

### Half 1: the diagram kit (procedural, Vello)

Seven primitives (01 §9.2): `orbit-ring`, `diagram-morph`, `matrix-2x2`, `callout-measure`, `timeline-rail`, `path-draw`, `halo-dial`, standing on the vector props of 01 §9.3. The model forks one and sets slots and dials. It never writes a coordinate, a control point or an SVG string: paths come from named generators.

Benchmark 0:16–0:21:
```
canvas{new:"meaning-triad", from:"diagram-morph"}       // inherits slots points + shape and every dial
canvas{dial:"shape", range:"triangle|square|line", default:"triangle"}
canvas{light:"window-soft"}                              // the facets read as a lit pyramid
canvas{material:"flat-accent"}
canvas{preview:{beat:"b09"}}
canvas{save:{enable_in_space:true}}
```
Then `place("b09", "meaning-triad", {points: "Coherence|Significance|Purpose"})`. Six calls, no geometry.

Q1's rising graph, the data-driven case of `path-draw`:
```
canvas{new:"growth-graph", from:"graph-line"}
canvas{slot:"series", kind:"numbers"}
canvas{light:"dark-spot"}
canvas{camera:{rig:"follow", anchor:"graph.head", lag:0.12}}
canvas{dial:"pullout", range:"0..1", default:0.8}
canvas{save:{enable_in_space:true}}
```
The glow, path reveal, camera-follows-the-head and the zoom out at the end are built into the primitive (01 §9).

### Half 2: layered generated art + rigged parts

Four steps, each one engine- or harness-owned:

1. **Source.** `art` generates the illustration in the template's art direction through the ImageGen adapter (06 §5), with the part list written into the request ("skull lid separate from the head, brain visible"). `parts` takes existing art instead (a Resource DB illustration, a scan, a `.fig` vector, 08 §11). `trace` turns line art into crisp Vello strokes.
2. **Decompose into 2–4 named parts.** Local segmentation (ONNX, SAM-class) proposes regions; the eyes name them against the requested list (`head_base`, `hinged_lid`, `floating_brain`, `puzzle_piece`, `eyes`); the region hidden behind every movable part is inpainted, so a lid swings off a clean skull and a socket is a clean hole; pivots and sockets are proposed from contact edges and holes and named (`lid.hinge`, `head.eye-socket`). The result is a part set (01 §6) and a labelled part sheet frame as the verb's `check`.
3. **Material.** Every part renders through a `[materials]` entry from the template (01 §8.1): exact duotone or tritone remap onto the palette tokens, riso, halftone, stipple or chalk texture, and `boil`. A part can't render without one, so no illustration ever drifts off the template's accent.
4. **Rig.** One line per motion: `hinge`, `float`, `snap_to_socket`, `mask_fill`, `split_wipe` (01 §6).

Benchmark 0:22–0:24:
```
canvas{new:"mind-open"}
canvas{art:{subject:"calm man, eyes closed, skull lid lifted off, brain showing", parts:["head_base","lid","brain"], material:"chalk-ink"}}
canvas{rig:{part:"lid", hinge:{pivot:"lid.hinge", angle:-38, curve:"smart-overshoot"}}}
canvas{rig:{part:"brain", float:{amp:0.015, freq:0.45}}}
canvas{slot:"label", kind:"text"}
canvas{save:{enable_in_space:true}}
```
Six calls. The chalk texture, the exact blue, the line wobble and the hinge's settle all come from the engine. Benchmark 0:00–0:02 is five: `new`, `art` with parts `["head","piece","eye"]`, `rig{part:"piece", snap_to_socket:{from:"piece.tab", to:"head.eye-socket"}}`, `preview`, `save`.

`art`'s generator ships in v1.0 with the ImageGen adapter (11 §2). In v0.5, Half 2 runs on `parts` and `trace` over Resource DB art, with the same part sets, materials and rig verbs.

### component file (`components/<id>.kdl`)

```kdl
component "illustration-arthur" version=1 {
  slots { drawing kind="path-set"; label kind="text" optional=true }
  dials { speed range="0.6..1.6" default=1.0; ink kind="token" default="ink"; thickness range="1..6" default=2.5 }
  anchors "zone" "frame.center"

  layer "paper" plate res="@res:textures/paper-cold" z="back" light="window-soft"
  layer "ink"   shape path=slot.drawing stroke=dial.ink width=dial.thickness z="back+0.01" \
                reveal from=0 to=1 over="beat*0.7/dial.speed" curve="glide" order="path-length"
  layer "label" text role="caption" slot=slot.label at="below:ink" in="float"
  camera rig="push" amount=0.05 drift="breath"
}
```

A rigged component takes its art as a slot, so the rig outlives the drawing:

```kdl
component "mind-open" version=1 {
  slots { art kind="part-set" parts="head_base,lid,brain"; label kind="text" optional=true }
  dials { open range="10..60" default=38; hover range="0..0.04" default=0.015; speed range="0.6..1.6" default=1.0 }
  anchors "zone" "frame.center"

  layer "head"  part set=slot.art name="head_base" material="chalk-ink" z="subject"
  layer "lid"   part set=slot.art name="lid" material="chalk-ink" z="subject+0.01" {
                  hinge pivot="lid.hinge" angle="-dial.open" curve="smart-overshoot" over="beat*0.3/dial.speed" }
  layer "brain" part set=slot.art name="brain" material="chalk-ink" z="subject" { float amp=dial.hover freq=0.45 }
  layer "label" text role="caption" slot=slot.label at="above:head" in="float"
  camera rig="push" amount=0.04 drift="breath"
}
```

The expression language is tiny: arithmetic, `beat` (beat duration), `slot.*`, `dial.*`, and named curves. No loops, no conditionals beyond `optional`. Repetition is `repeat n=… stagger=…` over a layer.

### canvas ops

```ts
type CanvasOp =
 | { new: string; from?: string }                         // new component, optionally forked from any kit primitive or component
 | { draw: { kind: "shape"|"text"|"path"; spec: object }; layer: string }  // path specs: a named generator, or ≤ 12 segments
 | { import: ResRef; layer: string }                      // existing vector art (svg, pdf, a .fig node) → Vello paths; never an inline string
 | { trace: ResRef; layer: string; mode: "ink"|"outline" } // vectorise a bitmap into paths (line illustrations)
 | { art: { subject: string; parts: string[]; material: string; ref?: ResRef } }   // Half 2: generate + decompose
 | { parts: { from: ResRef; parts: string[] } }           // Half 2: decompose existing art into a part set
 | { rig: { part: string } & RigVerb }                     // 01 §6
 | { material: string; layer?: string }                   // a [materials] entry (01 §8.1); whole component if no layer
 | { animate: { layer: string; prop: AnimProp; curve: CurveName; from: Value; to: Value; over: Expr } }
 | { light: LightPreset } | { camera: RigSpec }
 | { slot: string; kind: SlotKind } | { dial: string; range: string; default: Value }
 | { preview: { beat?: BeatId } }                         // → frames
 | { save: { enable_in_space: boolean } }                 // validate, register, enable for `place`

type RigVerb =
 | { hinge: { pivot: string; angle: number; curve?: CurveName; spring?: SpringName } }
 | { float: { amp: number; freq: number } }
 | { snap_to_socket: { from: string; to: string; curve?: CurveName } }
 | { mask_fill: { gradient: string; level: [number, number]; edge?: "clean"|"cloud"; curve?: CurveName } }
 | { split_wipe: { axis: "x"|"y"; at?: number; a: string; b: string; curve?: CurveName } }

// art and parts return { set: ResRef; sheet: FrameURI; parts: { name; pivots: string[]; sockets: string[] }[] }
```

### canvas guarantees

- Everything canvas makes passes the same type checks (00 invariant 6): no linear moves, no unlit plates, no unshadowed props, no unmaterialed art.
- **Freehand figures don't compile.** A `draw` path that isn't a named generator and has more than 12 segments is `E_CANVAS_FREEHAND`, with the hint "use `art`, `parts` or `trace`". The model can't slide into drawing a person in béziers, because the type system won't take it.
- Every canvas creation is a component with slots and dials, findable through `find` (04 §4). Forking is one call (`from:`), so the model reaches for what exists before it builds, and never builds the same thing twice.
- A rigged component's art slot takes any part set with the same part names, so one `mind-open` rig serves every head the style ever draws.
- Every `art` part passes the Asset Gate (06 §5): no baked text, clean alpha, resolution. `art` never generates a finished frame or any on-screen text.
- Components made in a template space are saved into that template's `components/` folder on merge (04 §6) and become part of the style.

## 5. the model's context budget (typical 60 s reel)

| item | tokens |
|---|---|
| cue harness preamble | 400 |
| style body + archetypes + components | 600 |
| beat records (25 beats) | 1,100 |
| storyboard | 500 |
| verb results over a full build (diffs + checks, frames as URIs) | 3,000–6,000 |
| **total** | **≈ 6–9k** |

Frames enter context only when the model calls `look{frames}` or `look{sheet}`. Long builds stay inside the window through two-tier compaction (03 §13), and the stable prefix (preamble, tools, style body, beat header) is cached across every turn.

## 6. error codes the model sees

| code | meaning | the model's move |
|---|---|---|
| `E_ARGS` | an argument failed its schema | fix the named path; `did_you_mean` is usually right |
| `E_REPEATED` | the same invalid call a third time | change approach |
| `E_INDEX_PENDING(layer, eta_s)` | the index layer isn't ready (02 §1) | work on something else; `index.ready` will arrive |
| `E_UNRESOLVED_ANCHOR`, `E_SLOP_*`, `E_ROLE_MISSING`, `E_CANVAS_FREEHAND`, `E_SLOP_UNMATERIALED` | compile errors (01 §2) | the hint names the fix |
| `E_DIAL_RANGE` | a dial outside its range (clamped and applied) | accept or pick another dial |
| `E_NOT_ENABLED` | a component the template doesn't enable | `find` or `canvas` |
| `E_TIMEOUT` | the verb hit its deadline and rolled back | retry once, smaller scope |
| `E_ABORTED` | the user aborted; `applied` says whether the diff landed | stop; wait for the user |
