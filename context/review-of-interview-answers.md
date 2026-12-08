# cue: review of your 16 answers before the mega-spec

I read all 16 answers in full. This file has four parts: what I'm treating as locked, where your answers contradict each other or hide a trap, the primitives I think are stronger than what you sketched, and the two things I still need from you.

---

## 1. what's locked (one line per answer, so you can check i got it right)

| # | locked decision |
|---|---|
| Q1 | No trigger tables, no moment banks, no literal reels in the template. The two problems are **what to put** (creative decision → a storyboard file, like a plan before code) and **how to put it** (the engine makes implementation friction near zero: components expose dials). Two modes: **manual** (generative-UI questions with options, OpenUI-style) and **auto**. Captions = 2-font pairing + in/out preset + colour + placement. Artifacts and graphics are made in a **`canvas`** inside the space. B-roll comes from `/resources` plus a **resource DB with embeddings**, keyed per template and auto-connected on clone. The model gets few tools: camera, the 8 animation properties (position, rotation, tilt, scale, opacity, size, follow path, wiggle) with curves, and the 6 in/out presets (Fade, Slide, Float, Scale, Wipe, Rack Focus). Templates decide which extra features a space gets. The raw space stays fully powerful. The reverse agent knows every tool. |
| Q2 | Style = **C + A**: editorial judgment (which lines earn a visual) and visual language, plus the kit. Rhythm is a compact bias, never a stats sheet. The engine owns universal craft. |
| Q3 | **sfx is skipped until v1.5.** You'll solve it yourself after motion graphics are perfect. |
| Q4 | Ship hella-strong fundamental motion tools, build the first arthur edit, compare it to the human edit, then find the real root cause (creativity or engineering) before adding anything. Leave room for the fix to be a script, a paragraph or a new `@` tool. |
| Q5 | What makes a pro cringe: coded "PowerPoint-HTML" craft, spatial blindness, dead slide-deck motion, lazy literal recycled visuals. Fix ugly primitives at the engine, template and canvas level first. The critic catches real visual cringe on rendered frames. Timing snap is an engine primitive, not the critic. |
| Q6 | Word grid (A) as the foundation, plus cheap energy and breath detection (B) in the audio index. Motion cuts (C) only later, for b-roll and cinematic edits. One pacing dial per template. |
| Q7 | You asked me to design the verb. My answer is in section 4. |
| Q8 | Live canvas inside a calm chat card (A+B). Expand to full size. No variants racing. Cloudscape WebGL sky. Developer Mode toggle that shows raw tool calls. |
| Q9 | Direct manipulation, then a plain-English change list in a sidebar, then **commit** into a separate **taste layer file**, then a merge into `@template` later behind a diff review. |
| Q10 | Gemini as the eyes, other models as main brain through ACP + MCP, and the local index as the fallback. **There's a real problem with the sign-in part. See trap 1.** |
| Q11 | Editability (C) is the moat, but structured and explainable (not one opaque score). Emphasis (A) is free leverage. Gestures (B) come from Gemini annotations, not pose heuristics. You asked for one unified editor-brain layer: section 3.1. |
| Q12 | The full motion-graphics loop: beats → Visual Director Storyboard (hero lock, metaphor ladder, archetypes, alternation, one accent) → a 2.5D wgpu engine (Z-depth, camera rig, lights, cast shadows, optical glue shader) → procedural micro-primitives (never image-gen'd) → typography as a prop (3 font roles, reveal kit) → layered asset generation with a hero lock and an alpha/gibberish gate → /reverse extracts all of it → a director review with real eyes. |
| Q13 | A (2.5D rig) + B (generated text-free plates and props, cached in the DB) + C (shaders only for light and optics). |
| Q14 | Kill statistics. Three gates: a hard binary fail gate, a real-eyes director review that hunts laziness (with a retry cap), and your committed taste layer. |
| Q15 | Finished videos alone must reach 10/10. Notes and raw/edited pairs are optional power-ups. Ask only when something is genuinely ambiguous. Auto-detect split-screen before/after showcase videos. |
| Q16 | v0.5 = a raw clip becomes an arthur reel nobody can tell from a human edit, watched live. v1.0 = /reverse. |

---

## 2. contradictions and hidden traps

### trap 1: the antigravity sign-in plan breaks Google's terms (this one's serious)
I checked. Google answered this exact question on Nov 11, 2026 ([antigravity-cli issue #1493](https://github.com/google-antigravity/antigravity-cli/issues/1493)):

> "What is not permitted under consumer sign-in (oauth-personal) is using agy acp as a backend worker inside a third-party coding agent, autonomous agent harness, or background orchestrator." ... "there is no carve-out for single-account or personal use."

Your Q10 design uses Gemini in exactly the prohibited ways:
- **auto-indexing on every upload** is a background worker
- **Gemini as the eyes while Claude or Codex is the main model** means another agent drives it
- **the director review in the critic loop** is an autonomous loop

The one allowed case is a human typing in cue's chat while Gemini is the main model in that interactive session.

What the same answer says is allowed: `agy acp` or the Gemini API with a **Gemini API key** (`gemini-api-key` auth), or Google Cloud pay-as-you-go. AI Studio API keys have a free tier that takes video input, so "no revenue yet" still works. One catch: free-tier data may be used for training.

So the fix is that the eyes run on a **BYO Gemini API key** (free tier is fine). Subscription sign-in is only the main-model option, and only where a provider allows interactive use. The other providers likely have similar rules for subscription sign-ins inside third-party apps. I didn't check each one, so the spec puts every provider behind one adapter, and an API key is always the path that's guaranteed to work.

Also: I can't verify a model called "gemini 4 hydrogen". The model id becomes a config value, not part of the architecture.

### trap 2: the critic can't see motion the way you think
Gemini samples video at **1 frame per second by default** (custom fps exists, but cost grows with it). Your Q14 hard gate and director review want "dead static frames", "off-beat hits", "sluggish pacing" and "1–2 frames ahead of the syllable". At 1fps, Gemini literally can't see easing, a 2-frame offset or a dead 1.2s hold.

The good news is a 10x shortcut (section 3.3): **we don't need eyes for most of it.** The engine rendered every frame from a document, so it already knows, exactly, every keyframe, every text box, every curve and every hit time. Most of your fail list is a lookup in the document, not a vision task.

### trap 3: sfx is "skipped", but it shows up in 5 other places
You said skip sfx until v1.5 and remove every mention. But it's still in:
- Q12 /reverse: "compact 6-8 tactile micro-SFX kit ... with 1-line usage mapping"
- Q12 audio sync: "layer event-matched tactile micro-SFX, mix under voice with ducked music bed"
- Q14 hard gate: "audio clipping"
- your original thoughts file: the template `resources/sfx/` folder
- the project's old editx rule: "sound design (cue sheet first, then SFX + music)"

How I'll resolve it, unless you say otherwise: **sfx content and placement are out until v1.5. The audio foundation is in.** That means voice + music bed lanes, ducking, a clipping check, and an **event bus** that fires on every caption in, scene enter and transition. This follows your own rule that "features should never need a new foundation": in v1.5 sfx just subscribes to events that already exist. No sfx files and no sfx rules in v0.5/v1.0. The old editx sound rule doesn't apply to cue.

### trap 4: you hate rules, but the soul of a style (Q2) is judgment. where does judgment live?
This is the biggest tension in the whole file, and I won't pretend it isn't there. In Q1 you killed triggers, moment banks and literal reels. In Q2 you said the soul is "which lines earn a visual + visual language". Judgment has to be written somewhere. If it's written as prose ("arthur only visualises big claims"), it becomes "a vague description of what good looks like", which is the exact thing you hate.

My answer: **the style file holds vocabulary, not rules.**
- An **archetype** is a named, buildable thing bound to real resources and components. For example, `painting-cutaway`: a painting from `@res:paintings` fills the back plate, the speaker matte sits in front, the key word is in serif A, the in-preset is Rack Focus.
- Each archetype has **one line on what it's for** ("for a claim that needs weight"). That's a purpose, not a trigger.
- Then a tiny **bias block**: "most lines stay raw on the face; roughly one visual per thought, never two archetypes back to back".

The *decision* of which line gets which archetype happens in the storyboard, by the model, and in manual mode you see it before anything renders. Judgment is exercised by the model, made visible in the storyboard, and corrected through your taste layer (Q9). It's never pre-written as if/then. That's the only version I see that satisfies Q1 and Q2 at the same time.

### trap 5: canvas is the door slop comes back through
Q1 makes `canvas` the place where the model creates arthur's illustrations and graphs. If canvas means "the model writes drawing code", that's Remotion again, and you'll get flat CSS slides (your Q5 cringe #1).

The fix: canvas only speaks the engine's own primitives (paths, shapes, text, images, the curve library, follow-path, camera), and the engine's craft defaults apply inside it (grain, real easing, kerning). Whatever you make in canvas is saved as a **component** with slots and dials, so it can be reused and tweaked by dial, never regenerated. Your "rising graph" (line follows a path with glow, camera above it, zoom out at the end) should take about 6 primitive calls, not 200 lines of code.

Note: the short arthur illustration clip you mentioned in Q1 didn't reach me. Only the answers file and the screenshot arrived. Please resend it. It's the best test case for canvas.

### trap 6: frame-exact syllable snapping needs a different tool than a normal transcript
Q5 and Q12 want hits 1–2 frames before the stressed syllable. Normal speech-to-text word timestamps drift by tens to a hundred-plus milliseconds, which is 3–6 frames at 30fps. That's worse than the error you're trying to remove. So the index needs **forced alignment** (aligning the known transcript to the audio at phoneme level) plus a stress/energy pass. This is a known, solvable step that runs locally, but it's its own component in the index, not something we get for free from transcription.

### trap 7: your manual edits must survive the agent re-doing a beat
In Q9, you drag a caption and commit it. Later the agent regenerates that beat. If your override points at a node the agent deleted and recreated, it silently disappears and you lose trust instantly. The fix is that **every node gets a stable id derived from its beat + role** (e.g. `b07.keyword`), and overrides live in the taste layer as patches on those ids. The engine re-applies them after every regeneration and flags any it can't apply. This is a foundation decision. Adding it later means a rewrite.

### trap 8: "looks cheap" is mostly text rendering, which is a big chunk of engine work
Your Q5 cringe #1 is bad kerning, hierarchy and contrast. In a custom wgpu engine, pro typography doesn't come for free: you need real shaping (OpenType features, kerning, ligatures), good anti-aliasing at every size, and text on motion paths. The plan is a Rust shaping stack (rustybuzz/swash class) with a GPU vector renderer (Vello class, which runs on wgpu). That same renderer handles paths, glows and graphs for canvas. Budget it as a core engine pillar, not a detail.

### trap 9: Q1 says "few tools", Q12 lists 30+ things. both are right if they live at different layers
2.5D lights, glue shaders, odometers, tape labels, loupes, glitch reveals and so on look like tool bloat. They aren't, if we keep three layers (section 3.2). The model still sees ~10 verbs. Everything in your Q12 list is a component in the library, not a tool.

---

## 3. stronger primitives than what we sketched

### 3.1 the beat: one unit shared by everything
Right now the index, storyboard, scene doc, critic and taste layer each have their own notion of "where in the video". Make **the beat** (one thought, roughly 1.2–3s, cut on the word grid + breath) the shared key across all five:
- **index**: one editor-brain record per beat: words with emphasis, breath before/after, free zones, busyness and framing (structured, as you asked), and Gemini's notes (gesture, prop, expression) as a layer *inside* the same record
- **storyboard**: one line per beat ("b07 → painting-cutaway, key word *Audience*")
- **scene doc**: nodes are grouped under beats, with stable ids (trap 7)
- **critic**: reports failures per beat ("b07: text crosses the face"), so fixes are surgical
- **taste layer**: overrides are keyed by beat + role

This is the "one compact editor-brain layer" you asked for in Q11. Gemini's notes become a layer in the same record, so when Gemini is unavailable the record just has one empty field, and nothing else changes.

### 3.2 three layers, so the base is huge and the model's surface stays tiny
1. **engine primitives** (Rust/wgpu): layers, Z-depth, camera rig, lights and shadows, curves, paths, text shaping, matte compositing, the glue shader, decode/encode
2. **components** (declarative, built from primitives, shipped in the library and templates): key-word caption, tape label, odometer, loupe, the 6 in/out presets, archetypes, everything you make in canvas
3. **model verbs** (~10): roughly `clone`, `storyboard`, `place`, `tune`, `canvas`, `look`, `render`, `review`, `commit`, `ask` (manual mode)

The reverse agent works at layers 2 and 3, and only proposes a new primitive when no component can be built for the job.

### 3.3 a critic that reads the document first, and uses eyes last
- **gate 1, analytic (free, exact, every frame)**: the engine checks the document itself. Text box ∩ face/hand matte = collision. A frame range with no animated property and no camera drift = dead frame. A hit time vs syllable time = offset in ms. Cutouts without a shadow node, contrast under a threshold, the same asset used twice. No vision model needed, and it can't be fooled.
- **gate 2, real eyes (Gemini, flagged beats only)**: ask a **pairwise** question, not an absolute one: "here's beat 7 and here's a reference moment from the template; which one feels more alive, and why?" Models judge comparisons far more reliably than absolute quality, and it stops the self-grading trap that let editx pass every check.
- **gate 3**: your taste layer.

### 3.4 template file: your "one file, two jobs" idea wins, with one tweak
You asked me to compare one file vs. a separate instructions file. **One file wins**: it matches your "no shitty files" rule and keeps setup and instructions from drifting apart. The tweak is a familiar shape, like SKILL.md:
- a **typed header** (the engine part): resource keys, fonts, palette, enabled components, archetypes with their bindings, the pacing dial, curve and in/out defaults. The engine validates it like a compiler.
- a **short body** (the model part): the bias block and one-line archetype purposes. This is what gets injected into the model's context on clone, exactly as you described.

The format is TOML or a tiny typed DSL for the header and markdown for the body. That gives you one file, two readers and zero ambiguity. I'll pick the final syntax in the spec.

---

## 4. Q7, answered: the model's verb
**The storyboard is the "what". Placing components is the "how". Canvas is the escape hatch. All three are edits to one document.**
- Step 1: the model writes the storyboard, one line per beat, choosing archetypes from the template's vocabulary (or "raw"). In manual mode, this is what you review with options.
- Step 2: it compiles each line with `place(beat, component, slots, anchor)` + `tune(dials)`. It's pro-by-construction, like your drag-and-drop editor, and the model never touches coordinates unless it asks to.
- Step 3: when nothing in the library fits, it uses `canvas` to author a new component from primitives, then places that component.
- Underneath, it's all one scene document, which gives you diffs, undo, branches and a live preview for free.

This covers all four needs you listed: little raw code, pro-looking output, room for creativity (storyboard + canvas), and clean diffs and undo.

---

## 5. what i need from you
1. **Gemini eyes path.** This one blocks the spec, so it's on a decision card.
2. **The arthur illustration clip** from Q1, which didn't arrive. It doesn't block the spec. I'll use it as the canvas test case.

Assumptions I'm making unless you correct me (none of them block):
- cue is a **desktop app** with a local Rust engine, since the ACP providers are local CLIs, rendering uses the user's GPU, and your machine is a Windows laptop
- **sfx is out** but the audio foundation and event bus are in (trap 3)
- **v0.5 is talking-head reels only.** Motion graphics, the 2.5D sets and image generation are v1.0, which also means image-gen costs don't matter until v1.0
