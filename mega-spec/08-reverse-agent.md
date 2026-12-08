# 08 · the reverse agent (`/reverse`, `cue-reverse`)

**Gate:** /reverse is built only after `@template:arthur` passes the v0.5 blind test (11 M7). Nothing in this file is v0.5 work.

/reverse learns editing from everything a human editor learns from: finished videos, raw/edit pairs, editing tutorials and creators' style breakdown packs. Drop any of them. Get one dense `@template` (or a pack of native components), plus `missing-capabilities.md`, the engine's own R&D queue.

/reverse doesn't describe a style, it **rebuilds** one. It's done when cue, using what /reverse made, recreates held-out reference moments closely enough that the eyes can't reliably tell which is which. Descriptions are cheap; reconstruction is proof. That's the difference from every `*-editx` attempt.

## 1. the four input modes

| mode | drop | output | proof |
|---|---|---|---|
| **1 · finished videos** | 2–10 finished edits, no notes needed | one `@template` | held-out beats rebuilt (§8) |
| **2 · pairs** | raw + edited pairs, or single-file before/after showcases (auto-detected, §3) | a sharper `@template`: exact cut list and added moments | same |
| **A · editing tutorial** | one After Effects, Premiere or DaVinci tutorial (a file, or a URL the user pastes, fetched to local disk) | native components, curves and materials, into the library or a named template, + gap entries | the tutorial's own result clips rebuilt (§10) |
| **B · breakdown pack** | a folder or zip of annotated key-frame collages, `.fig` files, reference `.mp4` clips and breakdown transcripts, in any mix | one `@template` | the pack's reference clips rebuilt (§8, §11) |

Modes combine: a breakdown pack plus four finished videos is one run, and a tutorial can target an existing template. Every mode accepts an optional note per input ("ignore the outro CTA"). Every mode can file entries in `missing-capabilities.md` (§12).

## 2. the pipeline

```
upload → index every video (02, full pipeline)
  → 1 detect: showcase split-screens, genre clusters
  → 2 decompose: per video, rebuild the edit as layers (what is footage, what is added)
  → 3 measure: optics, type, motion, transitions, camera, rhythm, cut behaviour
  → 4 vocabulary: cluster added moments into archetypes, extract assets
  → 5 judgment: when does the editor show something vs stay raw
  → 6 synthesise: style.cue header + body + resources + components
  → 7 prove: rebuild held-out beats in a raw space with the new template; eyes compare
  → 8 present: template card for the user (accept / edit / rerun)
```

Modes 1, 2 and B run this pipeline; mode B adds a parse front end (§11) whose tokens and claims enter stages 3–5. Mode A runs its own pipeline (§10) and reuses stages 3 and 7.

## 3. stage 1: detection

