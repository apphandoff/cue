# Something New Begins

## 0. The reset

We are designing a new agentic video editor from first principles.

Cue 0.3, its current authoring model, its large operation registry, its existing Studio UI, and the assumptions of a human-oriented nonlinear editor are not design constraints. The only useful parts of the old project are low-level rendering, media decoding, compositing, audio processing, caching, and export machinery that can be cleanly separated from the old authoring model.

The product has one immediate domain. Talking-head films with sophisticated typography, images, effects, depth, lighting, cuts, and sound. Documentary and product-launch capabilities can grow from this. They do not determine the first editor.

The target is not an editor with fewer buttons. It is an editor whose buttons, tools, and authoring language correspond to the decisions an agent actually makes.

The agent owns composition and taste. The editor owns exact execution, difficult repeated operations, geometry, tracking, masks, depth, compositing, timing, and the mathematical machinery that makes a chosen result real.

## 1. The three outcomes

Everything in the editor must directly improve at least one of these.

1. **Expressive power**

   An agent can create an original talking-head treatment that the editor's developers did not anticipate.

2. **Authoring ease**

   A complex edit can be expressed through a small number of meaningful calls and options. The agent does not write a renderer, reconstruct a composition, hand-calculate repeated transforms, or operate a human UI.

3. **Visual fidelity**

   Correct creative decisions survive through typography, masks, depth, motion, light, compositing, audio, and export without looking synthetic or pasted on.

Rendering speed is a separate engineering concern. It matters, but it is not the meaning of “fast” here. Fast means the agent can express an edit in seconds and make a targeted change in seconds because it is changing editor data rather than generating code.

## 2. Product hierarchy

```text
AGENTIC VIDEO EDITING SYSTEM
│
├── Harness                         future
│   ├── creative intelligence
│   ├── story and visual direction
│   ├── asset acquisition and generation
│   ├── speech and video understanding
│   ├── review and iteration
│   └── reusable creative memory
│
└── Video editor                    current
    ├── Fundamentals
    ├── Superpowers
    ├── Custom tools
    └── low-level execution foundation
```

The editor should not decide the story, the best composition, or what deserves emphasis. It should expose the capabilities required to make a chosen creative direction easy and exact.

## 3. The three authoring levels

### 3.1 Fundamentals

The common actions required in ordinary talking-head editing.

- `footage`
- `compose`
- `motion`
- `camera`
- `effects`
- `transition`
- `sound`

These are not weak primitives. They should already cover professional talking-head work. Placing text, arranging text around a person, putting it behind them, attaching it to a tracked point, adding a card orbit, changing lighting, and creating a dimensional text move should all be ordinary combinations of Fundamentals and Superpowers.

### 3.2 Superpowers

Difficult engine capabilities exposed as direct, meaningful actions.

Examples include:

- subject isolation and stable mattes
- object and point tracking
- camera locking and camera solving
- surface tracking
- depth-gated occlusion
- world-space relighting
- depth-aware blur
- 3D distribution and projection
- physical motion behaviors
- fields and property relationships
- procedural geometry
- arbitrary masking and morphing
- deterministic expression evaluation
- live HTML or structured interface surfaces
- particle and fragment generation

A Superpower is not a style preset. It is a capability that can be used across many visual objects and styles.

### 3.3 Custom tools

The agent can create a new reusable tool when a project needs a repeated behavior or a novel mechanism.

A custom tool may contain:

- Fundamentals
- Superpowers
- geometry and vector operations
- bounded expressions
- custom relationships
- parameters exposed for later calls
- project-specific visual behavior
- other custom tools

A custom tool is not merely a bag of preset settings. It may contain new behavior that the built-in editor did not anticipate.

Ordinary editing must not require a custom tool. If putting a title behind a person, arranging cards around a speaker, or making a word follow a hand requires custom authoring, the Fundamentals are too weak.

## 4. What GreenLight Dash clarified

`greenlight.md` is an implementation study of the real engine behind `ref-09` and `ref-10`. It shows that the visible simplicity of the editor is not fake. The hard work has been placed behind a compact authoring surface.

The crucial lesson is this.

> First principles does not mean exposing the lowest-level primitives to the agent.

The editor can be physically sophisticated internally while exposing the object or action the agent actually wants.

If the agent wants to illuminate a person from the left, the useful operation is a light with a position, color, temperature, intensity, softness, falloff, and affected target. The implementation may involve depth, normals, shadows, bilateral filtering, and multiple GPU passes. The agent should not have to assemble those passes.

## 5. GreenLight capabilities that are genuinely engineered

### 5.1 Data-driven, headless compositing

GreenLight stores projects as data and runs the same compositor outside React. Editor and headless rendering share generated wiring so effect execution does not silently diverge between the interactive editor and export.

