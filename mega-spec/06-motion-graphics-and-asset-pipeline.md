# 06 · motion graphics and the asset pipeline

Type 2 videos: a narration (plus an optional music bed) in, a fully designed motion-graphics film out. No talking head, no stock footage. The Scream piece is the bar.

Elite editorial motion graphics need almost no 3D modelling and no AI video generation. The magic is **layered 2D cutouts in a real 2.5D world, lit, with a camera that never stops**. Everything below is built on 01.

## 1. the pipeline

```
narration.wav (+ music.wav)
  │ index (02): words, phonemes, stress, pauses, music onsets/downbeats
  ▼
beats (1.2–3.0 s narrative beats; breathers 0.8–1.5 s)
  ▼
Visual Director Storyboard (model)        ◄── manual mode: review card
  │  hero lock · metaphor ladder · archetype per beat · alternation · accent thread
  ▼
Asset Plan (model → cue-res)  ──► generate / find / cache ──► Asset Gate ──► Asset Registry
  ▼
place / tune / canvas (model) → CueDoc
  ▼
render draft → critic (09, incl. the motion-graphics checks) → fixes → final
```

## 2. the storyboard extensions for motion graphics

`storyboard.kdl` gets a film header before the beats:

```kdl
storyboard kind="motion-graphics" status="draft" {
  hero "scream" ref="@asset:hero/scream-painting" role="the one object every scene revolves around"
  motif "red-tape" ref="@asset:motif/red-tape"
  accent token="accent" thread="underline, tape, glitch"     // one colour threads the film
  beat "b01" archetype="diorama"      idea="a painter at an easel, painting the hero"          ladder=2
  beat "b02" archetype="type-breather" key="1892" idea="odometer rolls to 1892 under a picture light"
  beat "b03" archetype="annotated-artifact" idea="hero flies in tilted in a gold frame; OIL and PASTEL flank it" ladder=1
  …
}
```

### Hero Lock (the continuity rule)

- 1–2 **hero objects** are declared once per film. They're generated **once** as clean, high-res transparent cutouts and locked in the Asset Registry (§4).
- Every beat whose archetype supports a hero must use **the same `@asset:hero/…`**: the identical pixels in a new world (wall, mat, stage, grid).
- The compiler enforces it: a beat that references a different "version" of the hero (a regenerated look-alike) is a compile error. Variation comes from the world, the light, the framing and the camera, never from mutating the hero.
- `object-carry` (01 §7) is the native transition for it: the hero stays, the world swaps behind it.

### Metaphor Ladder

Each beat carries `ladder` = how far the idea is from literal:
- `0` literal (the thing itself: a scared face for "fear")
- `1` adjacent (an object tied to it: the painting)
- `2` physical metaphor (an action on objects: the painting under a single cone of light on an empty blue wall)
- `3` abstract-physical (scattered words settling in a dark chalk space)

**Validation:** abstract sentences (detected by the absence of concrete nouns in the beat, via POS tagging) at `ladder=0` → storyboard warning: "b06 is abstract; a literal visual reads as stock. Climb at least one rung." Concrete beats (a name, a year, a place) may be `0`.

### composable scene archetypes (library, shared by all MG templates)

| archetype | what it is | built from |
|---|---|---|
| `diorama` | layered parallax collage of cutouts in depth bands | plate + 3–6 props across `far…front` + `particles-air` |
| `surface-topdown` | tactile top-down desk/mat/wall with hands and objects | `topdown` camera rig + surface plate + prop hands |
| `type-breather` | minimal kinetic type on a dark or plain backdrop | text props + `dark-spot` or grid shader backdrop |
| `annotated-artifact` | the hero under inspection, with words flanking it | hero + `frame-wrap` + flank text + optional `loupe` |
| `grid-showcase` | the hero tiled, panels sliding and stacking | `repeat` + `panel-slide` |
| `archival-moment` | graded black-and-white collage with camera drift | archival props + per-scene LUT override + aberration |
| `stage` | the hero lit by a cone on a coloured wall, theatrical | plate + `stage-top` light + hero |
| `meta-ui-payoff` | the CTA: a word morphs into a real interface element | `search-morph`, `badge-3d`, cursor |

**Rhythm alternation (structural rule in the MG template header):** dense scenes (1.5–3.0 s) alternate with type breathers (0.8–1.5 s). Never two identical backdrops back to back. The storyboard validator enforces both as errors, not suggestions.

## 3. typography as a physical prop

- Text lives **in the scene**, at a depth, lit, with the glue shader over it. It's never a subtitle strip.
- **1–4 key words per beat.** The storyboard `key` field is the only text that appears (the narration itself is never captioned in MG).
- **3 font roles** per MG template: `serif-expressive` (italic serif), `sans-structure` (bold condensed or geometric), `mono-artifact` (typewriter/mono).
- **Placement relations** (the `at` field of `place`, resolved by the engine): `flank-left:hero`, `flank-right:hero`, `on:tape-label`, `under:hero`, `scatter:depth` (words placed across depth bands, settling with springs), `typed:cursor` (with selection handles).
- **Reveal kit** (library in/out presets for text): `glitch-pop` (RGB split + 2f offset), `typewriter` (+ highlight drag), `letter-slam` (per-letter scale-in with overshoot, built letter by letter like "EDI→EDITORS"), `blur-to-sharp`, `tape-reveal`.
- **Image generation never renders text.** Every glyph on screen comes from the engine's shaper (01 §2). The gate rejects any asset with baked text (§5).