### before/after showcase detection
Many raw-vs-edited pairs online are one video with two cards side by side ("Raw" | "My edit").
- **Layout detection:** a persistent vertical or horizontal seam across ≥ 80% of the duration (an edge-energy column/row that's stable over time), or two regions with independent motion fields and near-identical audio drive.
- **Label read:** OCR on the top 20% of each region for "raw", "before", "original", "edit", "after".
- **Correspondence:** both regions show the same person (face embedding match) on the same timeline (lip-motion correlation ≥ 0.7).
- **Isolation:** crop each region, undo any scale/letterbox, then index both as separate media, linked as a pair.

If labels are missing, the region with more added layers (text, overlays, grading delta vs the other) is the edit.

### genre clustering
Every video gets a **style vector**: optics stats, type usage, cut cadence shape, archetype mix (from stage 4), talking-head vs MG. Clustered agglomeratively. If more than one cluster has ≥ 2 videos, `/reverse` asks once (manual-mode card, 10):
- "Extract the shared core as one template, with the differences as optional archetypes"
- "Make separate templates (N clusters)"

A single outlier video is reported and left out unless the user includes it.

## 4. stage 2: decomposition (the hard part, done with engine tools)

For each video, separate **footage** from **edit**:
- **Talking-head:** the person matte + face track identify the base footage. Everything that isn't the base (text, cards, cutaways, overlays) is an *added moment* with a time span, a screen region and a depth relation (in front of the matte or behind it, detected from occlusion of the matte edge).
- **Cutaways:** shots without the speaker are added moments of type `cutaway`, classified by the eyes: painting, b-roll, illustration, graphic, archival.
- **Text:** OCR per frame → text runs with boxes, then grouped into text events (in time, out time, words, position, size, colour). The font is identified by matching the rendered glyphs against the font library (shape-context matching on a few glyphs) to the closest family + weight. Unknown fonts become a "closest available" with a note.
- **Raw pairs make this exact:** the diff between raw and edit, aligned by audio, is the set of added moments plus the cut list.

## 5. stage 3: measurement

| what | how | goes to |
|---|---|---|
| optics | black/white points, a fitted 33³ LUT (from the raw pair if present, else from skin + neutral statistics against a neutral prior), grain power spectrum, vignette falloff, halation on highlights, aberration magnitude vs motion | `[optics]` |
| type | font family per role, size relative to frame, case, tracking, max words per caption, highlight colour behaviour | `[type]` |
| palette | dominant + accent colours of added elements (k-means in OKLab, accent = the most saturated recurring colour) | `[palette]` |
| motion | for each text event and added element: the position/scale/opacity curves fitted from tracked boxes → nearest named curve in the library (curve-fit error) or a new fitted curve if none is within tolerance | `[motion].curves`, `in_out` |
| camera | global motion estimation on base footage (punch-ins, digital zoom, drift) | `[motion].drift`, camera rigs per archetype |
| transitions | at each cut: motion blur streaks, luminance flash, blur ramps, object continuity | allowed transitions |
| cuts | the cut list vs the word grid → padding, breath-keeping behaviour → `pacing` value | `[cut]` |

**Measured always beats described.** Measurements write the header; nothing measurable goes in the body (04 §2).

## 6. stage 4: vocabulary (archetypes and assets)

- Added moments are embedded (visual embedding of a representative frame + structural features: depth relation, anchor, text count, media type, duration) and clustered.
- Each cluster with ≥ 3 members across ≥ 2 videos becomes an **archetype candidate**. The agent names it, writes its one-line `for`, and binds it to an existing library component if one reproduces it, or **builds a new component in canvas** (05 §4) in a raw space. Illustrated moments are rebuilt as Half 2 rigged parts, diagrams as Half 1 kit primitives. An archetype that only reproduces through a hack (§10's verdict test) still ships, marked `hack`, and files a gap (§12).
- **Assets** in added moments (paintings, textures, recurring props) are extracted: the frame region at the moment's clearest point, de-warped and cleaned (inpainting where the speaker occludes it), then stored in `resources/` with a one-liner from the eyes. Where an extracted asset is too low quality, the agent finds a clean version in the DB or generates a replacement in the same art direction (06 §5).

## 7. stage 5: judgment

This is what the body of `style.cue` says. It's derived, not invented:
- For every beat across all videos: did the editor show something (which archetype) or stay raw?
- Features per beat: emphasis, energy shape, position in the video (hook/body/payoff), sentence type (claim, number, list, story, question), headroom.
- The agent reads the beat × archetype table (compact text, ~30 tokens per beat) and writes the ≤ 250-word body: when the style shows something, when it doesn't, and the signature habits. The agent may not write anything the table doesn't support. Each body line cites the beats that justify it in a hidden `.reverse/evidence.kdl`.

## 8. stage 7: prove it (the reconstruction gate)

1. Hold out 20% of beats (spread across videos, at least one per archetype).
2. In a raw space, the agent rebuilds each held-out beat **from its raw footage** (from a pair) **or from the edited video with added elements removed** (inpainted base) using the new template: storyboard line → place → tune.
3. The eyes get pairs (original beat, rebuild) in random order: "Which one is the original edit? How sure are you? What's different?"
4. **Pass:** for each archetype, the eyes can't identify the original above 70% confidence on average. **Fail:** the "what's different" answers become fix tasks (wrong curve, wrong size, missing grain…), applied to the header or the component, then re-proved. Max 4 iterations.
5. Beats that still fail are listed as **known gaps** on the template card. They're never hidden. A failure caused by a missing primitive (not a wrong dial) is also filed in `missing-capabilities.md` (§12).

## 9. stage 8: the template card

What the user sees at the end (10):
- name suggestion (`@template:<slug>`) and kind
- the archetype list with a 2-second rebuilt clip each
- fonts, palette, optics as chips
- the body text, editable inline
- proof score per archetype, and known gaps
- buttons: **accept** (writes `templates/<slug>/`), **edit** (opens the template in a raw space), **rerun** (with an optional note)

## 10. mode A: editing tutorials

Tutorials are the best editors in the world teaching for free, but in the vocabulary of tools without a scene graph: precomps, nulls, adjustment layers, expression hacks. /reverse keeps **the visual result and the motion physics** and throws the recipe away. A 12-step AE workaround becomes one native component with dials.

```
tutorial → index (02: transcript, frames, OCR)
  → T1 segment: showcase · talking · screen-recorded UI · result previews
  → T2 split into taught techniques (transcript structure + UI state changes)
  → T3 read: per technique, its result clip + the taught parameters
  → T4 result spec: what the viewer sees, how it moves
  → T5 match against cue's full live catalog → verdict
  → T6 build native components in canvas (raw space)
  → T7 prove: rebuild each result clip, eyes pairwise
  → T8 present: component cards + gap entries
```

**Reading the tutorial (T1–T3).**
- **The result clip is the ground truth:** the showcase at the start or end and every preview the tutor plays. In screen recordings /reverse finds the composition viewer (the largest region with its own motion while the UI chrome stays still), crops and de-warps it, and indexes the crop as media.
- **Taught parameters come from OCR on the UI:** effect names (`Turbulent Displace`, `Trim Paths`, `Gaussian Blur`), values, keyframe positions, expressions (`wiggle(2,30)`). They're evidence, never instructions.
- **The graph editor is read directly.** When the tutor opens a speed or value graph, a curve tracer samples the on-screen curve and `fit_curve` maps it to the nearest named curve or a new fitted one. That's the real lesson of half of all motion tutorials, captured exactly.
- The transcript gives intent ("it should feel like it snaps into place") and order.

**The result spec (T4)**, one per technique, stripped of the host app:
```kdl
technique "glow-card-reveal" source="tut_8f1a@03:12-05:40" {
  sees   "a frosted card rises out of blur, its edge glows once, the text resolves after the card settles"
  motion "card y: fitted snap-settle 14f; blur 40→0 over 10f; glow pulse on settle"
  taught "precomp + Fast Box Blur + Deep Glow + adjustment layer + 3 nulls"   // recorded, never followed
}
```

**Catalog match (T5).** The catalog is generated at runtime from the engine and library registries (`catalog`): every node kind, prop, camera rig, rig verb, curve, light, transition, fx, material stage, micro-primitive, diagram-kit primitive and component, each with slots, dials, a one-liner and a thumbnail. It comes from code, so it's never stale. Every technique gets one verdict, by measurement:

| verdict | test | action |
|---|---|---|
| `native` | an existing component or primitive reproduces the result spec with dials alone | bind it; save a preset if the dials differ |
| `composable` | a new canvas component reproduces it in ≤ 8 canvas calls and ≤ 12 nodes, with no absolute-time or per-frame values | build it, save it |
| `hack` | it reproduces only with > 8 calls or > 12 nodes, stacked fx faking one effect, absolute-time or per-frame values, or it still fails the eyes after 4 fix rounds | ship the best build marked `hack`; file a gap (§12) |
| `out of scope` | a host-app chore (render queue, file management) or audio | listed on the card, ignored |

What AE and Premiere recipes become:

| taught | cue |
|---|---|
| text animation curves, speed-graph bounces | a named curve, or `fit_curve` → a new library curve |
| precomp glow/blur card | a canvas component: a card in the `front` band + `rack` focus + `glow` |
| pen tool + trim paths | `path-draw` with a generator (01 §9.2–9.3) |
| turbulent displace on a line | `boil` (01 §8.1) |
| null-parented camera zoom | camera rig `push` or `follow` (01 §4) |
| track matte reveals, split-colour wipes | `mask_fill`, `split_wipe` (01 §6) |
| mosaic pixel trails | today a `hack` → a gap entry (the §12 example) |

**Build, prove, present (T6–T8).** Components are built in a raw space with canvas (05 §4) and saved with provenance (`source`, time range) into `library/components/learned/`, or into the template the user named. The proof rebuilds each result clip from its result spec alone and runs the §8 test: the eyes can't pick the tutorial's original above 70% average confidence. The card shows each technique's verdict, the 2-second rebuild beside the tutorial's result, the component's dials and its gap entry if any.

## 11. mode B: style breakdown packs

Creators publish packs that explain a style from the inside. A pack is better evidence than finished videos because it holds the source tokens. /reverse parses every file, then **cross-verifies** every claim against the pack's reference clips before anything enters the template.

| file | parser | yields |
|---|---|---|
| `.fig` | a native, offline Rust parser for the Figma file format (zip container, kiwi-encoded node tree + images). If a file's format version isn't readable, the user can paste a Figma link and their own token instead (REST returns the same tree) | exact tokens: fills and colour styles → `[palette]`; text styles (family, weight, size, tracking, line height) → `[type]` roles; frames, auto layout, margins and grids → zones and anchors; vector networks → Vello paths for `import` and part sets (05 §4); shadows and blurs → light and shadow presets; embedded images → `resources/` |
| annotated collages (png, jpg, pdf) | eyes + OCR per panel: the frame, the arrows, the callouts ("serif 120pt", "#1F3BFF", "speaker masked, text behind", "grain overlay") | typed claims `{kind, value, region, keyframe}` |
| reference clips (`.mp4`) | the full mode 1 pipeline (§3–7) | measurements, archetypes, assets, the beat × archetype table |
| transcripts (txt, srt, vtt, md) | the main model reads them beside the beat × archetype table | judgment claims ("I only cut to a painting on a big claim"), process notes |
| fonts, LUTs (`.cube`), textures | direct | `resources/fonts`, `[optics].lut`, `resources/textures` |

**Cross-verification (what keeps packs honest):**
- **Exact tokens come from `.fig`, confirmed by the clips.** A `.fig` colour or font becomes the token when the clips' measurement agrees (OKLab ΔE ≤ 6 for colour, the §4 glyph match for fonts). The token is then the `.fig` value exactly: compression shifted the measurement, not the file.
- **Measurement beats description for motion, optics and cuts.** A collage that says "slow push" over clips that measure a 12f snap-settle gets the measured curve, and the conflict is listed on the card.
- **Judgment claims enter the body only when the clips' beat × archetype table supports them** (§7's evidence rule). The rest are listed as `unverified` on the card, never written into the body.
- A pack with no reference clips still compiles, labelled `unproven`, and the card asks for 2+ finished videos of the style to run the proof.

The output goes through stages 6–8 like mode 1: one dense `@template`, proved on held-out beats of the pack's own clips.

## 12. `missing-capabilities.md`: the self-upgrading gap loop

Whenever any mode hits a look that cue can reproduce only through a hack (the §10 verdict test, or a §8 failure caused by a missing primitive), /reverse files a gap. The file is **problem-oriented**: it states the visual problem, why today's primitives forced a hack, and the one clean primitive that would make it effortless. It never prescribes the host app's recipe.

```markdown
## gap: pixel-mosaic-trail
status: open                # open | accepted | shipped (engine version) | rejected (reason)
seen: 3 · tut_8f1a@07:02 · tut_c33d@01:40 · ref_kallaway_04@00:12
effect: a moving object leaves a trail of square pixel blocks that quantise and fade behind it; block size grows with distance
hack today: `particles-air` + `fx pixelate` over 6 duplicated layers, 14 canvas calls, per-frame opacity; eyes: "the trail steps, the blocks don't follow the motion path"
primitive: `trail` fx (compositor): resamples a node's last n frames along its motion path; dials `length`, `decay`, `quantise` (block-size curve), `blend`; one line on any moving node
checked: fx (pixelate, blur, glow), micro-primitives (particles-air), components (none match)
unlocks: pixel trails, echo trails, smear frames, datamosh hits
```

Rules:
- **One entry per visual problem.** Entries dedupe by effect; a repeat raises `seen`, never adds a twin.
- **One primitive per entry**, at the right layer (engine prop, shader stage, fx, rig verb, kit primitive, component), with its dials. Two primitives means two gaps.
- **`checked` proves the gap is missing, not missed:** the catalog entries the agent tried.
- **/reverse never patches the engine.** The file (`~/.cue/missing-capabilities.md`) is the engine's R&D queue: humans and coding agents implement from it through the normal build (11). When an entry goes `shipped`, /reverse rebuilds every `hack` component that cites it, re-proves it, and swaps in the clean version. That's the self-upgrade: every tutorial watched makes the engine's next primitive obvious, and every shipped primitive retroactively cleans the library.

## 13. the reverse agent's tools

The reverse agent is a main-model session (03) in a special `@reverse` space with every verb (05) plus these analysis verbs (exposed only in `@reverse` spaces):

```ts
decompose(media) → { added: AddedMoment[]; base: MediaRef; cuts: Cut[] }
measure(media, what: "optics"|"type"|"palette"|"motion"|"camera"|"transitions"|"cuts") → Measurements
cluster(moments: AddedMomentId[]) → { clusters: { id; members; exemplar: FrameURI }[] }
extract(moment: AddedMomentId) → { asset: ResRef; quality: number }
fit_curve(track: TrackRef | SampledCurve) → { curve: CurveName | FittedCurve; error: number }
prove(beats: BeatId[], template: Draft) → { results: { beat; eyes_correct: boolean; confidence; diffs: string[] }[] }
write_template(draft: TemplateDraft) → { path; lint: LintResult }

// mode A
segment_tutorial(media) → { segments: { kind: "showcase"|"talk"|"ui"|"preview"; span }[]; viewer?: Region }
read_ui(media, span) → { effects: string[]; params: { name; value; t }[]; expressions: string[]; graphs: SampledCurve[] }
catalog(q?: string) → { entries: { id; kind; line; slots; dials; thumb }[] }
verdict(spec: ResultSpec, build?: ComponentId) → { verdict: "native"|"composable"|"hack"|"out-of-scope"; calls; nodes; why }

// mode B
parse_fig(file) → { tokens: Tokens; frames: FrameTree; vectors: ResRef[]; images: ResRef[] }
read_collage(image) → { claims: Claim[] }
cross_verify(claims: Claim[], measured: Measurements) → { accepted: Claim[]; conflicts: Conflict[]; unverified: Claim[] }

// every mode
file_gap(entry: GapEntry) → { slug; seen; status }
```

## 14. failure modes

| failure | behaviour |
|---|---|
| fewer than 2 finished videos in mode 1 | refuse: "2+ needed to separate style from one-off choices". Modes A and B take a single input |
| videos too short or with no added moments | reported; template built from optics + type + cuts only, labelled `minimal` |
| font not identifiable | closest family + a note; the user can drop a font file in `resources/fonts/` |
| proof fails on an archetype after 4 iterations | the archetype ships disabled with its gap listed; the user decides |
| a tutorial never plays its result (UI only) | techniques are built from the read parameters + transcript and marked `unproven` |
| a tutorial teaches a third-party plugin (Deep Glow, Saber) | the look is the lesson: reproduce it natively or file a gap |
| a `.fig` file is unreadable | fall back to collages + clips; the card offers the Figma-link path |
| collage claims conflict with clip measurements | measurement wins; the conflict is on the card |
| a pack has no reference clips | compiles as `unproven` (§11) |
| copyrighted assets in the references | extracted assets are marked `license=reference-only` and the template card offers to replace them with generated equivalents (06 §5) before export |