The lesson for us is to keep authoring data independent from UI state. The interactive editor is one client of the editor model. The future harness is another. Preview and export must evaluate the same model.

### 5.2 Camera solving is a real subsystem

For AR captures, GreenLight imports camera poses, intrinsics, LiDAR depth, and room planes. It refines the camera against 2D tracks and solves lens distortion. For ordinary 2D footage it has an incremental Structure-from-Motion path using feature tracks, RANSAC, triangulation, PnP, bundle adjustment, and ground-plane fitting.

This is not a small helper. It is a separate capability with its own data, uncertainty, scale, and failure modes.

For Cue, camera solving should be callable when needed. It should not force full-scene analysis at import time. The editor should support a source with no solve, then prepare a solve only when the agent asks for world attachment, camera-aware 3D, or a related Superpower.

### 5.3 Tracking is stored in source time

GreenLight stores compact motion tracks in source seconds and normalized coordinates. Trims, splits, speed changes, and proxy resolution changes therefore do not invalidate the track. Followers receive deltas relative to a reference time, so placing a layer at the reference time defines its offset and retracking does not move an already-placed object unexpectedly.

This is an excellent semantic rule to steal. Tracks should belong to source identity and source time. Authoring offsets should remain separate from the tracked signal.

### 5.4 `Behind Person` is a depth-gated composite

GreenLight's simple matte path uses an explicit ID-referenced track matte. Its orbiting-card path is more powerful. It renders the unbound sequence through the real parent camera, produces view depth for the sequence, and applies a per-pixel gate against the person's matte only where the sequence is farther than the person. A soft depth band prevents a harsh edge.

This explains how the apparently magical ref-10 behavior works.

The editor is not merely placing a layer below a duplicate of the footage. It is making a depth-aware decision for every pixel.

The agent-facing action can remain simple.

```text
behind(target = person)
```

The editor owns matte acquisition, depth alignment, edge treatment, sequence depth, and compositing. The agent does not need to know the implementation.

### 5.5 Unbound 3D sequences are an important escape from flat plates

A normal nested composition is rendered to a flat bounded plate. GreenLight's `unbound` sequence allows the nested content to be filmed by the parent's camera in the sequence's local space. That lets a card ring share perspective, remain at full parent resolution, move in 3D, and produce view depth for occlusion.

The general lesson is that a reusable composition must be able to remain a living spatial object when the creative direction requires it. Flattening should be an explicit choice, not an unavoidable consequence of nesting.

### 5.6 Script templates compile into ordinary editable content

GreenLight's `Media Orbit` is a script module with declared fields and a `build` function. It populates media slots and emits ordinary sequence layers, keyframes, and bounded expressions. It is not a black-box compiled effect.

This is the exact useful pattern behind the ref-10 preset.

A built-in or agent-created tool can give the user a compact call while still producing a fully inspectable and editable result. The implementation does not need a unique renderer branch for every style.

But this must not become a universal preset catalog. The same mechanism should let an agent create a new project-specific tool when a new repeated behavior appears.

### 5.7 Expressions are powerful because they are bounded

GreenLight supports property expressions with a hand-written parser and evaluator. It allows math, time, frame, seeded randomness, noise-like functions, and cross-layer property reads while enforcing node, depth, step, and length limits. It forbids loops, assignment, `eval`, and unbounded execution.

The lesson is not “let agents write arbitrary JavaScript.” The lesson is to provide a compact visual language for relationships while preserving deterministic, bounded evaluation.

A future `add_tool` language needs this boundary. It should express the novel behavior of a custom tool without making the agent rebuild the editor or introduce arbitrary runtime hazards.

### 5.8 Relighting is a real depth pipeline

GreenLight's ref-09 relighting depends on LiDAR depth, camera pose, measured room planes, temporal stabilization, depth-guided edge filtering, normal estimation, ambient occlusion, ray-marched shadows, bilateral blur, and a final lighting composite.

That explains why its light handles feel like real scene controls. They are not simply painting a warm gradient over the frame.

The agent-facing model can remain small:

```text
light.add(position, temperature, intensity, softness, target)
light.move(to)
light.attach(target)
```

The editor must distinguish this from ordinary 2D color effects. Where depth is available, the light can affect surfaces and subjects. Where it is not, the editor should make the limitation explicit and offer a defined fallback.

### 5.9 Deterministic time matters for live surfaces

GreenLight clock-steps HTML and canvas layers by injecting a virtual clock. Seeking backwards reloads and advances from a known frame. This avoids one of the most common sources of divergence in browser-based composition.