## 4. the Asset Registry

Space-scoped, backed by the Resource DB (04 §4).

```sql
asset(id TEXT PK,                 -- "@asset:hero/scream-painting"
      space TEXT, role TEXT,      -- hero | motif | plate | prop | archival
      res_id TEXT,                -- the Resource DB row holding the pixels
      locked BOOL,                -- heroes and motifs are locked after approval
      gen_prompt TEXT, gen_seed INT, wrapper_version INT,
      gate TEXT)                  -- pass | fail:<reasons>
```

- **Locked assets are immutable.** Changing a hero means creating a new asset id and re-pointing the storyboard header, which is an explicit, visible act.
- Plates and props that pass the gate are written back to the Resource DB under the template key (`origin=generated`), so the next film can `find` them before generating.

## 5. layered asset generation

### rule zero: never generate a finished frame
Full-frame generated slides kill parallax, mutate objects between scenes and garble text. cue generates **layers**:

| layer type | spec | example |
|---|---|---|
| surface plate | text-free, evenly lit, no focal object, 2160×3840 or tileable | "dark brown grid-textured wall", "green self-healing cutting mat, top-down" |
| prop cutout | single object, transparent background, soft even light, 2048 px long edge | "a weathered hand reaching in from the right", "torn archival photo of ruins" |
| hero cutout | as prop, plus generated once and locked | the painting in its gold frame |
| part set | one illustration generated with its 2–4 movable parts requested, then decomposed and inpainted (05 §4, Half 2); colour comes from the material, never the generator | a calm head with a liftable skull lid and a floating brain |

### the locked art-direction wrapper
Every generation prompt is wrapped by the template's `[art]` block, so assets from parallel calls share one visual DNA:

```toml
[art]
wrapper = "editorial still-life photograph, matte paper and natural materials, soft directional light from upper left, 3200K warm, subtle film grain, no glossy plastic, no CGI sheen, no text, no letters, no logos"
negative = "text, watermark, letters, glossy, 3d render, cartoon, oversaturated"
plate_suffix = "flat even lighting, no shadows cast by objects, nothing in the centre"
prop_suffix  = "isolated single object, plain light grey background, full object in frame"
```

### ImageGen providers
Same adapter pattern as the Eyes Service (03 §5): `ImageGenProvider` with `antigravity` (the image model the user's plan exposes), `gemini-api`, and `local` (a local diffusion model through ONNX, for users with ≥ 12 GB VRAM). The provider is a template-independent setting. Prompts are provider-independent.

### cutout + depth
Props come back on a plain background → background removal (BiRefNet class, ONNX) → alpha refinement (edge decontamination of colour spill) → a depth estimate gives a normal map for lighting (01 §5).

### the Asset Gate (automatic, before any asset touches a document)

| check | method | fail → |
|---|---|---|
| baked text | OCR (PaddleOCR-class, ONNX) on the asset; any glyph run above 2% of the area | reroll with a stronger "no text" negative |
| alpha quality | edge-halo measure (colour deviation in a 3 px band outside the matte), hole count, alpha fringing | re-matte, then reroll |
| plate emptiness | saliency peak in the centre 50% above the threshold | reroll with the plate suffix strengthened |
| hero consistency | image embedding similarity to the locked hero (when a beat asks for "the hero in a new pose") | refuse: heroes don't get new poses, worlds do |
| style coherence | image embedding distance to the film's accepted assets centroid | reroll with the wrapper restated |
| resolution | long edge ≥ spec | upscale (local ESRGAN-class), then recheck |

Max 3 rerolls per asset; then the beat falls back to a `find` result from the DB, and the model gets a finding.

## 6. camera and motion defaults for MG (template header)

- `drift = "always"`: every beat has a camera move; `hold_max = 0.8s`.
- Arrivals: objects enter tilted 6–14° and settle with `tilt-settle` springs.
- Transitions: chosen per beat from the motivated set (01 §7), with the alternation rule "never the same transition twice in a row".
- Hits: text pops, transitions and camera punches snap **1–2 frames before** the stressed syllable or music downbeat (from the phoneme grid in 02, not word timestamps).
- Audio: narration + music bed with ducking (01 §11). sfx is deferred to v1.5 and will subscribe to the event bus.

## 7. failure modes

| failure | behaviour |
|---|---|
| no image provider available | storyboard is restricted to archetypes buildable from the DB + procedural primitives (`type-breather`, `meta-ui-payoff`, shader backdrops); the model is told which |
| hero fails the gate 3 times | manual-mode `ask` with the 3 candidates; auto mode picks the best-scoring candidate and logs it |
| a beat's idea needs something unbuildable | the storyboard validator flags it; the model rewrites the idea one ladder rung differently |
| narration too fast (< 1.2 s thoughts) | beats merge in pairs; breathers are dropped before dense scenes are |