If Cue supports live UI or HTML as a visual source later, it needs a deterministic timeline clock. A live page cannot be allowed to run on wall-clock time inside a deterministic editor.

## 6. What is cheap, what is hard, and what must be hidden

### Cheap after the engine exists

- a declarative template or custom tool that emits ordinary objects
- a parameter panel or agent call over declared fields
- a card orbit once distribution, depth, motion, and occlusion exist
- a text composition once typography measurement and object addressing exist
- changing a style, color, duration, or motion parameter
- reusing a motion behavior on a new object type
- keeping a nested composition unflattened
- bounded property expressions
- applying a shared relationship to a collection

### Hard engine capabilities

- stable subject mattes over time
- depth-gated occlusion where front and back objects can cross the subject in one frame
- camera solve and world scale on ordinary footage
- source-time normalized tracking that survives edits
- accurate world-space relighting
- depth-aware blur and shared focus planes
- high-quality typography measurement, glyph geometry, and 3D extrusion
- deterministic live HTML sampling
- physically credible motion blur, optical effects, and export
- robust resource and render-state management

The hard capabilities should still appear as short, meaningful Superpowers. Their complexity is a reason to hide it behind a good operation, not a reason to leave it out.

## 7. What we should steal from GreenLight

1. **Same data model for editor, preview, and headless export.**
2. **Explicit identity references instead of positional layer conventions.**
3. **Source-time normalized tracks with authoring offsets separate from tracked signals.**
4. **Unbound nested compositions for living 3D spatial content.**
5. **Script tools that emit ordinary editable objects.**
6. **Bounded expressions for cross-property relationships.**
7. **On-demand computer vision artifacts stored in the project.**
8. **Depth-aware compositing instead of fake front/back layer ordering.**
9. **World-space lights when the source supplies adequate depth information.**
10. **Deterministic clock stepping for live visual sources.**
11. **Explicit failure when a requested runtime capability is unavailable.**
12. **A compact authoring layer over a serious engine.**

## 8. What we should not copy

- GreenLight's project schema and channel model.
- Its UI layout and preset catalog.
- Its assumptions about AR capture as the primary source.
- Its product naming and editor workflow.
- A universal collection of style presets.
- Full-scene CV parsing at import.
- An After Effects-style inspector or keyframe experience.
- The idea that every editor capability must be represented as a human-facing panel.

We can borrow proven mechanisms while choosing a different authoring model.

## 9. Correct operating boundaries for Cue

### 9.1 Agent owns composition

The editor should give exact helpers and measurements.

Examples:

- visible glyph bounds
- measured object bounds
- path length
- projection matrices
- world-to-screen and screen-to-world conversion
- overlap and distance
- fit, align, distribute, offset, and project
- sampled property values
- velocity and acceleration

The agent chooses the positions, hierarchy, emphasis, and final arrangement. The editor must not become a black-box aesthetic layout solver.

### 9.2 Computer vision is on demand

Import should register media and basic metadata. It should not parse the whole scene or run every model.

A requested operation can trigger the minimum required preparation:

- `follow(person)` requests a person track.
- `behind(person)` requests a person matte and, where needed, depth.
- `track_to_surface(wall)` requests camera or surface tracking.
- `relight()` requests depth and world reconstruction if available.

The artifacts are cached and reusable after the request. Unrequested analysis should not shape the authoring model.

### 9.3 Forward motion comes first

Do not build inverse motion sampling from flattened reference MP4s now. Build the forward motion language first.

The agent should be able to specify exact values, property relationships, spring and damping behavior, delays, staggers, velocity handoffs, fields, seeded variation, and event responses.

Reference analysis can later inform the language. It must not be the first source of complexity.

### 9.4 Keep only the low-level foundation

The new editor should retain only useful execution machinery from Cue:

- rendering
- media decoding and sampling
- compositing
- typography rasterization and measurement where useful
- audio DSP
- caching and resource management
- color conversion
- encoding and export

The old shot-centric NLE model, broad operation registry, human Studio UI, and legacy authoring contracts should not define the new editor.

## 10. The talking-head editor begins here

The first domain is not “video editing” in general. It is a talking person surrounded by designed visual behavior.

A talking-head edit needs the editor to make six things easy:

1. **Address the footage and its meaningful parts.**
2. **Compose text, images, video, shapes, and nested compositions.**
3. **Move those objects with deliberate relationships to the person, speech, and camera.**
4. **Place them in front of, behind, or at multiple depths around the person.**
5. **Make them look like they belong to the scene.**
6. **Change the edit without reconstructing unaffected decisions.**

This is the domain breakdown we should continue from.

### 10.1 Addressable talking-head source

The editor does not need full scene understanding at import. It does need a stable way to register source identities and request specific derived artifacts.

```text
source_clip
├── source time
├── video frames
├── audio
├── speech timing, when supplied by the harness
├── optional subject tracks
├── optional point and region tracks
├── optional mattes
├── optional depth
├── optional camera solve
└── optional surface tracks
```

A source-derived artifact should have:

- a source identity
- a source-time domain
- its own confidence or quality metadata
- a declared coordinate system
- a reference frame or reference time
- a reusable project identity

The editor should not pretend an absent artifact exists. A request for `behind person` can prepare it. A request for simple screen-locked text should not.

### 10.2 Compose

The first creative operation should remain simple and exact.

```text
compose.text(
  content,
  position,
  size,
  font,
  color,
  rotation,
  parent,
  depth,
  visibility,
  motion
)
```

The agent owns the values.

The editor provides:

- actual glyph measurement
- rich spans
- word and character addressability
- line and paragraph geometry
- text along paths
- media or texture fill
- extruded glyph geometry when requested
- projection and coordinate conversion
- declared attachment and occlusion behavior

### 10.3 Motion

Motion is an independent property language.

```text
motion(
  target = headline,
  properties = {
    scale: [0.8, 1.18, 0.94, 1.0],
    blur: [28, 10, 3, 0],
    opacity: [0, 1],
    glow: [0, 0.8, 0.1, 0]
  },
  timing = ..., 
  response = ...
)
```

The values are illustrative. The essential rule is that scale, blur, glow, opacity, position, and fragments can respond differently to one event without requiring a bespoke effect.

### 10.4 Attachment and occlusion

`follow` and `behind` are separate relationships.

- `follow(person.head)` means derive placement from a track.
- `behind(person)` means use the person's coverage and depth for compositing.
- `follow(person.head) + behind(person)` combines them.
- `stick_to_frame` remains independent of both.
- `track_to_surface` is a different relationship from following a subject.

The editor is responsible for acquiring the necessary artifact and evaluating the relationship. The agent remains responsible for deciding that the object should follow or sit behind the person.

### 10.5 Collections and distributions

A talking-head video repeatedly needs collections:

- words in a line
- letters in a word
- cards around the subject
- repeated highlights
- fragments around a headline
- numbers and labels
- a group of visual references

A collection must preserve both shared behavior and individual overrides.

```text
collection
├── members
├── shared properties
├── distribution rule
├── ordering
├── stagger and timing
├── per-member fields
├── individual overrides
└── source membership identity
```

The agent should be able to alter the orbit, path, depth, spacing, or stagger without destroying the cards' identity or the original shared rule.

### 10.6 Scene integration

A designed object should have a deliberate answer to:

- what coordinate system it lives in
- what it follows
- what occludes it
- what it illuminates
- how sharp it is
- how much motion blur it receives
- how its color and grain relate to the footage
- whether it is screen-locked, subject-relative, or world-attached

These are editor capabilities, not aesthetic solvers. The agent chooses the target and values.

### 10.7 Custom tools for talking heads

A custom tool becomes appropriate when the project has a novel repeated behavior or a specialized mechanism.

Example:

```text
custom_tool: split_title
inputs:
  intro
  keyword
  support
  subject
  anchor
  accent
  strength
behavior:
  compose three text groups
  arrange them relative to the subject
  apply an explicit depth and occlusion plan
  connect them with a path
  apply separate motion responses
  expose the selected values for later edits
```

This is not a fixed universal preset. It is a project-specific tool the agent can create, inspect, modify, reuse, and discard.

The custom tool must emit or reference ordinary editable objects and relationships. Its novel code may contain bounded geometry, fields, expressions, and event logic. It must not require the agent to write a full rendering program.

## 11. The next design question

Before listing more talking-head features, we need to define the exact contract of an editor object and the exact boundary between:

- a Fundamental
- a Superpower
- a custom tool
- a source-derived artifact
- a reusable composition

That contract is more important than a long feature list. If it is right, a title, a card, a matte, a light, a tracked subject, a word collection, and a custom talking-head treatment can all remain editable without flattening away the relationships that made them useful.

## 12. Current convictions

- The GreenLight references prove that difficult capabilities can be exposed through a very small surface when the engine does the hard work.
- The agent should not write code for ordinary edits.
- The agent should own composition and exact creative values.
- Superpowers should hide difficult mechanics while remaining composable and inspectable.
- Custom tools should let the agent invent new behaviors without becoming Remotion.
- A preset that only works for one style is weak. A script that emits ordinary editable objects is strong.
- Computer vision should be requested by the capability that needs it.
- The editor should not silently substitute a degraded fake when a capability is unavailable.
- The forward motion language comes before reference-motion inversion.
- Talking heads are the first and dominant design domain.
